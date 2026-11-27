// stream.ts — PC Display from the browser: a low-latency stream to the goggles over USB.
//
//   getDisplayMedia → (MediaStreamTrackProcessor) VideoFrame → [GPU canvas: 16:9 + black bars]
//   → WebCodecs VideoEncoder (H.264 High, realtime, hardware) → Annex-B
//   → bridge protocol (./wire.ts) on the goggles' USB video interface → pcdisplay_bridge
//   → VC8000D hardware decode → zero-copy scan-out on the display's VIDEO0 plane.
//
// No ADB: the bridge is started through the control link (control 0, the web app's interface:
// a Launch that core.link turns into the menu's launch request, so the bridge runs as from the
// goggles' menu), then the stream uses the video interface (WebUSB claims per interface, so the
// web app's ADB connection is not touched).
//
// The protocol is eyepiece-pc's (protobuf, version 4): the bridge sends Info, the panel answers
// with one Configure (codec, mono layout) and starts sending video once that is acknowledged.
import { connectControl, openInterface, ROLE, USB_PROTOCOL } from "#core/link.ts";
import { CODEC, CONFIGURE, CONTROL, EP_VERSION, RecordReader, decode, encode, type Incoming } from "./wire.ts";

export interface StreamOptions {
  usb: USBDevice;           // the goggles (the web app's granted device)
  fps: number;              // 60 / 100 (panel runs at 100 Hz)
  bitrate: number;          // bit/s
  codec?: "h264" | "hevc";  // hevc: H.265 if the browser can encode it (else H.264); the goggles decode both in hardware
  gopSeconds?: number;      // keyframe interval (default 2 s)
  headTracking?: boolean;   // MCU head orientation (Pose → onPose); off by default, setHeadTracking() later
  onPose?: (p: Pose) => void;
  onStatus?: (s: StreamStats) => void;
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

// Pose: degrees, +yaw = right, +pitch = up, +roll = right ear down; yaw is relative to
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
  // A session bridge (-1: exits with this stream) through the control link; a running bridge
  // hands over through its lock. The answer comes once it serves the video interface.
  let video: Awaited<ReturnType<typeof openInterface>>;
  try {
    const control = await connectControl(o.usb, 0, ROLE.WEB_APP, "tinkerglass web app");
    try {
      const r = await control.launch({ entry: "pcdisplay", args: ["-1"], replace: true, readyTimeoutMs: 10000 });
      say(`tinkerglass: bridge started (pid ${r.pid})`);
    } finally {
      await control.close();                     // control 0 is free again for the rest of the app
    }
    video = await openInterface(o.usb, USB_PROTOCOL.video, "video interface");
  } catch (e) {
    media.getTracks().forEach(t => t.stop());
    throw e;
  }
  say(`tinkerglass: connected to PC Display's bridge over USB, encoder ${encName}, ${W}x${H}@${fps}, ${(o.bitrate / 1e6).toFixed(0)} Mbit/s`);
  // one transfer at a time, in order: records must not interleave
  let tail: Promise<void> = Promise.resolve();
  const writer = {
    write: (b: Uint8Array) => (tail = tail.then(() => video.send(b))),
    close: async () => { await tail.catch(() => {}); await video.close(); },
  };

  let running = true;
  let offsetUs: number | null = null, bestRtt = Infinity;
  const st = { sent: 0, bytes: 0, lat: [] as number[], cap: [] as number[], enc: [] as number[], dec: [] as number[],
               dropped: 0, encDropped: 0 };
  const capTs = new Map<number, number>();     // frame timestamp → performance.now() µs at encode()

  const send = (b: Uint8Array) => writer.write(b).catch(e => { if (running) stop("USB: " + (e as Error).message); });

  // ---- receive: Pong (clock sync), Frame (timings), Log, Info, acknowledgements ----
  const waiting = new Map<string, (status: number) => void>();       // request id → acknowledgement
  const onMessage = (m: Incoming) => {
    switch (m.type) {
      case "pose":
        o.onPose?.({ tDevUs: m.pose.deviceUs, yaw: m.pose.yaw, pitch: m.pose.pitch, roll: m.pose.roll });
        break;
      case "pong": {
        const rtt = nowUs() - m.pcUs;
        if (rtt < bestRtt) { bestRtt = rtt; offsetUs = m.deviceUs - (m.pcUs + rtt / 2); }
        break;
      }
      case "frame":
        st.dec.push(m.frame.decodeUs / 1000);
        st.dropped = m.frame.dropped;
        if (offsetUs !== null) st.lat.push((m.frame.shownUs - offsetUs - m.frame.ptsUs) / 1000);
        break;
      case "log": say("goggles: " + m.line); break;
      case "info":
        say(`tinkerglass: bridge v${m.info.version}, decoder=${["none", "software", "hardware"][m.info.decoder] ?? m.info.decoder}`);
        infoSeen?.(m.info.version);
        break;
      case "configure_ack": waiting.get(m.id)?.(m.status); waiting.delete(m.id); break;
    }
  };
  let infoSeen: ((version: number) => void) | undefined;
  const info = new Promise<number>((ok) => { infoSeen = ok; });
  (async () => {
    const records = new RecordReader();
    try {
      for (;;) {
        const value = await video.recv();
        for (const r of records.push(value)) onMessage(decode(r));
      }
    } catch { /* released, or a record that is not ours */ }
    if (running) stop("the bridge's USB connection ended");
  })();

  const ping = setInterval(() => void send(encode.ping(nowUs())), 1000);
  void send(encode.ping(nowUs()));

  // the one message that describes the stream (the decoder allocates its buffers from it); video
  // starts after the acknowledgement. The bridge refuses it (3) if a menu-started bridge already
  // decodes something else.
  const codecId = isHevc ? CODEC.HEVC : CODEC.H264;
  const answer = new Promise<number>((ok) => waiting.set("1", ok));
  const abandon = async (why: string) => {            // before the encoder and the stats exist
    running = false;
    clearInterval(ping);
    media.getTracks().forEach(t => t.stop());
    try { await writer.close(); } catch { /* ignore */ }
    throw new Error(why);
  };
  const version = await Promise.race([info, new Promise<number>((ok) => setTimeout(() => ok(-1), 5000))]);
  if (version !== EP_VERSION)
    await abandon(version < 0 ? "the bridge did not answer" : `the bridge speaks protocol ${version}, this panel ${EP_VERSION}: update the mods`);
  void send(encode.configure("1", codecId));
  const status = await Promise.race([answer, new Promise<number>((ok) => setTimeout(() => ok(-1), 5000))]);
  if (status !== CONFIGURE.READY)
    await abandon(status === CONFIGURE.UNSUPPORTED
      ? "the bridge is already showing something else: close PC Display on the goggles and start it again"
      : status < 0 ? "the bridge did not acknowledge the stream" : `the bridge refused the stream (status ${status})`);
  const setHeadTracking = (on: boolean) => { if (running) void send(encode.control(CONTROL.HEADTRACK, on)); };
  const recenter = () => { if (running) void send(encode.control(CONTROL.RECENTER)); };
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
      const au = new Uint8Array(chunk.byteLength);
      chunk.copyTo(au);
      // the codec per access unit must match the acknowledged Configure, or the bridge drops us
      void send(encode.video(t, codecId, chunk.type === "key", au));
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
    try { await send(encode.control(CONTROL.QUIT)); } catch { /* ignore */ }   // the -1 bridge exits → UI restored
    try { await writer.close(); } catch { /* ignore */ }   // releases the video interface
    o.onStop?.(reason);
  }

  return { get active() { return running; }, stop, setHeadTracking, recenter };
}
