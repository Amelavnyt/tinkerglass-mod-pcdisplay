// stream.ts — PC Display from the browser: a low-latency stream to the goggles over USB.
//
//   getDisplayMedia → (MediaStreamTrackProcessor) VideoFrame → [GPU canvas: 16:9 + black bars]
//   → WebCodecs VideoEncoder (H.264 High, realtime, hardware) → Annex-B
//   → PC Display protocol over adb.createSocket("tcp:42420") → pcdisplay_bridge on the goggles
//   → VC8000D hardware decode → zero-copy scan-out on the display's VIDEO0 plane.
//
// Wire protocol: ./proto.ts, generated from ../protocol.json (ep_hdr_t + payload, little-endian).
import type { Adb } from "@yume-chan/adb";
import {
  EP_CODEC_H264, EP_CODEC_HEVC, EP_CTRL, EP_FLAG_KEY, EP_FRAME, EP_INFO, EP_LOG, EP_MAGIC0, EP_MAGIC1,
  EP_OP_HEADTRACK, EP_OP_RECENTER, EP_PING, EP_PONG, EP_PORT, EP_POSE, EP_STREAM, EP_VIDEO,
  ep_frame_t, ep_hdr_t, ep_info_t, ep_ping_t, ep_pong_t, ep_pose_t, ep_stream_t, ep_video_t,
} from "./proto.ts";
// one-shot command over ya-webadb (the panel gets the raw Adb of the web app)
const run = (adb: Adb, cmd: string) => adb.subprocess.noneProtocol.spawnWaitText(cmd);

// core.menu's launch request (contract files.launch_req): the bridge starts as from the
// goggles' menu, in the UI's SELinux domain, so it may use the hub (head tracking)
const LAUNCH_REQ = "/data/vendor/tinkerglass/run/menu/launch.req";

export interface StreamOptions {
  adb: Adb;
  fps: number;              // 60 / 100 (panel runs at 100 Hz)
  bitrate: number;          // bit/s
  codec?: "h264" | "hevc";  // hevc: H.265 if the browser can encode it (else H.264); the goggles decode both in hardware
  gopSeconds?: number;      // keyframe interval (default 2 s)
  metrics?: boolean;        // pcdisplay_bridge -M: display timing, reported every 3 s (onDisplayTiming)
  headTracking?: boolean;   // MCU head orientation (EP_POSE → onPose); off by default, setHeadTracking() later
  onPose?: (p: Pose) => void;
  onStatus?: (s: StreamStats) => void;
  onDisplayTiming?: (t: DisplayTiming) => void;
  onLog?: (line: string) => void;
  onStop?: (reason: string) => void;
}

export interface StreamStats {
  fps: number; mbps: number;
  sendToShownP50: number; sendToShownP95: number;   // ms, PC send → goggles display push
  captureToSendP50: number | null;                  // ms, capture → encoded+sent (if timestamps usable)
  encodeP50: number;                                // ms, frame into encoder → chunk out
  decodeP50: number;                                // ms, on the goggles
  dropped: number; encDropped: number;
  encoder: string;
}

// pcdisplay_bridge -M (dispout.c), one line every 3 s, forwarded over the socket as EP_LOG:
//   "dispout[M]: push→latch p50 A p95 B max C ms | refresh interval p50 D p95 E max F ms | n=N"
// push→latch: decoded frame handed to the display → the panel refresh that starts showing it
// (waiting for scan-out; 0–10 ms at 100 Hz, more if frames queue up). refresh interval: time
// between two shown-frame changes (10 ms = a new frame on every 100 Hz refresh).
export interface DisplayTiming {
  latchP50: number; latchP95: number; latchMax: number;
  intervalP50: number; intervalP95: number; intervalMax: number;
  n: number;
}
const METRICS_RE = /^dispout\[M\]: push→latch p50 ([\d.]+) p95 ([\d.]+) max ([\d.]+) ms \| refresh interval p50 ([\d.]+) p95 ([\d.]+) max ([\d.]+) ms \| n=(\d+)/;
export function parseDisplayTiming(line: string): DisplayTiming | null {
  const m = METRICS_RE.exec(line);
  if (!m) return null;
  const v = m.slice(1).map(Number);
  return { latchP50: v[0], latchP95: v[1], latchMax: v[2], intervalP50: v[3], intervalP95: v[4], intervalMax: v[5], n: v[6] };
}

// ep_pose_t: degrees, +yaw = right, +pitch = up, +roll = right ear down; yaw is relative to
// the direction at start / last recenter (pitch and roll are gravity-referenced).
export interface Pose { yaw: number; pitch: number; roll: number; tDevUs: number; }

export interface StreamHandle {
  readonly active: boolean;
  stop(reason?: string): Promise<void>;
  setHeadTracking(on: boolean): void;   // starts/stops the goggles' IMU stream
  recenter(): void;
}

const pct = (v: number[], q: number) => {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};
const nowUs = () => Math.round(performance.now() * 1000);

function msg(type: number, payload: Uint8Array, flags = 0): Uint8Array {
  const b = new Uint8Array(ep_hdr_t.size + payload.length);
  const dv = new DataView(b.buffer);
  b[ep_hdr_t.magic0] = EP_MAGIC0; b[ep_hdr_t.magic1] = EP_MAGIC1;
  b[ep_hdr_t.type] = type; b[ep_hdr_t.flags] = flags;
  dv.setUint32(ep_hdr_t.len, payload.length, true);
  b.set(payload, ep_hdr_t.size);
  return b;
}

// Codec strings to try, best first. The goggles decode all of them in hardware; a browser's
// hardware encoder often offers only some profiles or levels (High 5.1 is needed above
// ~64 fps at 1080p, level 4.x is fine at 60).
const HEVC = ["hvc1.1.6.L153.B0", "hvc1.1.6.L123.B0"];
const H264 = ["avc1.640033", "avc1.64002A", "avc1.4D402A", "avc1.42E02A"];

/** The first configuration this browser can encode in hardware at 1080p, or null. */
async function hardwareConfig(fps: number, bitrate: number, hevc: boolean): Promise<{ cfg: VideoEncoderConfig; isHevc: boolean } | null> {
  if (typeof window === "undefined" || !("VideoEncoder" in window)) return null;
  const tries: [string, boolean][] = [...(hevc ? HEVC.map((c) => [c, true] as [string, boolean]) : []), ...H264.map((c) => [c, false] as [string, boolean])];
  for (const [codec, isHevc] of tries) {
    const cfg = {
      codec, width: 1920, height: 1080, bitrate, framerate: fps, latencyMode: "realtime", bitrateMode: "constant",
      hardwareAcceleration: "prefer-hardware", ...(isHevc ? { hevc: { format: "annexb" } } : { avc: { format: "annexb" } }),
    } as VideoEncoderConfig;
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return { cfg, isHevc }; } catch { /* unknown codec string */ }
  }
  return null;
}

/** "H.265" / "H.264" when this browser can encode 1080p in hardware, else null. */
export async function hardwareEncoder(fps = 60): Promise<string | null> {
  const r = await hardwareConfig(fps, 20e6, true);
  return r ? (r.isHevc ? "H.265" : "H.264") : null;
}

export async function startStream(o: StreamOptions): Promise<StreamHandle> {
  // always the panel size: the goggles have no scaler (a smaller stream would be a small
  // picture in the middle); the capture is scaled to fit on the PC (canvas below)
  const W = 1920, H = 1080, fps = o.fps;
  const gop = Math.max(1, Math.round((o.gopSeconds ?? 2) * fps));
  const say = (s: string) => o.onLog?.(s);

  if (!("VideoEncoder" in window)) throw new Error("WebCodecs VideoEncoder not available (use Chrome/Chromium)");

  // ---- encoder config: realtime, hardware only (the first profile/level the browser offers) ----
  // A software encoder can't keep up with 1080p at these rates (latency, CPU, heat on
  // laptops), so the browser path needs a hardware encoder; eyepiece-pc covers everything else.
  const found = await hardwareConfig(fps, o.bitrate, o.codec === "hevc");
  if (!found) throw new Error(`this browser has no hardware video encoder for ${W}x${H} at ${fps} fps (check chrome://gpu); use eyepiece-pc instead`);
  const { cfg, isHevc } = found;
  if (o.codec === "hevc" && !isHevc) say("H.265 encoding not supported by this browser, using H.264");
  const encName = `${isHevc ? "H.265" : "H.264"} hardware`;

  // ---- capture (user picks screen/window) ----
  const media = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: fps, max: fps }, width: { ideal: W }, height: { ideal: H } } as MediaTrackConstraints,
    audio: false,
  });
  const track = media.getVideoTracks()[0];
  try { (track as MediaStreamTrack & { contentHint: string }).contentHint = "motion"; } catch { /* ignore */ }

  // ---- bridge on the goggles ----
  // Started by core.menu, as from the menu (a running bridge hands over through its lock).
  const bridge = "PC Display's bridge";
  const line = `pcdisplay -1${o.metrics ? " -M" : ""}`;
  const taken = await run(o.adb, `printf '%s\\n' '${line}' > ${LAUNCH_REQ}.tmp && mv -f ${LAUNCH_REQ}.tmp ${LAUNCH_REQ} && ` +
    `i=0; while [ -e ${LAUNCH_REQ} ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done; [ -e ${LAUNCH_REQ} ] && rm -f ${LAUNCH_REQ} && echo none; true`);
  if (taken.includes("none")) {
    media.getTracks().forEach(t => t.stop());
    throw new Error("the mods are not running on the goggles: start them first, then PC Display");
  }
  let sock = null as Awaited<ReturnType<Adb["createSocket"]>> | null;
  for (let i = 0; i < 25 && !sock; i++) {
    await new Promise(r => setTimeout(r, 200));
    try { sock = await o.adb.createSocket(`tcp:${EP_PORT}`); } catch { /* not listening yet */ }
  }
  if (!sock) { media.getTracks().forEach(t => t.stop()); throw new Error(`could not connect to the PC Display bridge on tcp:${EP_PORT}`); }
  say(`tinkerglass: connected to ${bridge}, encoder ${encName}, ${W}x${H}@${fps}, ${(o.bitrate / 1e6).toFixed(0)} Mbit/s`);
  const writer = sock.writable.getWriter();

  let running = true;
  let offsetUs: number | null = null, bestRtt = Infinity;
  const st = { sent: 0, bytes: 0, lat: [] as number[], cap: [] as number[], enc: [] as number[], dec: [] as number[],
               dropped: 0, encDropped: 0 };
  const capTs = new Map<number, number>();     // frame timestamp → performance.now() µs at encode()

  const send = (b: Uint8Array) => writer.write(b).catch(e => { if (running) stop("socket: " + (e as Error).message); });

  // ---- receive: PONG (clock sync), FRAME (timings), LOG, INFO ----
  (async () => {
    const reader = sock!.readable.getReader();
    let buf = new Uint8Array(0);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const nb = new Uint8Array(buf.length + value.length); nb.set(buf); nb.set(value, buf.length); buf = nb;
        const hdrLen = ep_hdr_t.size;
        while (buf.length >= hdrLen) {
          const dv = new DataView(buf.buffer, buf.byteOffset);
          const len = dv.getUint32(ep_hdr_t.len, true);
          if (buf.length < hdrLen + len) break;
          const type = buf[ep_hdr_t.type], p = buf.subarray(hdrLen, hdrLen + len);
          const pv = new DataView(p.buffer, p.byteOffset, p.byteLength);
          if (type === EP_POSE && len >= ep_pose_t.size) {
            o.onPose?.({ tDevUs: Number(pv.getBigUint64(ep_pose_t.t_dev_us, true)), yaw: pv.getFloat32(ep_pose_t.yaw_deg, true),
                         pitch: pv.getFloat32(ep_pose_t.pitch_deg, true), roll: pv.getFloat32(ep_pose_t.roll_deg, true) });
          } else if (type === EP_PONG && len >= ep_pong_t.size) {
            const tPc = Number(pv.getBigUint64(ep_pong_t.t_pc_us, true)), tDev = Number(pv.getBigUint64(ep_pong_t.t_dev_us, true));
            const rtt = nowUs() - tPc;
            if (rtt < bestRtt) { bestRtt = rtt; offsetUs = tDev - (tPc + rtt / 2); }
          } else if (type === EP_FRAME && len >= ep_frame_t.size) {
            const pts = Number(pv.getBigUint64(ep_frame_t.pts_us, true)), tShown = Number(pv.getBigUint64(ep_frame_t.t_shown_us, true));
            st.dec.push(pv.getUint32(ep_frame_t.decode_us, true) / 1000);
            st.dropped = pv.getUint32(ep_frame_t.dropped, true);
            if (offsetUs !== null) st.lat.push((tShown - offsetUs - pts) / 1000);
          } else if (type === EP_LOG) {
            const line = new TextDecoder().decode(p);
            const t = parseDisplayTiming(line);
            if (t) o.onDisplayTiming?.(t);
            say("goggles: " + line);
          } else if (type === EP_INFO && len >= ep_info_t.size) {
            const d = p[ep_info_t.decoder];
            say(`tinkerglass: bridge v${pv.getUint32(ep_info_t.version, true)}, decoder=${["none", "software", "hardware"][d] ?? d}`);
          }
          buf = buf.slice(hdrLen + len);
        }
      }
    } catch { /* closed */ }
    if (running) stop("bridge closed the connection");
  })();

  const sendPing = () => {
    const b = new Uint8Array(ep_ping_t.size); new DataView(b.buffer).setBigUint64(ep_ping_t.t_pc_us, BigInt(nowUs()), true);
    void send(msg(EP_PING, b));
  };
  const ping = setInterval(sendPing, 1000);
  sendPing();

  // stream header: the hardware decoder allocates buffers from it
  { const b = new Uint8Array(ep_stream_t.size), dv = new DataView(b.buffer);
    dv.setUint16(ep_stream_t.width, W, true); dv.setUint16(ep_stream_t.height, H, true);
    b[ep_stream_t.codec] = isHevc ? EP_CODEC_HEVC : EP_CODEC_H264; b[ep_stream_t.fps] = Math.min(255, fps);
    void send(msg(EP_STREAM, b)); }
  const setHeadTracking = (on: boolean) => { if (running) void send(msg(EP_CTRL, new Uint8Array([EP_OP_HEADTRACK, on ? 1 : 0]))); };
  const recenter = () => { if (running) void send(msg(EP_CTRL, new Uint8Array([EP_OP_RECENTER]))); };
  if (o.headTracking) setHeadTracking(true);

  // ---- encoder ----
  const enc = new VideoEncoder({
    output: (chunk) => {
      const t = nowUs();
      const tIn = capTs.get(chunk.timestamp);
      capTs.delete(chunk.timestamp);
      if (tIn !== undefined) st.enc.push((t - tIn) / 1000);
      // capture → send, if the frame timestamp is on the performance.now() clock (Chromium: yes)
      const age = t - chunk.timestamp;
      if (age > 0 && age < 500_000) st.cap.push(age / 1000);
      const p = new Uint8Array(ep_video_t.size + chunk.byteLength);
      const dv = new DataView(p.buffer);
      // codec per access unit: the bridge picks its decoder from this byte, not from EP_STREAM
      dv.setBigUint64(ep_video_t.pts_us, BigInt(t), true); p[ep_video_t.codec] = isHevc ? EP_CODEC_HEVC : EP_CODEC_H264;
      chunk.copyTo(p.subarray(ep_video_t.size));
      void send(msg(EP_VIDEO, p, chunk.type === "key" ? EP_FLAG_KEY : 0));
      st.sent++; st.bytes += chunk.byteLength;
    },
    error: (e) => { if (running) stop("encoder: " + e.message); },
  });
  enc.configure(cfg);

  // ---- frames: 16:9 + black bars on a GPU canvas when the source isn't W×H ----
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true })!;
  let n = 0;
  const encodeFrame = (f: VideoFrame) => {
    if (!running) { f.close(); return; }
    if (enc.encodeQueueSize > 1) { st.encDropped++; f.close(); return; }   // never queue: drop
    let frame = f;
    if (f.displayWidth !== W || f.displayHeight !== H) {
      const s = Math.min(W / f.displayWidth, H / f.displayHeight);
      const w = Math.round(f.displayWidth * s), h = Math.round(f.displayHeight * s);
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
      ctx.drawImage(f, (W - w) >> 1, (H - h) >> 1, w, h);
      frame = new VideoFrame(canvas, { timestamp: f.timestamp });
      f.close();
    }
    capTs.set(frame.timestamp, nowUs());
    enc.encode(frame, { keyFrame: n++ % gop === 0 });
    frame.close();
  };

  let readerAbort: (() => void) | null = null;
  const MSTP = (window as unknown as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } }).MediaStreamTrackProcessor;
  if (MSTP) {
    const r = new MSTP({ track }).readable.getReader();
    readerAbort = () => { void r.cancel(); };
    (async () => {
      try { for (;;) { const { value, done } = await r.read(); if (done) break; encodeFrame(value); } } catch { /* stopped */ }
    })();
  } else {
    const v = document.createElement("video");
    v.srcObject = media; v.muted = true; await v.play();
    const cb = () => { if (!running) return; encodeFrame(new VideoFrame(v, { timestamp: nowUs() })); v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
  }
  track.addEventListener("ended", () => stop("screen share ended"));

  // ---- stats ----
  let tLast = performance.now(), sentLast = 0, bytesLast = 0;
  const statT = setInterval(() => {
    const t = performance.now(), dt = (t - tLast) / 1000;
    o.onStatus?.({
      fps: (st.sent - sentLast) / dt, mbps: (st.bytes - bytesLast) * 8 / dt / 1e6,
      sendToShownP50: pct(st.lat, 0.5), sendToShownP95: pct(st.lat, 0.95),
      captureToSendP50: st.cap.length ? pct(st.cap, 0.5) : null,
      encodeP50: pct(st.enc, 0.5), decodeP50: pct(st.dec, 0.5),
      dropped: st.dropped, encDropped: st.encDropped, encoder: encName,
    });
    tLast = t; sentLast = st.sent; bytesLast = st.bytes;
    st.lat = []; st.cap = []; st.enc = []; st.dec = [];
  }, 3000);

  async function stop(reason = "stopped") {
    if (!running) return;
    running = false;
    clearInterval(ping); clearInterval(statT);
    readerAbort?.();
    media.getTracks().forEach(t => t.stop());
    try { enc.close(); } catch { /* ignore */ }
    try { await writer.close(); } catch { /* ignore */ }
    try { await sock!.close(); } catch { /* ignore */ }   // bridge runs with -1: exits → UI restored
    o.onStop?.(reason);
  }

  return { get active() { return running; }, stop, setHeadTracking, recenter };
}
