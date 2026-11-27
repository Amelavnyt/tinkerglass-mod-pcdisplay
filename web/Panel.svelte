<script lang="ts">
  // PC Display panel: stream this computer's screen to the goggles (WebCodecs
  // H.264/H.265 → the bridge on the USB video interface, started through the control link),
  // optional head tracking. No ADB involved.
  import { onDestroy } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import Message from "#web/components/Message.svelte";
  import { PoseView } from "./posegfx.ts";
  import { hardwareEncoder, startStream, type StreamHandle, type StreamStats } from "./stream.ts";

  // eyepiece-pc's default web UI address (EYEPIECE_PORT changes it there)
  const EYEPIECE_URL = "http://127.0.0.1:4174/";
  let handle: StreamHandle | null = $state(null);
  let fps = $state(60);
  let mbps = $state(20);
  let codec = $state<"h264" | "hevc">("h264");
  let head = $state(false);
  let stats = $state<StreamStats | null>(null);
  let note = $state("");
  let canvas: HTMLCanvasElement | undefined = $state();
  let pose: PoseView | null = null;

  $effect(() => { if (canvas && !pose) pose = new PoseView(canvas); });
  // undefined: checking; null: no hardware encoder (the browser path is blocked then)
  let hw = $state<string | null | undefined>(undefined);
  // phones (Chrome on Android) can't share their screen with a page
  const capture = typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
  $effect(() => { hardwareEncoder().then((h) => (hw = h)); });
  const linux = typeof navigator !== "undefined" && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);

  async function start() {
    if (!app.dev) return;
    note = "";
    try {
      handle = await startStream({
        usb: app.dev.usb, fps, bitrate: mbps * 1e6, codec, headTracking: head,
        onStatus: (s) => (stats = s),
        onPose: (p) => pose?.set(p.yaw, p.pitch, p.roll),
        onLog: (l) => app.log(`pcdisplay: ${l}`),
        onStop: (r) => { note = `stopped: ${r}`; handle = null; stats = null; pose?.reset(); },
      });
    } catch (e) {
      note = e instanceof Error ? e.message : String(e);
      handle = null;
    }
  }
  const stop = () => handle?.stop("stopped");
  onDestroy(() => { void handle?.stop("page left"); });
</script>

<div class="stack tight">
  <p class="small muted">A quick way to try it: streams a screen or window of this computer to the goggles. For daily use (lower latency, any GPU, opentrack output) use eyepiece-pc.</p>
  <!-- A plain link, no probe: fetching 127.0.0.1 from this site would raise the browser's
       local-network permission prompt, and eyepiece-pc only answers its own origin anyway. -->
  <div class="row small">
    <a class="btn" href={EYEPIECE_URL} target="_blank" rel="noopener noreferrer">Open eyepiece-pc</a>
    <span class="muted">its web UI, when <code>eyepiece-pc --web</code> runs on this computer (<a href="https://github.com/zuim/eyepiece-pc/releases" target="_blank" rel="noopener noreferrer">get it</a>). Only one of the two can stream at a time.</span>
  </div>
  {#if !capture && !handle}
    <div class="note warn small">
      <strong>Streaming needs a computer.</strong>
      <span>This browser can't share a screen with a web page (phones can't). Open this page on a computer, or use eyepiece-pc.</span>
    </div>
  {:else if hw === null && !handle}
    <div class="note warn small">
      <strong>This browser has no hardware video encoder.</strong>
      <span>Software encoding can't keep up at 1080p. Use eyepiece-pc{#if linux}, or turn on Chrome's hardware encoder: on Linux it is off by default (start Chrome with <code>--enable-features=AcceleratedVideoEncoder,VaapiVideoEncoder</code>; needs VA-API drivers; chrome://gpu shows "Video Encode: Hardware accelerated" when it works){:else}, or Chrome/Edge with GPU acceleration on (chrome://gpu){/if}.</span>
    </div>
  {:else if !handle}
    <div class="row small">
      <label>fps <select id="pc-fps" bind:value={fps}><option value={60}>60</option><option value={100}>100</option></select></label>
      <label>Mbit/s <select id="pc-mbps" bind:value={mbps}><option value={10}>10</option><option value={20}>20</option><option value={40}>40</option></select></label>
      <label>codec <select id="pc-codec" bind:value={codec}><option value="h264">H.264</option><option value="hevc">H.265 if possible</option></select></label>
      <label class="check"><input type="checkbox" id="pc-head" bind:checked={head} /> head tracking</label>
    </div>
    <div><button class="primary" onclick={start} disabled={hw === undefined}>Stream to the goggles</button>
      {#if hw}<span class="small muted">{hw} hardware encoder</span>{/if}</div>
  {:else}
    <div class="row">
      <button onclick={stop}>Stop</button>
      <label class="check small"><input type="checkbox" id="pc-head-live" bind:checked={head} onchange={() => handle?.setHeadTracking(head)} /> head tracking</label>
      {#if head}<button class="link" onclick={() => handle?.recenter()}>Recenter</button>{/if}
    </div>
    {#if stats}
      <p class="small mono">{stats.fps.toFixed(0)} fps · {stats.mbps.toFixed(1)} Mbit/s · send→shown {stats.sendToShownP50.toFixed(0)}/{stats.sendToShownP95.toFixed(0)} ms · {stats.encoder}</p>
    {/if}
  {/if}
  <canvas bind:this={canvas} width="160" height="120" class:hidden={!head || !handle} aria-label="Head pose"></canvas>
  {#if note}<div class="small muted"><Message text={note} /></div>{/if}
</div>

<style>
  .tight { gap: 8px; }
  label { display: inline-flex; gap: 6px; align-items: center; }
  .hidden { display: none; }
</style>
