// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * usb_bulk.c — the bridge protocol over tinkerglass' video interface.
 *
 * The interface itself (FunctionFS function `tgv`: descriptors, ep0, the USB mode) belongs to
 * init and tg-usbd (docs/architecture.md, "USB mode"). The bridge only opens its two endpoint
 * files, ep1 (host to goggles) and ep2 (goggles to host), and pumps the byte stream between
 * them and a socketpair, so the protocol code sees the same kind of descriptor as for a TCP
 * client. Because tg-usbd holds ep0, there is no enable event: a session starts when the host
 * sends its first bytes (the PC's first record is a Ping) and ends when the stream breaks or
 * falls silent (the protocol reader's timeout).
 *
 * Based on the bulk transport of natartos PR #3 (Steffen Vogel); that one also created the
 * function and bound the gadget itself.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "bridge.h"
#include "tg_contract.h"

#ifndef TG_USB_FFS_DIR
#define TG_USB_FFS_DIR "/dev/usb-ffs/" TG_USB_FUNCTIONS_VIDEO
#endif
#define EP_OUT TG_USB_FFS_DIR "/ep1"      /* host to goggles (descriptor order in tg-usbd) */
#define EP_IN  TG_USB_FFS_DIR "/ep2"      /* goggles to host */
#define PUMP_BUF 65536

static int g_server_fd = -1;              /* the protocol code's end */
static int g_pump_fd = -1;                /* the pumps' end */
static int g_ep_in = -1, g_ep_out = -1;
static pthread_t g_rx, g_tx;
static int g_started;
static atomic_int g_stop, g_rx_done, g_tx_done;
static atomic_ullong g_rx_reads, g_rx_bytes, g_rx_relayed;
static struct sigaction g_old_wake;
static int g_wake_installed;

static void wake_handler(int sig) { (void)sig; }

int bulk_ready(void) { return access(EP_OUT, F_OK) == 0 && access(EP_IN, F_OK) == 0; }

void bulk_log_diagnostics(void) {
    vlog("bulk: OUT totals: reads=%llu usb_bytes=%llu relayed_bytes=%llu",
         (unsigned long long)atomic_load(&g_rx_reads), (unsigned long long)atomic_load(&g_rx_bytes),
         (unsigned long long)atomic_load(&g_rx_relayed));
}

static void stop_pumps(void) {
    atomic_store(&g_stop, 1);
    if (g_pump_fd >= 0) shutdown(g_pump_fd, SHUT_RDWR);   /* the protocol side sees EOF */
}

static int poll_ready(int fd, short events) {
    struct pollfd p = { .fd = fd, .events = events };
    int r;
    do { r = poll(&p, 1, 100); } while (r < 0 && errno == EINTR && !atomic_load(&g_stop));
    if (r <= 0) return r;
    if (p.revents & events) return 1;
    if (p.revents & (POLLERR | POLLHUP | POLLNVAL)) { errno = EIO; return -1; }
    return 0;
}

static int write_socket_all(int fd, const unsigned char *buf, size_t size) {
    size_t off = 0;
    while (off < size && !atomic_load(&g_stop)) {
        int ready = poll_ready(fd, POLLOUT);
        if (ready < 0) return -1;
        if (!ready) continue;
        ssize_t n = send(fd, buf + off, size - off, MSG_NOSIGNAL);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n <= 0) return -1;
        off += (size_t)n;
    }
    return off == size ? 0 : -1;
}

static int write_endpoint_all(int fd, const unsigned char *buf, size_t size) {
    size_t off = 0;
    while (off < size && !atomic_load(&g_stop)) {
        ssize_t n = write(fd, buf + off, size - off);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n <= 0) return -1;
        off += (size_t)n;
    }
    return off == size ? 0 : -1;
}

/* host to goggles: the blocking read waits until the host has configured the interface */
static void *rx_pump(void *unused) {
    (void)unused;
    static unsigned char buf[PUMP_BUF];
    while (!atomic_load(&g_stop)) {
        ssize_t n = read(g_ep_out, buf, sizeof buf);
        if (n < 0 && errno == EINTR && !atomic_load(&g_stop)) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n < 0) {
            if (!atomic_load(&g_stop)) vlog("bulk: OUT endpoint read failed (%s)", strerror(errno));
            break;
        }
        if (n == 0) continue;                    /* a zero-length packet is not an end of stream */
        atomic_fetch_add(&g_rx_reads, 1);
        atomic_fetch_add(&g_rx_bytes, (unsigned long long)n);
        if (write_socket_all(g_pump_fd, buf, (size_t)n) < 0) break;
        atomic_fetch_add(&g_rx_relayed, (unsigned long long)n);
    }
    stop_pumps();
    atomic_store(&g_rx_done, 1);
    return NULL;
}

/* goggles to host */
static void *tx_pump(void *unused) {
    (void)unused;
    static unsigned char buf[PUMP_BUF];
    while (!atomic_load(&g_stop)) {
        int ready = poll_ready(g_pump_fd, POLLIN);
        if (ready < 0) break;
        if (!ready) continue;
        ssize_t n = recv(g_pump_fd, buf, sizeof buf, 0);
        if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
        if (n <= 0) break;
        if (write_endpoint_all(g_ep_in, buf, (size_t)n) < 0) {
            if (!atomic_load(&g_stop)) vlog("bulk: IN endpoint write failed (%s)", strerror(errno));
            break;
        }
    }
    stop_pumps();
    atomic_store(&g_tx_done, 1);
    return NULL;
}

int bulk_open(void) {
    if (g_server_fd >= 0) return g_server_fd;
    struct sigaction wake = {0};
    wake.sa_handler = wake_handler;                  /* wakes a pump blocked in the endpoint */
    sigemptyset(&wake.sa_mask);
    if (sigaction(SIGUSR1, &wake, &g_old_wake) < 0) return -1;
    g_wake_installed = 1;

    int pair[2] = { -1, -1 };
    g_ep_out = open(EP_OUT, O_RDONLY | O_CLOEXEC);
    g_ep_in = g_ep_out < 0 ? -1 : open(EP_IN, O_WRONLY | O_CLOEXEC);
    if (g_ep_in < 0 || socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) < 0) goto fail;
    int flags = fcntl(pair[1], F_GETFL);
    if (flags < 0 || fcntl(pair[1], F_SETFL, flags | O_NONBLOCK) < 0) goto fail;
    g_server_fd = pair[0];
    g_pump_fd = pair[1];
    atomic_store(&g_stop, 0);
    atomic_store(&g_rx_done, 0);
    atomic_store(&g_tx_done, 0);
    g_started = 0;
    if (pthread_create(&g_rx, NULL, rx_pump, NULL) != 0) { bulk_close(); return -1; }
    g_started |= 1;
    if (pthread_create(&g_tx, NULL, tx_pump, NULL) != 0) { bulk_close(); return -1; }
    g_started |= 2;
    return g_server_fd;

fail:;
    int saved = errno;
    for (int i = 0; i < 2; i++) if (pair[i] >= 0) close(pair[i]);
    if (g_ep_out >= 0) close(g_ep_out);
    if (g_ep_in >= 0) close(g_ep_in);
    g_ep_out = g_ep_in = -1;
    sigaction(SIGUSR1, &g_old_wake, NULL);
    g_wake_installed = 0;
    errno = saved;
    return -1;
}

void bulk_close(void) {
    if (g_server_fd < 0 && g_pump_fd < 0) return;
    stop_pumps();
    while (((g_started & 1) && !atomic_load(&g_rx_done)) || ((g_started & 2) && !atomic_load(&g_tx_done))) {
        if ((g_started & 1) && !atomic_load(&g_rx_done)) pthread_kill(g_rx, SIGUSR1);
        if ((g_started & 2) && !atomic_load(&g_tx_done)) pthread_kill(g_tx, SIGUSR1);
        usleep(10000);
    }
    if (g_started & 1) pthread_join(g_rx, NULL);
    if (g_started & 2) pthread_join(g_tx, NULL);
    g_started = 0;
    if (g_server_fd >= 0) close(g_server_fd);
    if (g_pump_fd >= 0) close(g_pump_fd);
    if (g_ep_in >= 0) close(g_ep_in);
    if (g_ep_out >= 0) close(g_ep_out);
    g_server_fd = g_pump_fd = g_ep_in = g_ep_out = -1;
    if (g_wake_installed) { sigaction(SIGUSR1, &g_old_wake, NULL); g_wake_installed = 0; }
}
