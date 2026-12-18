// stream.ts — PC Display from the browser: a low-latency stream to the goggles over USB.
//
//   app page: getDisplayMedia → VideoFrame → [16:9 + black bars, skipped for a 1920x1080 source]
//             → WebCodecs VideoEncoder (H.264/H.265, realtime; ./encoder.ts picks the configuration)
//   panel:    Annex-B chunks (client.capture) → bridge protocol (./wire.ts) on the goggles' USB video
//             interface → pcdisplay_bridge → VC8000D hardware decode → scan-out on the VIDEO0 plane.
//
// The app page captures and encodes because browsers refuse screen capture in the panel's
// opaque-origin frame ("Invalid security origin").
//
// No ADB: the bridge is started through the control link (control 0, the web app's interface:
// a Launch that core.link turns into the menu's launch request, so the bridge runs as from the
// goggles' menu), then the stream uses the video interface (WebUSB claims per interface, so the
// web app's ADB connection is not touched).
//
// The protocol is eyepiece-pc's (protobuf, version 4): the bridge sends Info, the panel answers
// with one Configure (codec, mono layout) and starts sending video once that is acknowledged.
import type { CaptureEncoder, PanelClient } from "#tg/panel";
import { describe, pairName, refusal, select, type Candidate, type Probe, type Selection, type Want, type AccelPref, type CodecPref } from "./encoder.ts";
import { KEYREQ_MIN_MS, KeyRequests, asksForKeyframe } from "./keyreq.ts";
import { CODEC, CONFIGURE, CONTROL, EP_VERSION, RecordReader, decode, encode, type Incoming } from "./wire.ts";
import { StreamWriter } from "./writer.ts";

/** The keyframe interval when the caller names none. The bridge asks for a keyframe whenever it
 *  needs one (KeyRequest, ./keyreq.ts), so the periodic one is only a safety net: rare ones keep
 *  the bit rate even (every keyframe is a burst several times a frame's size). */
export const GOP_SECONDS = 10;

/** The frame rate to offer first: the goggles' panel refreshes about 100 times a second, so 100 fps
 *  moves evenly; 60 fps on it is shown for 2, 2, 1 refreshes in turn. 100 only where this
 *  computer's display (`refresh`, Hz, null when unknown) can deliver as many new frames. */
export const defaultFps = (refresh: number | null): 60 | 100 => (refresh !== null && refresh >= 99 ? 100 : 60);

// always the panel size: the goggles have no scaler (a smaller stream would be a small picture
// in the middle); the app page scales other sources to fit
export const W = 1920, H = 1080;

/** What the share picker offers first. */
export type Surface = "monitor" | "window" | "browser";

/** "2560x1440" → whether it is the goggles' own size (shown pixel for pixel, no scaling). */
export const isNative = (source: string) => source === `${W}x${H}`;

export interface StreamOptions {
  client: PanelClient;
  selection: Selection;     // from probeEncoders, made before the click (the picker needs the click)
  surface: Surface;
  signal?: AbortSignal;
  fps: number;              // 60 / 100 (panel runs at 100 Hz)
  bitrate: number;          // bit/s
  codec: CodecPref;         // an explicit codec is honoured or refused; only "auto" falls back
  accel: AccelPref;         // hardware / software encoder, same rule
  gopSeconds?: number;      // keyframe interval (default GOP_SECONDS; the bridge asks for others)
  headTracking?: boolean;   // MCU head orientation (Pose → onPose); off by default, setHeadTracking() later
  onPose?: (p: Pose) => void;
  onStatus?: (s: StreamStats) => void;
  onEncoder?: (e: ActualEncoder) => void;   // once the encoder runs
  onLog?: (line: string) => void;
  onStop?: (reason: string) => void;
}

/** The encoder that runs: the configuration it accepted and what its output says. */
export interface ActualEncoder {
  candidate: Candidate;
  summary: string;          // one line for the panel (./encoder.ts describe)
  codecString: string;      // from the encoder's first output (decoderConfig), else the configured one
  width: number; height: number;   // coded size from that output, else the configured one
}

export interface StreamStats {
  fps: number;                                      // encoded and sent, per second
  captureFps: number;                               // frames the screen capture delivered, per second
  trackFps: number | null;                          // the capture track's frame-rate setting
  source: string;                                   // captured size ("2560x1440"), before scaling
  mbps: number;
  sendToShownP50: number; sendToShownP95: number;   // ms, PC send → goggles display push
  encodeP50: number;                                // ms, frame into encoder → chunk out
  decodeP50: number;                                // ms, on the goggles
  dropped: number;                                  // on the goggles (cumulative)
  encDropped: number;                               // skipped because the encoder or USB was busy, this interval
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

/** VideoEncoder.isConfigSupported; false where WebCodecs is missing. */
export const browserProbe: Probe = async (config) =>
  typeof VideoEncoder !== "undefined" && !!(await VideoEncoder.isConfigSupported(config)).supported;

/** What the browser confirms for these choices at the panel size (no encoder is opened). */
export function probeEncoders(fps: number, bitrate: number, codec: CodecPref, accel: AccelPref): Promise<Selection> {
  return select({ codec, accel, fps, bitrate, width: W, height: H }, browserProbe);
}

/** This page's display refresh rate (requestAnimationFrame over ~0.5 s), or null if hidden. */
export function measureRefresh(ms = 500): Promise<number | null> {
  return new Promise((ok) => {
    if (typeof requestAnimationFrame === "undefined" || document.hidden) return ok(null);
    let n = 0, t0 = 0;
    const tick = (t: number) => {
      if (!t0) t0 = t;
      else n++;
      if (t - t0 < ms) requestAnimationFrame(tick);
      else ok(n > 5 ? Math.round(n / ((t - t0) / 1000)) : null);
    };
    requestAnimationFrame(tick);
  });
}

const captureEncoder = (c: Candidate, bitrate: number): CaptureEncoder => ({
  codec: c.config.codec, bitrate, framerate: c.framerate, bitrateMode: c.bitrateMode,
  hardwareAcceleration: c.config.hardwareAcceleration as CaptureEncoder["hardwareAcceleration"],
});

export async function startStream(o: StreamOptions): Promise<StreamHandle> {
  const fps = o.fps;
  const gop = Math.max(1, Math.round((o.gopSeconds ?? GOP_SECONDS) * fps));
  const say = (s: string) => o.onLog?.(s);
  const want: Want = { codec: o.codec, accel: o.accel, fps, bitrate: o.bitrate, width: W, height: H };
  const sel = o.selection;
  if (!sel.candidates.length) throw new Error(refusal(want, sel.refused));

  // ---- capture and encoder, in the app page (first: the share picker needs the click) ----
  const capture = o.client.capture;
  const started = await capture.start({
    surface: o.surface, width: W, height: H, fps, gop,
    encoders: sel.candidates.map((c) => captureEncoder(c, o.bitrate)),
  });
  for (const f of started.failures) say(`encoder did not start: ${f}`);
  const cand = sel.candidates[started.encoder];
  if (!cand) { await capture.stop(); throw new Error("the app picked an unknown encoder"); }
  const actual: ActualEncoder = { candidate: cand, summary: describe(cand, want), codecString: started.codec, width: started.width, height: started.height };
  const encName = pairName(cand.codec, cand.accel);
  say(`encoder: ${actual.summary}; first output ${actual.codecString} ${actual.width}x${actual.height}`);
  o.onEncoder?.(actual);

  // ---- bridge on the goggles ----
  // A session bridge (-1: exits with this stream) through the control link; a running bridge
  // hands over through its lock. The answer comes once it serves the video interface.
  const video = o.client.video;
  let videoOpened = false;
  try {
    o.signal?.throwIfAborted();
    await o.client.launch(0, ["-1"]);
    o.signal?.throwIfAborted();
    await video.open();
    videoOpened = true;
    o.signal?.throwIfAborted();
  } catch (e) {
    await capture.stop().catch(() => {});
    if (videoOpened) await video.close();
    throw e;
  }
  say(`tinkerglass: connected to PC Display's bridge over USB, encoder ${encName}, ${W}x${H}@${fps}, ${(o.bitrate / 1e6).toFixed(0)} Mbit/s`);
  const writer = new StreamWriter((bytes) => video.send(bytes));

  let running = true;
  let statT: ReturnType<typeof setInterval> | undefined;
  const abortStream = () => { void stop("panel closed"); };
  let offsetUs: number | null = null, bestRtt = Infinity;
  const st = { sent: 0, bytes: 0, lat: [] as number[], dec: [] as number[], dropped: 0, usbDropped: 0 };

  const send = (b: Uint8Array) => writer.control(b).catch(e => { if (running) void stop("USB: " + (e as Error).message); });

  // ---- keyframes: the bridge's requests (at most one per KEYREQ_MIN_MS) and the writer's recovery ----
  const keys = new KeyRequests(() => performance.now());
  let keyTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryAsked = false;
  const askKey = () => {
    if (!running) return;
    if (keys.take()) { void capture.key().catch(() => {}); return; }
    if (keys.pending && keyTimer === undefined)
      keyTimer = setTimeout(() => { keyTimer = undefined; askKey(); }, KEYREQ_MIN_MS);
  };
  const keyRequested = () => { keys.request(); askKey(); };
  const recover = () => {
    if (recoveryAsked) return;
    recoveryAsked = true;
    void capture.key().catch(() => {});
  };

  // ---- receive: Pong (clock sync), Frame (timings), Log, Info, acknowledgements, key requests ----
  const waiting = new Map<string, (status: number) => void>();       // request id → acknowledgement
  const onMessage = (m: Incoming) => {
    switch (m.type) {
      case "key_request": keyRequested(); break;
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
      case "log":
        say("goggles: " + m.line);
        if (asksForKeyframe(m.line)) keyRequested();     // a bridge from before KeyRequest
        break;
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
    if (running) void stop("the bridge's USB connection ended");
  })();

  const ping = setInterval(() => void send(encode.ping(nowUs())), 1000);
  void send(encode.ping(nowUs()));

  // the one message that describes the stream (the decoder allocates its buffers from it); video
  // starts after the acknowledgement. The bridge refuses it (3) if a menu-started bridge already
  // decodes something else.
  const codecId = cand.codec === "hevc" ? CODEC.HEVC : CODEC.H264;
  const answer = new Promise<number>((ok) => waiting.set("1", ok));
  const abandon = async (why: string) => {            // before the stats exist
    running = false;
    clearInterval(ping);
    clearTimeout(keyTimer);
    await capture.stop().catch(() => {});
    writer.close();
    await video.close();
    throw new Error(why);
  };
  const aborted = new Promise<number>((ok) => {
    if (o.signal?.aborted) ok(-2);
    else o.signal?.addEventListener("abort", () => ok(-2), { once: true });
  });
  const version = await Promise.race([info, aborted, new Promise<number>((ok) => setTimeout(() => ok(-1), 5000))]);
  if (version === -2) await abandon("panel closed");
  if (version !== EP_VERSION)
    await abandon(version < 0 ? "the bridge did not answer" : `the bridge speaks protocol ${version}, this panel ${EP_VERSION}: update the mods`);
  void send(encode.configure("1", codecId));
  const status = await Promise.race([answer, aborted, new Promise<number>((ok) => setTimeout(() => ok(-1), 5000))]);
  if (status === -2) await abandon("panel closed");
  if (status !== CONFIGURE.READY)
    await abandon(status === CONFIGURE.UNSUPPORTED
      ? "the bridge is already showing something else: close PC Display on the goggles and start it again"
      : status < 0 ? "the bridge did not acknowledge the stream" : `the bridge refused the stream (status ${status})`);
  if (!running || o.signal?.aborted) await abandon("panel closed");
  o.signal?.addEventListener("abort", abortStream, { once: true });
  const setHeadTracking = (on: boolean) => { if (running) void send(encode.control(CONTROL.HEADTRACK, on)); };
  const recenter = () => { if (running) void send(encode.control(CONTROL.RECENTER)); };
  if (o.headTracking) setHeadTracking(true);

  // ---- encoded chunks → goggles (reading starts the encoding; the first chunk is a keyframe) ----
  (async () => {
    try {
      for (;;) {
        const ch = await capture.read();
        if (!running) break;
        if (ch.key) { keys.sent(); recoveryAsked = false; }
        // the codec per access unit must match the acknowledged Configure, or the bridge drops us
        const pending = writer.needsKeyframe && !ch.key ? null
          : writer.video(encode.video(nowUs(), codecId, ch.key, ch.bytes), ch.key);
        if (!pending) { st.usbDropped++; recover(); continue; }
        void pending.catch((e) => { if (running) void stop("USB: " + (e as Error).message); });
        st.sent++; st.bytes += ch.bytes.byteLength;
      }
    } catch (e) { if (running) void stop((e as Error).message); }
  })();

  // ---- stats ----
  let tLast = performance.now(), sentLast = 0, bytesLast = 0, usbDropLast = 0;
  statT = setInterval(() => {
    void capture.stats().then((c) => {
      if (!running) return;
      const t = performance.now(), dt = (t - tLast) / 1000;
      o.onStatus?.({
        fps: (st.sent - sentLast) / dt, captureFps: c.captureFps, trackFps: c.trackFps, source: c.source,
        mbps: (st.bytes - bytesLast) * 8 / dt / 1e6,
        sendToShownP50: pct(st.lat, 0.5), sendToShownP95: pct(st.lat, 0.95),
        encodeP50: c.encodeP50, decodeP50: pct(st.dec, 0.5),
        dropped: st.dropped, encDropped: c.encDropped + st.usbDropped - usbDropLast, encoder: encName,
      });
      tLast = t; sentLast = st.sent; bytesLast = st.bytes; usbDropLast = st.usbDropped;
      st.lat = []; st.dec = [];
    }, () => {});
  }, 3000);

  async function stop(reason = "stopped") {
    if (!running) return;
    running = false;
    o.signal?.removeEventListener("abort", abortStream);
    clearInterval(ping); clearInterval(statT);
    clearTimeout(keyTimer);
    await capture.stop().catch(() => {});
    writer.discardVideo();
    await Promise.race([
      send(encode.control(CONTROL.QUIT)),   // the -1 bridge exits → UI restored
      new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    ]);
    writer.close();
    try { await video.close(); } catch (e) { say("USB close: " + (e as Error).message); }
    o.onStop?.(reason);
  }

  return { get active() { return running; }, stop, setHeadTracking, recenter };
}
