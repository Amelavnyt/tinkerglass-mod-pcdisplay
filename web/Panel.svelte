<script lang="ts">
  // PC Display panel: stream this computer's screen to the goggles (WebCodecs
  // H.264/H.265 → the bridge on the USB video interface, started through the control link),
  // optional head tracking. No ADB involved.
  import { onDestroy } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import Message from "#web/components/Message.svelte";
  import { describe, refusal, type AccelPref, type CodecPref, type Selection } from "./encoder.ts";
  import { PoseView } from "./posegfx.ts";
  import { H, W, measureRefresh, probeEncoders, startStream, type ActualEncoder, type StreamHandle, type StreamStats } from "./stream.ts";

  // eyepiece-pc's default web UI address (EYEPIECE_PORT changes it there)
  const EYEPIECE_URL = "http://127.0.0.1:4174/";
  let handle: StreamHandle | null = $state(null);
  let starting = $state(false);
  let fps = $state(60);
  let mbps = $state(20);
  // an explicit codec or encoder is used or refused; only Auto falls back (and says what it took)
  let codec = $state<CodecPref>("auto");
  let accel = $state<AccelPref>("hardware");
  let head = $state(false);
  let stats = $state<StreamStats | null>(null);
  let running = $state<ActualEncoder | null>(null);
  let note = $state("");
  let canvas: HTMLCanvasElement | undefined = $state();
  let pose: PoseView | null = null;

  $effect(() => { if (canvas && !pose) pose = new PoseView(canvas); });
  // phones (Chrome on Android) can't share their screen with a page
  const capture = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
  const webcodecs = typeof window !== "undefined" && "VideoEncoder" in window;
  const linux = typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

  const want = $derived({ codec, accel, fps, bitrate: mbps * 1e6, width: W, height: H });
  // what the browser confirms for the current choices (undefined: still asking)
  let probe = $state<Selection | undefined>(undefined);
  $effect(() => {
    const w = want;
    probe = undefined;
    if (!webcodecs) return;
    let current = true;
    probeEncoders(w.fps, w.bitrate, w.codec, w.accel).then((s) => { if (current) probe = s; });
    return () => { current = false; };
  });
  const planned = $derived(probe?.candidates[0]);
  const hwRefused = $derived(!!probe?.refused.some(([, a]) => a === "hardware"));

  // this page's display refresh rate (a screen at 60 Hz gives at most 60 new frames a second)
  let refresh = $state<number | null>(null);
  $effect(() => { measureRefresh().then((r) => (refresh = r)); });

  async function start() {
    const usb = app.usb ?? app.dev?.usb;
    if (!usb) return;
    note = ""; starting = true;
    try {
      handle = await startStream({
        usb, control: app.link, fps, bitrate: mbps * 1e6, codec, accel, headTracking: head,
        onEncoder: (e) => (running = e),
        onStatus: (s) => (stats = s),
        onPose: (p) => pose?.set(p.yaw, p.pitch, p.roll),
        onLog: (l) => app.log(`pcdisplay: ${l}`),
        onStop: (r) => { note = `stopped: ${r}`; handle = null; stats = null; running = null; pose?.reset(); },
      });
    } catch (e) {
      note = e instanceof Error ? e.message : String(e);
      handle = null; running = null;
    } finally {
      starting = false;
    }
  }
  const stop = () => handle?.stop("stopped");
  onDestroy(() => { void handle?.stop("page left"); });

  // the capture delivers clearly less than asked for: say where the limit usually is
  const slowCapture = $derived(!!stats && stats.captureFps > 0 && stats.captureFps < fps * 0.9);
</script>

{#if app.usbStock}
<div class="stack tight">
  <div class="note warn small">
    <strong>The goggles are in DJI's USB mode.</strong>
    <span>PC Display (this panel and eyepiece-pc) needs the tinkerglass USB mode, which a power-on start enters by itself. Switch now: this page reconnects by itself after a few seconds, and it stays until the goggles restart.</span>
  </div>
  <div><button class="primary" onclick={app.switchUsb} disabled={!!app.busy}>{app.busy === "Switching USB" ? "Switching…" : "Switch USB for PC apps"}</button></div>
  <p class="small muted">If eyepiece-pc was already waiting, connect it again afterwards.</p>
</div>
{:else}
<div class="stack tight">
  <p class="small muted">A quick way to try it: streams a screen or window of this computer to the goggles. For daily use (lower latency, any GPU, opentrack output) use eyepiece-pc.</p>
  <!-- A plain link, no probe: fetching 127.0.0.1 from this site would raise the browser's
       local-network permission prompt, and eyepiece-pc only answers its own origin anyway. -->
  <div class="row small">
    <a class="btn" href={EYEPIECE_URL} target="_blank" rel="noopener noreferrer">Open eyepiece-pc</a>
    <span class="muted">its web UI, when <code>eyepiece-pc --web</code> runs on this computer (<a href="https://github.com/tinkerglass-org/eyepiece-pc/releases" target="_blank" rel="noopener noreferrer">get it</a>). Only one of the two can stream at a time.</span>
  </div>
  {#if !capture && !handle}
    <div class="note warn small">
      <strong>Streaming needs a computer.</strong>
      <span>This browser can't share a screen with a web page (phones can't). Open this page on a computer, or use eyepiece-pc.</span>
    </div>
  {:else if !webcodecs && !handle}
    <div class="note warn small">
      <strong>This browser has no WebCodecs video encoder.</strong>
      <span>Use Chrome or Edge, or eyepiece-pc.</span>
    </div>
  {:else if !handle}
    <div class="row small">
      <label>fps <select id="pc-fps" bind:value={fps} disabled={starting}><option value={60}>60</option><option value={100}>100</option></select></label>
      <label>Mbit/s <select id="pc-mbps" bind:value={mbps} disabled={starting}><option value={10}>10</option><option value={20}>20</option><option value={40}>40</option></select></label>
      <label>codec <select id="pc-codec" bind:value={codec} disabled={starting}><option value="auto">Auto (H.265, else H.264)</option><option value="h264">H.264</option><option value="hevc">H.265</option></select></label>
      <label>encoder <select id="pc-accel" bind:value={accel} disabled={starting}><option value="auto">Auto (hardware, else software)</option><option value="hardware">Hardware</option><option value="software">Software</option></select></label>
      <label class="check"><input type="checkbox" id="pc-head" bind:checked={head} disabled={starting} /> head tracking</label>
    </div>
    {#if probe === undefined}
      <p class="small muted">Asking the browser which encoders it can use…</p>
    {:else if planned}
      <p class="small"><span class="muted">Will use:</span> <span class="mono">{describe(planned, want)}</span></p>
      {#if planned.accel === "software"}
        <p class="small muted">A software encoder may not keep up at {W}x{H} and {fps} fps (CPU load, latency); the numbers while streaming show what it manages.</p>
      {/if}
    {:else}
      <div class="note warn small">
        <strong>Not confirmed by this browser.</strong>
        <span>{refusal(want, probe.refused)}.</span>
        {#if hwRefused}
          <span>It may still have a hardware encoder it doesn't report for this setting{#if linux}; on Linux Chrome's is off by default (start Chrome with <code>--enable-features=AcceleratedVideoEncoder,VaapiVideoEncoder</code>; needs VA-API drivers; chrome://gpu shows "Video Encode: Hardware accelerated" when it works){:else}; chrome://gpu lists what it found (Video Acceleration Information){/if}.</span>
        {/if}
      </div>
    {/if}
    <div><button class="primary" onclick={start} disabled={!planned || starting}>{starting ? "Starting…" : "Stream to the goggles"}</button></div>
  {:else}
    <div class="row">
      <button onclick={stop}>Stop</button>
      <label class="check small"><input type="checkbox" id="pc-head-live" bind:checked={head} onchange={() => handle?.setHeadTracking(head)} /> head tracking</label>
      {#if head}<button class="link" onclick={() => handle?.recenter()}>Recenter</button>{/if}
    </div>
    {#if running}
      <p class="small"><span class="muted">Encoder:</span> <span class="mono">{running.summary}</span><br />
        <span class="muted">Its output:</span> <span class="mono">{running.codecString}, {running.width}x{running.height}</span></p>
    {/if}
    {#if stats}
      <p class="small mono">capture {stats.captureFps.toFixed(0)} fps{#if stats.source} of {stats.source}{/if}{#if stats.trackFps} (track {stats.trackFps.toFixed(0)}){/if}
        · encoded {stats.fps.toFixed(0)} fps · {stats.mbps.toFixed(1)} Mbit/s{#if stats.encDropped} · {stats.encDropped} skipped (encoder busy){/if}
        · send→shown {stats.sendToShownP50.toFixed(0)}/{stats.sendToShownP95.toFixed(0)} ms · encode {stats.encodeP50.toFixed(1)} ms</p>
      {#if slowCapture}
        <p class="small muted">The capture delivers {stats.captureFps.toFixed(0)} of {fps} fps. The browser sends a frame only when the shared screen changes, at most at its refresh rate{#if refresh} (this page's display: about {refresh} Hz){/if}; a 60 Hz monitor gives 60 fps. For {fps} fps share a screen running at {fps} Hz or more, with moving content.</p>
      {/if}
    {/if}
  {/if}
  <canvas bind:this={canvas} width="160" height="120" class:hidden={!head || !handle} aria-label="Head pose"></canvas>
  {#if note}<div class="small muted"><Message text={note} /></div>{/if}
</div>
{/if}

<style>
  .tight { gap: 8px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  .hidden { display: none; }
</style>
