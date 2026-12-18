// When the web panel sends a keyframe out of turn (../web/keyreq.ts), and the stream's defaults
// that depend on it (../web/stream.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEYREQ_MIN_MS, KeyRequests, asksForKeyframe } from "../web/keyreq.ts";
import { GOP_SECONDS, defaultFps } from "../web/stream.ts";

test("a request makes the next frame a keyframe, at most once per KEYREQ_MIN_MS", () => {
  let now = 1000;
  const k = new KeyRequests(() => now);
  assert.equal(k.take(), false, "nothing asked");
  k.request();
  assert.equal(k.pending, true);
  assert.equal(k.due, true);
  assert.equal(k.take(), true, "the next frame");
  assert.equal(k.take(), false, "only that one");
  k.request();
  now += KEYREQ_MIN_MS - 1;
  assert.equal(k.due, false);
  assert.equal(k.take(), false, "too soon after the last");
  assert.equal(k.pending, true, "and still waiting");
  now += 1;
  assert.equal(k.take(), true, "once the limit has passed");
});

test("a keyframe sent anyway answers a request, and the limit counts from it", () => {
  let now = 0;
  const k = new KeyRequests(() => now);
  k.request();
  k.sent();
  assert.equal(k.pending, false);
  k.request();
  now += 100;
  assert.equal(k.take(), false);
  now += KEYREQ_MIN_MS;
  assert.equal(k.take(), true);
});

test("the log lines of bridges from before KeyRequest count as requests; others do not", () => {
  assert.ok(asksForKeyframe("decode queue overflow → waiting for next keyframe"));
  assert.ok(asksForKeyframe("decoder submit failed → waiting for next keyframe"));
  assert.ok(!asksForKeyframe("rx 60.0 fps, 20.00 Mbit/s, dropped 0, pose samples 0"));
  assert.ok(!asksForKeyframe("hwdec: cannot open decoder; closing connection"));
});

test("100 fps where the display can deliver it, else 60; keyframes are a rare safety net", () => {
  assert.equal(defaultFps(null), 60);
  assert.equal(defaultFps(60), 60);
  assert.equal(defaultFps(75), 60);
  assert.equal(defaultFps(99), 100);
  assert.equal(defaultFps(144), 100);
  assert.ok(GOP_SECONDS >= 5, "the bridge asks for keyframes; periodic ones only cost bit rate");
});
