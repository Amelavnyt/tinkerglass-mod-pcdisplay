// SPDX-License-Identifier: AGPL-3.0-or-later
/* Pose.device_us: the hub's stamp of the sample when it is one of the last second, else now. */
#include <assert.h>
#include <stdio.h>
#include "../bridge.h"

int main(void) {
    const uint64_t now = 50000000u;
    assert(ep_pose_time(now - 1500, now) == now - 1500);          /* the hub's stamp, 1.5 ms before */
    assert(ep_pose_time(now, now) == now);
    assert(ep_pose_time(0, now) == now);                          /* no stamp */
    assert(ep_pose_time(now + 1, now) == now);                    /* from the future: not this clock */
    assert(ep_pose_time(now - 1000000u, now) == now);             /* a second old: damaged */
    assert(ep_pose_time(now - 999999u, now) == now - 999999u);
    puts("pose times as stamped by the hub");
    return 0;
}
