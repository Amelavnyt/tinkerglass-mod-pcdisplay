#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Standalone build of pcdisplay_bridge (the platform build is `./tg build`)
# for the goggles (aarch64, bionic, API 28 = Android 9).
#
#   ./build.sh [OUTDIR]        Android NDK build (default OUTDIR: ./out)
#   ./build.sh host [OUTDIR]   x86-64 Linux build for protocol tests on the PC
#                              (pcdisplay_bridge_host; device features fail soft)
#
# Needs the Android NDK (r25+): $ANDROID_NDK_HOME, else the newest
# ~/Android/Sdk/ndk/*. Exits with status 3 when no NDK is found.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
SRCS="pcdisplay_bridge.c hwdec.c dispout.c headtrack.c rndis.c"
# tg_hub.h (the hub's client interface) and tg_contract.h come from the SDK
CFLAGS="-O2 -Wall -Wextra -Wno-unused-parameter -std=gnu11 -I$HERE/../../../device/sdk"

MODE=ndk
if [ "${1:-}" = "host" ]; then MODE=host; shift; fi
OUT="${1:-$HERE/out}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
cd "$HERE"

if [ "$MODE" = host ]; then
  # -DTG_HOST: -Z looks for the hub below $TG_ROOT (host tests)
  gcc $CFLAGS -DTG_HOST -g -o "$OUT/pcdisplay_bridge_host" $SRCS -ldl -lm -lpthread
  echo "built $OUT/pcdisplay_bridge_host"
  exit 0
fi

NDK="${ANDROID_NDK_HOME:-}"
if [ -z "$NDK" ]; then
  NDK=$(ls -d "$HOME"/Android/Sdk/ndk/*/ 2>/dev/null | sort -V | tail -1)
fi
CC="${NDK%/}/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android28-clang"
if [ -z "$NDK" ] || [ ! -x "$CC" ]; then
  echo "Android NDK clang not found (set ANDROID_NDK_HOME)" >&2
  exit 3
fi

"$CC" $CFLAGS -ffunction-sections -fdata-sections -Wl,--gc-sections \
  -o "$OUT/pcdisplay_bridge" $SRCS -ldl -lm
"${CC%/*}/llvm-strip" "$OUT/pcdisplay_bridge"
chmod 755 "$OUT/pcdisplay_bridge"
echo "built $OUT/pcdisplay_bridge ($(stat -c%s "$OUT/pcdisplay_bridge") bytes)"
