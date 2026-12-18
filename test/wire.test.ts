// The web panel's protobuf codec: known bytes, and a conversation with the real bridge (host
// build, null decoder: every access unit counts as shown).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CAP, CODEC, CONFIGURE, CONTROL, EP_VERSION, RecordReader, decode, encode, type Incoming } from "../web/wire.ts";
import { killAll, tmpDir } from "../../../host/leftovers.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = tmpDir("wire-");
let bridge: ChildProcess | undefined;
after(async () => { await killAll([bridge]); rmSync(TMP, { recursive: true, force: true }); });
const hasCc = process.platform === "linux" && spawnSync("gcc", ["--version"]).status === 0;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

// the expected bytes come from Google's protobuf encoder run on eyepiece-rpc.proto
test("records: 4-byte big-endian length, then the Envelope (field numbers of eyepiece-rpc.proto)", () => {
  assert.equal(hex(encode.configure("7", CODEC.HEVC)), "000000080a01378a04020801");
  assert.equal(hex(encode.ping(300)), "000000069a030308ac02");
  assert.equal(hex(encode.control(CONTROL.HEADTRACK, true)), "00000007a2030408031001");
});

test("video carries the access unit as a length-delimited field", () => {
  assert.equal(hex(encode.video(5, CODEC.H264, true, new Uint8Array([1, 2, 3]))), "0000000c920309080518012203010203");
});

test("incoming messages decode", () => {
  const dec = (h: string) => decode(Buffer.from(h, "hex"));
  const info = dec("da030c080410800f18b80820023024") as Extract<Incoming, { type: "info" }>;
  assert.equal(info.type, "info");
  assert.deepEqual(info.info, { version: 4, width: 1920, height: 1080, decoder: 2, headtrack: 0, flags: 36 });
  assert.equal(info.info.flags & CAP.PANE_BGRA, 4);
  const ack = dec("0a01319204021003") as Extract<Incoming, { type: "configure_ack" }>;
  assert.deepEqual([ack.type, ack.id, ack.status], ["configure_ack", "1", CONFIGURE.UNSUPPORTED]);
  const pose = dec("8a020b0d0000c03f206328013003") as Extract<Incoming, { type: "pose" }>;     // floats are wire type 5
  assert.deepEqual(pose.pose, { yaw: 1.5, pitch: 0, roll: 0, deviceUs: 99, active: true, source: 3 });
  assert.deepEqual(dec("e203020802"), { type: "key_request", reason: 2 });      // field 60: KeyRequest { reason: 2 }
  assert.deepEqual(dec("e20300"), { type: "key_request", reason: 0 });          // proto3: an empty message is one too
  assert.equal(dec("").type, "unknown");
});

test("a record reader cuts a stream anywhere and rejects nonsense lengths", () => {
  const a = encode.ping(1), b = encode.ping(2);
  const all = Uint8Array.from([...a, ...b]);
  const r = new RecordReader();
  const got: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += 3) got.push(...r.push(all.subarray(i, i + 3)));
  assert.equal(got.length, 2);
  assert.throws(() => new RecordReader().push(Uint8Array.from([0, 0, 0, 0])), /bad record length/);
  assert.throws(() => new RecordReader().push(Uint8Array.from([0x7f, 0, 0, 0])), /bad record length/);
});

async function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => ok(typeof a === "object" && a ? a.port : 0));
    });
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The host bridge (-N: null decoder, every access unit is "shown"; -H: no head tracking; -1: one
 *  client) and a connection to it that collects what it sends. */
async function liveBridge() {
  execFileSync(join(REPO, "mods/pcdisplay/bridge/build.sh"), [TMP], { stdio: "ignore" });
  const port = await freePort();
  bridge = spawn(join(TMP, "pcdisplay_bridge_host"), ["-N", "-H", "-1", "-p", String(port), "-l", "-"],
    { env: { ...process.env, TG_RUN_DIR: TMP }, stdio: "ignore" });
  let sock: Socket | null = null;
  for (let i = 0; i < 100 && !sock; i++) {
    sock = await new Promise<Socket | null>((ok) => {
      const c = new Socket();
      c.once("connect", () => ok(c)).once("error", () => { c.destroy(); ok(null); });
      c.connect(port, "127.0.0.1");
    });
    if (!sock) await sleep(50);
  }
  assert.ok(sock, "bridge not listening");
  const seen: Incoming[] = [];
  const records = new RecordReader();
  sock.on("data", (d: Buffer) => { for (const r of records.push(d)) seen.push(decode(r)); });
  const until = async <T extends Incoming["type"]>(type: T, after = 0) => {
    for (let i = 0; i < 200; i++) {
      const m = seen.slice(after).find((x) => x.type === type);
      if (m) return m as Extract<Incoming, { type: T }>;
      await sleep(25);
    }
    throw new Error(`no ${type}`);
  };
  return { sock, seen, until };
}

test("the bridge answers the panel's codec: Info, Configure acknowledged, Video shown", { skip: !hasCc && "needs Linux and gcc", timeout: 60_000 }, async () => {
  const { sock, until } = await liveBridge();
  const info = await until("info");
  assert.equal(info.info.version, EP_VERSION);
  assert.ok(info.info.flags & CAP.PANE_BGRA, "a -1 bridge offers panes");
  assert.equal(info.info.flags & CAP.GUI_ALPHA, 0, "no display lease (null decoder), so no GUI alpha");

  sock.write(encode.configure("1", CODEC.H264));
  const ack = await until("configure_ack");
  assert.deepEqual([ack.id, ack.status], ["1", CONFIGURE.READY]);

  sock.write(encode.video(1234, CODEC.H264, true, new Uint8Array([0, 0, 0, 1, 0x65, 1, 2, 3])));
  const frame = await until("frame");
  assert.equal(frame.frame.ptsUs, 1234);

  sock.write(encode.ping(77));
  const pong = await until("pong");
  assert.equal(pong.pcUs, 77);
  sock.destroy();
  await new Promise((ok) => bridge!.once("exit", ok));        // -1: ends with its client
});

test("video that does not start with a keyframe is dropped, and the bridge asks for one", { skip: !hasCc && "needs Linux and gcc", timeout: 60_000 }, async () => {
  const { sock, seen, until } = await liveBridge();
  await until("info");
  sock.write(encode.configure("1", CODEC.H264));
  assert.equal((await until("configure_ack")).status, CONFIGURE.READY);
  sock.write(encode.video(10, CODEC.H264, false, new Uint8Array([0, 0, 0, 1, 0x41, 1])));
  assert.equal((await until("key_request")).reason, 1, "1: waiting for a keyframe");
  // a second dropped frame within 250 ms asks no more
  const n = seen.length;
  sock.write(encode.video(20, CODEC.H264, false, new Uint8Array([0, 0, 0, 1, 0x41, 2])));
  sock.write(encode.ping(5));
  await until("pong", n);
  assert.equal(seen.slice(n).filter((m) => m.type === "key_request").length, 0, "rate-limited");
  assert.ok(!seen.some((m) => m.type === "frame"), "nothing shown before the keyframe");
  // the keyframe goes in, and what follows is shown
  sock.write(encode.video(30, CODEC.H264, true, new Uint8Array([0, 0, 0, 1, 0x65, 3])));
  assert.equal((await until("frame")).frame.ptsUs, 30);
  const m = seen.length;
  sock.write(encode.video(40, CODEC.H264, false, new Uint8Array([0, 0, 0, 1, 0x41, 4])));
  await until("frame", m);
  assert.equal(seen.slice(m).filter((x) => x.type === "key_request").length, 0, "no request while in step");
  sock.destroy();
  await new Promise((ok) => bridge!.once("exit", ok));
});
