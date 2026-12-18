<script lang="ts">
  // PC Display panel: stream this computer's screen to the goggles (WebCodecs
  // H.264/H.265 → the bridge on the USB video interface, started through the control link),
  // optional head tracking. No ADB involved.
  import { onDestroy } from "svelte";
  import type { PanelClient } from "#tg/panel";
  import { describe, refusal, type AccelPref, type CodecPref, type Selection } from "./encoder.ts";
  import { PoseView } from "./posegfx.ts";
  import { H, W, defaultFps, isNative, measureRefresh, probeEncoders, startStream, type ActualEncoder, type StreamHandle, type StreamStats, type Surface } from "./stream.ts";
  let { client }: { client: PanelClient } = $props();

  let handle: StreamHandle | null = $state(null);
  let starting = $state(false);
  let surface = $state<Surface>("window");
  let fps = $state(60);
  let fpsChosen = false;    // picked by the user: the measured display no longer decides it
  let mbps = $state(20);
  // an explicit codec or encoder is used or refused; only Auto falls back (and says what it took)
  let codec = $state<CodecPref>("auto");
  let accel = $state<AccelPref>("auto");
  let head = $state(false);
  let stats = $state<StreamStats | null>(null);
  let running = $state<ActualEncoder | null>(null);
  let note = $state("");
  let canvas: HTMLCanvasElement | undefined = $state();
  let pose: PoseView | null = null;
  const lifetime = new AbortController();

  $effect(() => { if (canvas && !pose) pose = new PoseView(canvas); });
  // phones (Chrome on Android) can't share their screen with a page
  const capture = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
  const webcodecs = typeof window !== "undefined" && "VideoEncoder" in window;
  const linux = typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

  const surfaces: [Surface, string][] = [["monitor", "Whole screen"], ["window", "An app window"], ["browser", "A browser tab"]];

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
  $effect(() => { measureRefresh().then((r) => { refresh = r; if (!fpsChosen) fps = defaultFps(r); }); });

  // straight from the click, no await before it: the app page's share picker needs the click
  async function start() {
    if (!probe) return;
    note = ""; starting = true;
    try {
      handle = await startStream({
        client, selection: probe, surface, signal: lifetime.signal, fps, bitrate: mbps * 1e6, codec, accel, headTracking: head,
        onEncoder: (e) => (running = e),
        onStatus: (s) => (stats = s),
        onPose: (p) => pose?.set(p.yaw, p.pitch, p.roll),
        onLog: (l) => console.info(`pcdisplay: ${l}`),
        onStop: (r) => { note = r === "stopped" ? "" : `Stopped: ${r}.`; handle = null; stats = null; running = null; pose?.reset(); },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      note = /cancelled/.test(msg) ? "" : `Couldn't start: ${msg}.`;
      handle = null; running = null;
    } finally {
      starting = false;
    }
  }
  const stop = () => handle?.stop("stopped");
  onDestroy(() => { lifetime.abort(); void handle?.stop("page left"); });

  // the capture delivers clearly less than asked for: say where the limit usually is
  const slowCapture = $derived(!!stats && stats.captureFps > 0 && stats.captureFps < fps * 0.9);
  const sourceSize = $derived(stats?.source ? stats.source.replace("x", "×") : "");
</script>

<div class="stack tight">
  {#if !capture && !handle}
    <div class="note warn small">
      <strong>Streaming needs a computer.</strong>
      <span>This browser can't share a screen (phones can't). Open this page in Chrome or Edge on a computer.</span>
    </div>
  {:else if !webcodecs && !handle}
    <div class="note warn small">
      <strong>This browser can't encode video.</strong>
      <span>Open this page in Chrome or Edge.</span>
    </div>
  {:else if !handle}
    <div class="choice" role="radiogroup" aria-label="What to share">
      {#each surfaces as [value, label] (value)}
        <button role="radio" aria-checked={surface === value} class:picked={surface === value} disabled={starting}
          onclick={() => (surface = value)}>{label}</button>
      {/each}
    </div>
    <div class="row">
      <button class="primary" onclick={start} disabled={!planned || starting}>{starting ? "Pick what to share…" : "Stream to the goggles"}</button>
      <label class="check small"><input type="checkbox" id="pc-head" bind:checked={head} disabled={starting} /> Head tracking</label>
    </div>
    <p class="small muted">The goggles' screen is {W}×{H}. Share a {W}×{H} screen and it shows pixel for pixel; anything else is scaled to fit, with black bars.</p>
    {#if probe && !planned}
      <div class="note warn small">
        <strong>This browser didn't offer a video encoder for these settings.</strong>
        <span>{refusal(want, probe.refused)}.</span>
        {#if hwRefused}
          <span>It may still have a hardware encoder it doesn't report{#if linux}; on Linux Chrome's is off by default (start Chrome with <code>--enable-features=AcceleratedVideoEncoder,VaapiVideoEncoder</code>; needs VA-API drivers){:else}; chrome://gpu lists what it found{/if}.</span>
        {/if}
      </div>
    {/if}
    <details>
      <summary class="small">Advanced</summary>
      <div class="stack tight advanced">
        <div class="row small">
          <label>fps <select id="pc-fps" bind:value={fps} onchange={() => (fpsChosen = true)} disabled={starting}><option value={60}>60</option><option value={100}>100</option></select></label>
          <label>Mbit/s <select id="pc-mbps" bind:value={mbps} disabled={starting}><option value={10}>10</option><option value={20}>20</option><option value={40}>40</option></select></label>
          <label>codec <select id="pc-codec" bind:value={codec} disabled={starting}><option value="auto">Auto (H.265, else H.264)</option><option value="h264">H.264</option><option value="hevc">H.265</option></select></label>
          <label>encoder <select id="pc-accel" bind:value={accel} disabled={starting}><option value="auto">Auto (hardware, else software)</option><option value="hardware">Hardware</option><option value="software">Software</option></select></label>
        </div>
        {#if probe === undefined}
          <p class="small muted">Asking the browser which encoders it can use…</p>
        {:else if planned}
          <p class="small"><span class="muted">Will use:</span> <span class="mono">{describe(planned, want)}</span></p>
          {#if planned.accel === "software"}
            <p class="small muted">A software encoder may not keep up at {W}x{H} and {fps} fps.</p>
          {/if}
        {/if}
        {#if fps === 60}
          <p class="small muted">The goggles refresh about 100 times a second, so 60 fps is shown slightly unevenly. 100 fps moves evenly when the shared screen runs at 100 Hz or more.</p>
        {/if}
        <p class="small muted">For the lowest latency and opentrack output, use eyepiece-pc (<code>http://127.0.0.1:4174/</code> when it runs). Only one of the two can stream at a time.</p>
      </div>
    </details>
  {:else}
    <div class="row">
      <span class="pill ok">Streaming</span>
      {#if stats?.source}
        {#if isNative(stats.source)}
          <span class="pill ok">Native {sourceSize}, pixel for pixel</span>
        {:else}
          <span class="pill warn">Scaled from {sourceSize} to fit {W}×{H}</span>
        {/if}
      {/if}
    </div>
    {#if stats?.source && !isNative(stats.source)}
      <p class="small muted">For a pixel-perfect picture, share a screen set to {W}×{H} (for example a second or virtual display at that resolution).</p>
    {/if}
    <div class="row">
      <button onclick={stop}>Stop</button>
      <label class="check small"><input type="checkbox" id="pc-head-live" bind:checked={head} onchange={() => handle?.setHeadTracking(head)} /> Head tracking</label>
      {#if head}<button class="link" onclick={() => handle?.recenter()}>Recenter</button>{/if}
    </div>
    {#if slowCapture && stats}
      <p class="small muted">The screen delivers {stats.captureFps.toFixed(0)} of {fps} fps. The browser sends a frame only when the shared screen changes, at most at its refresh rate{#if refresh} (this display: about {refresh} Hz){/if}.</p>
    {/if}
    <details>
      <summary class="small">Details</summary>
      {#if running}
        <p class="small"><span class="muted">Encoder:</span> <span class="mono">{running.summary}</span><br />
          <span class="muted">Its output:</span> <span class="mono">{running.codecString}, {running.width}x{running.height}</span></p>
      {/if}
      {#if stats}
        <p class="small mono">capture {stats.captureFps.toFixed(0)} fps{#if stats.source} of {stats.source}{/if}{#if stats.trackFps} (track {stats.trackFps.toFixed(0)}){/if}
          · encoded {stats.fps.toFixed(0)} fps · {stats.mbps.toFixed(1)} Mbit/s{#if stats.encDropped} · {stats.encDropped} skipped (busy){/if}
          · send→shown {stats.sendToShownP50.toFixed(0)}/{stats.sendToShownP95.toFixed(0)} ms · encode {stats.encodeP50.toFixed(1)} ms</p>
      {/if}
    </details>
  {/if}
  <canvas bind:this={canvas} width="160" height="120" class:hidden={!head || !handle} aria-label="Head pose"></canvas>
  {#if note}<div class="small" role="alert">{note}</div>{/if}
</div>

<style>
  .tight { gap: 8px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  .hidden { display: none; }
  .advanced { padding-top: 8px; }
  .choice { display: inline-flex; flex-wrap: wrap; gap: 0; border: 1px solid var(--line, currentColor); border-radius: 8px; overflow: hidden; width: fit-content; }
  .choice button { border: 0; border-radius: 0; background: none; padding: 8px 14px; }
  .choice button + button { border-left: 1px solid var(--line, currentColor); }
  .choice button.picked { background: var(--accent-soft, #0a72661f); color: var(--accent, inherit); font-weight: 620; }
</style>
