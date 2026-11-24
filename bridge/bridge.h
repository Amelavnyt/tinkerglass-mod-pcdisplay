// SPDX-License-Identifier: AGPL-3.0-or-later
#ifndef TG_BRIDGE_H
#define TG_BRIDGE_H
#include <stddef.h>
#include <stdint.h>
#include "proto.h"

uint64_t now_us(void);
/* $TG_RUN_DIR/<name>, default tinkerglass's run/pcdisplay */
const char *tmp_path(const char *name);
void vlog(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* hwdec.c — VC8000D via /dev/vdec0 (experimental) */
typedef struct hwdec hwdec_t;
/* a frame went to the display plane (stats only) */
typedef void (*hwdec_frame_cb)(void *user, uint64_t pts);
typedef struct {
    int no_reorder, flag24, val2c;   /* -L r,f,v  start-config knobs              */
    int direct_vops;                 /* -O plane[:mask]: VOP bitmask for zero-copy
                                        scan-out on VIDEO0 */
    int stereo;                      /* SBS stream: 3D display timing (1901), 0 = mono */
} hwdec_tune_t;
hwdec_t *hwdec_open(int codec, int w, int h, int nframes, int sync_dir,
                    const hwdec_tune_t *tune, hwdec_frame_cb cb, void *user);
int  hwdec_submit(hwdec_t *d, const uint8_t *au, int len, uint64_t pts);
void hwdec_close(hwdec_t *d);

/* dispout.c — zero-copy NV12 scan-out on DUSS_DISP_PLANE_VIDEO0 (experimental) */
typedef struct dispout dispout_t;
typedef void (*dispout_release_cb)(void *user, void *fb);
/* src_w/src_h: stream size; ≠ 1920x1080 → plane scaler to the panel (aspect kept) */
dispout_t *dispout_open(int vop_mask, int src_w, int src_h, int stereo_res, dispout_release_cb release, void *user);
int  dispout_push(dispout_t *o, void *fb);
void dispout_close(dispout_t *o);
void dispout_qsync_off(void);
void dispout_stereo_off(void);
void dispout_reset_stale_3d(void);
int  hwdec_hal_init(void);

/* rndis.c — USB network (RNDIS + DHCP) next to adb; 0 = active */
int rndis_setup(void);
#define RNDIS_ADDR "192.168.60.2"

/* headtrack.c — head attitude from tinkerglass's hub (core.hub, IMU provider, 100 Hz). A client
 * thread subscribes while head tracking is enabled; no DJI bus code in the bridge.         */
typedef void (*pose_cb_t)(float yaw, float pitch, float roll);   /* degrees */
int  headtrack_start(pose_cb_t cb);       /* client thread; nothing subscribed yet */
void headtrack_enable(int on);             /* subscribe / unsubscribe (idempotent) */
void headtrack_stop(void);
/* pcdisplay_bridge -Z: run the hub's MCU attitude stopper (recovery). */
int  headtrack_stop_cli(void);

#endif
