// SPDX-License-Identifier: AGPL-3.0-or-later
/* The USB pump with FIFOs standing in for the FunctionFS endpoint files: bytes cross in both
 * directions, a session ends when the stream breaks, and the interface can be opened again. */
#include <assert.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <time.h>

#define TG_USB_FFS_DIR "/tmp/tg-usb-bulk-test"
#include "../usb_bulk.c"

uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000u + (uint64_t)ts.tv_nsec / 1000u;
}
void vlog(const char *fmt, ...) { (void)fmt; }

static void read_exact(int fd, void *buf, size_t n) {
    uint8_t *p = buf;
    struct pollfd pf = { .fd = fd, .events = POLLIN };
    while (n) {
        assert(poll(&pf, 1, 3000) == 1);
        ssize_t r = read(fd, p, n);
        assert(r > 0);
        p += r;
        n -= (size_t)r;
    }
}

int main(void) {
    system("rm -rf " TG_USB_FFS_DIR);
    assert(mkdir(TG_USB_FFS_DIR, 0700) == 0);
    assert(!bulk_ready());
    assert(mkfifo(EP_OUT, 0600) == 0 && mkfifo(EP_IN, 0600) == 0);
    assert(bulk_ready());

    /* the "host" ends, opened first so that the bridge's opens don't block */
    int host_out = open(EP_OUT, O_RDWR | O_NONBLOCK);     /* host to goggles: we write */
    int host_in = open(EP_IN, O_RDWR | O_NONBLOCK);       /* goggles to host: we read */
    assert(host_out >= 0 && host_in >= 0);

    for (int round = 0; round < 3; round++) {             /* a session, then the interface again */
        int fd = bulk_open();
        assert(fd >= 0);
        assert(bulk_open() == fd);                        /* idempotent while open */

        uint8_t rec[300];
        for (size_t i = 0; i < sizeof rec; i++) rec[i] = (uint8_t)(i + round);
        assert(write(host_out, rec, sizeof rec) == (ssize_t)sizeof rec);
        uint8_t got[sizeof rec];
        read_exact(fd, got, sizeof got);
        assert(!memcmp(rec, got, sizeof rec));

        for (size_t i = 0; i < sizeof rec; i++) rec[i] = (uint8_t)(255 - i - round);
        assert(write(fd, rec, sizeof rec) == (ssize_t)sizeof rec);
        read_exact(host_in, got, sizeof got);
        assert(!memcmp(rec, got, sizeof rec));

        if (round == 1) {                                 /* the endpoint breaks: the session ends */
            shutdown(g_pump_fd, SHUT_RDWR);
            struct pollfd pf = { .fd = fd, .events = POLLIN };
            assert(poll(&pf, 1, 3000) == 1);
            char c;
            assert(recv(fd, &c, 1, 0) == 0);              /* EOF, not a hang */
        }
        bulk_close();                                     /* joins the pumps blocked in the endpoints */
    }
    bulk_close();                                         /* closing twice is fine */
    system("rm -rf " TG_USB_FFS_DIR);
    puts("usb bulk pump ok");
    return 0;
}
