// SeedLink framing over a byte stream, and the commands sessions send
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as mseed from "../www/lib/mseed.js";
import {
  Wire,
  FrameReader,
  HistoryProgress,
  SeedLinkSession,
  commandsV3,
  commandsV4,
  codesPattern,
  compactPatterns,
  discover,
  expectedEnd,
  streamPattern,
  v3Selector,
  v3Time,
  v4Time,
} from "../www/lib/seedlink.js";

const dir = new URL("./data/", import.meta.url);
const rec2 = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed2", dir))).slice(0, 512);
const rec3 = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed3", dir))).slice(0, 507);
const enc = new TextEncoder();

function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function seFrame(format, seq, station, payload) {
  const id = enc.encode(station);
  const h = new Uint8Array(17);
  const dv = new DataView(h.buffer);
  h.set(enc.encode(`SE${format}D`));
  dv.setUint32(4, payload.length, true);
  dv.setBigUint64(8, BigInt(seq), true);
  h[16] = id.length;
  return cat(h, id, payload);
}

const slFrame = (seq, payload) => cat(enc.encode(`SL${seq.toString(16).toUpperCase().padStart(6, "0")}`), payload);

/// Feed `bytes` in pieces of `size` and collect what comes out
function collect(bytes, size, version, kind = "frame") {
  const r = new FrameReader(mseed.recordLength);
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    r.push(bytes.slice(i, i + size).buffer);
    for (let f; (f = kind === "line" ? r.takeLine() : r.takeFrame(version)) !== null; ) {
      out.push(f.payload ? { ...f, payload: f.payload.slice() } : f);
    }
  }
  assert.equal(r.length, 0, "all bytes used");
  return out;
}

test("v4 frames split and joined across messages", () => {
  const stream = cat(seFrame("2", 41, "XX_TEST", rec2), seFrame("3", 42, "XX_TEST", rec3), enc.encode("ERROR UNSUPPORTED x\r\n"));
  for (const size of [1, 7, 100, 600, stream.length]) {
    const fs = collect(stream, size, 4);
    assert.equal(fs.length, 3, `size ${size}`);
    assert.equal(fs[0].format, "2");
    assert.equal(fs[0].seq, 41n);
    assert.equal(fs[0].station, "XX_TEST");
    assert.deepEqual(fs[0].payload, rec2);
    assert.equal(fs[1].format, "3");
    assert.deepEqual(fs[1].payload, rec3);
    assert.equal(fs[2].line, "ERROR UNSUPPORTED x");
    assert.equal(mseed.decodeRecord(fs[1].payload).samples.length, 247);
  }
});

test("v3 frames, with record lengths from the records", () => {
  const big = new Uint8Array(readFileSync(new URL("testdata-oneseries-mixedlengths-mixedorder.mseed2", dir)));
  const first = big.subarray(0, mseed.recordLength(big)); // 128 bytes
  const second = big.subarray(first.length, first.length + mseed.recordLength(big.subarray(first.length)));
  const stream = cat(slFrame(0x1a, rec2), cat(enc.encode("SLINFO *"), rec2), slFrame(0xfffffe, first), slFrame(3, second));
  for (const size of [1, 13, 512, stream.length]) {
    const fs = collect(stream, size, 3);
    assert.deepEqual(fs.map((f) => [f.seq, f.info, f.payload.length]), [[0x1a, false, 512], [-1, true, 512], [0xfffffe, false, 128], [3, false, 1024]]);
  }
});

test("a corrupt frame or record length is refused, not waited for", () => {
  // a v4 header claiming a 4 GiB payload
  const v4 = seFrame("2", 1, "XX_TEST", rec2);
  new DataView(v4.buffer).setUint32(4, 0xffffffff, true);
  const r4 = new FrameReader(mseed.recordLength);
  r4.push(v4.buffer);
  assert.throws(() => r4.takeFrame(4), /frame length/);
  // a v3 record whose blockette 1000 claims 2^40 bytes
  const rec = rec2.slice();
  const dv = new DataView(rec.buffer);
  const b1000 = dv.getUint16(46, false);
  assert.equal(dv.getUint16(b1000, false), 1000);
  rec[b1000 + 6] = 40;
  const r3 = new FrameReader(mseed.recordLength);
  r3.push(slFrame(1, rec).buffer);
  assert.throws(() => r3.takeFrame(3), /record length/);
});

test("reply lines", () => {
  const lines = collect(enc.encode("SeedLink v4.0 (x) :: SLPROTO:4.0\r\nSEISCOMP org\r\nOK\r\nERROR\n"), 3, 4, "line");
  assert.deepEqual(lines, ["SeedLink v4.0 (x) :: SLPROTO:4.0", "SEISCOMP org", "OK", "ERROR"]);
});

test("v4 commands, with resume", () => {
  const start = Date.UTC(2026, 10, 29, 1, 2, 3, 456);
  const o = { ids: ["XX_B_00_B_H_Z", "XX_A__H_H_Z", "XX_A__H_H_N"], label: "LL", auth: "AUTH JWT t", agent: "sv/1" };
  assert.deepEqual(commandsV4(o, new Map([["XX_B", 9n]]), start), [
    "USERAGENT sv/1",
    "AUTH JWT t",
    "STATION XX_A",
    "SELECT _H_H_N:LL",
    "SELECT _H_H_Z:LL",
    "DATA ALL 2026-11-29T01:02:03",
    "STATION XX_B",
    "SELECT 00_B_H_Z:LL",
    "DATA 10",
  ]);
});

test("v3 commands, with resume, skipping what v3 cannot select", () => {
  const start = Date.UTC(2026, 0, 2, 3, 4, 5);
  const o = { ids: ["XX_B_00_B_H_Z", "XX_A__H_H_Z", "XX_C__H_H_Z:LL", "XX_D_000_H_H_Z"] };
  assert.deepEqual(commandsV3(o, new Map([["XX_B", start + 60000]]), start), [
    "STATION A XX",
    "SELECT --HHZ",
    "TIME 2026,01,02,03,04,05",
    "STATION B XX",
    "SELECT 00BHZ",
    "TIME 2026,01,02,03,05,05",
  ]);
  assert.equal(v3Selector("XX_A_1_B_H_Z"), "-1BHZ");
  assert.equal(v3Selector("XX_A__BB_H_Z"), null);
  assert.equal(v4Time(start + 999), "2026-01-02T03:04:05");
  assert.equal(v3Time(start), "2026,01,02,03,04,05");
});

/// A WebSocket stand-in: records what is sent; the test answers
class FakeSocket {
  static last = null;
  constructor() {
    this.sent = [];
    this.protocol = "SeedLink4.0";
    FakeSocket.last = this;
    setTimeout(() => this.onopen?.(), 0);
  }
  send(text) {
    this.sent.push(text.trim());
  }
  reply(line) {
    this.onmessage?.({ data: enc.encode(`${line}\r\n`).buffer });
  }
  close() {}
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const IDS = ["XX_A_00_B_H_Z", "XX_B_00_B_H_Z", "XX_C_00_B_H_Z"];
const START = Date.UTC(2026, 0, 1);
/// What was sent from SLPROTO up to END
const setup = (ws) => ws.sent.slice(0, ws.sent.indexOf("END") + 1);

/// Start a v4 session for three stations and answer every command OK;
/// returns the most commands that were awaiting replies at once
async function setUp(pipeline, auth = null) {
  globalThis.WebSocket = FakeSocket;
  const states = [];
  const errors = [];
  const session = new SeedLinkSession({
    url: "ws://test/seedlink",
    version: 4,
    pipeline,
    ids: IDS,
    label: "",
    auth,
    agent: null,
    mseed,
    onRecord: () => {},
    onStatus: (s) => states.push(s.connected),
    onError: (e) => errors.push(e),
  });
  session.start(START);
  await tick();
  const ws = FakeSocket.last;
  let answered = 0;
  let most = 0;
  for (let n = 0; n < 100 && !ws.sent.includes("END"); n++) {
    await tick();
    most = Math.max(most, ws.sent.length - answered);
    if (ws.sent.length > answered) {
      const cmd = ws.sent[answered++];
      ws.reply(auth && cmd.startsWith("AUTH") ? "ERROR UNAUTHORIZED" : "OK");
      if (auth) await tick();
      if (errors.length) break;
    }
  }
  session.stop();
  return { ws, most, states, errors };
}

test("session commands wait for each reply without pipelining", async () => {
  const { ws, most, states } = await setUp(false);
  assert.equal(most, 1);
  assert.deepEqual(setup(ws), ["SLPROTO 4.0", ...commandsV4({ ids: IDS }, new Map(), START), "END"]);
  assert.ok(states.includes(true));
});

test("session commands are pipelined for ringserver-nt", async () => {
  const { ws, most, states } = await setUp(true);
  assert.ok(most > 3, `most awaiting ${most}`);
  // every command sent once, in order, then END
  assert.deepEqual(setup(ws), ["SLPROTO 4.0", ...commandsV4({ ids: IDS }, new Map(), START), "END"]);
  assert.ok(states.includes(true));
});

test("a refused AUTH stops a pipelined session", async () => {
  const { ws, errors, states } = await setUp(true, "AUTH JWT x");
  assert.match(errors[0], /Authentication failed/);
  assert.ok(!ws.sent.includes("END"));
  assert.ok(!states.includes(true));
});

test("discovery keeps the HELLO line when INFO ID is refused", async () => {
  globalThis.WebSocket = FakeSocket;
  const found = discover("ws://test/seedlink");
  await tick();
  const ws = FakeSocket.last;
  const answers = {
    HELLO: ["SeedLink v4.0 (test) :: SLPROTO:4.0", "Test server"],
    "SLPROTO 4.0": ["OK"],
    "INFO ID": ["ERROR UNSUPPORTED no INFO ID here"],
  };
  const streams = { station: [{ id: "XX_A", stream: [{ id: "00_B_H_Z", format: "2", end_time: "2026-01-01T00:00:00Z" }] }] };
  for (let answered = 0; answered < 4; ) {
    await tick();
    if (ws.sent.length <= answered) continue;
    const cmd = ws.sent[answered++];
    if (cmd === "INFO STREAMS") {
      const doc = seFrame("J", 0, "", enc.encode(JSON.stringify(streams)));
      ws.onmessage({ data: doc.buffer });
    } else for (const line of answers[cmd]) ws.reply(line);
  }
  const r = await found;
  assert.equal(r.version, 4);
  assert.equal(r.organization, "Test server");
  assert.deepEqual(r.streams, [{ id: "XX_A_00_B_H_Z", format: "2", endTime: "2026-01-01T00:00:00Z" }]);
});

test("time window commands, v4 and v3", () => {
  const start = Date.UTC(2026, 0, 2, 3, 4, 5);
  const end = start + 3600e3;
  const o = { ids: ["XX_A_00_B_H_Z"], endMs: end };
  assert.deepEqual(commandsV4(o, new Map(), start).slice(-1), ["DATA ALL 2026-01-02T03:04:05 2026-01-02T04:04:05"]);
  assert.deepEqual(commandsV4(o, new Map([["XX_A", 7n]]), start).slice(-1), [
    "DATA 8 2026-01-02T03:04:05 2026-01-02T04:04:05",
  ]);
  assert.deepEqual(commandsV3(o, new Map(), start).slice(-1), ["TIME 2026,01,02,03,04,05 2026,01,02,04,04,05"]);
});

/// A v4 session reading a time window to END_MS, set up and streaming;
/// records are fake, each payload byte giving its end time in minutes
const END_MS = START + 10 * 60e3;
async function windowSession() {
  globalThis.WebSocket = FakeSocket;
  const got = { records: [], ends: 0, states: [] };
  const fake = { recordLength: () => null, decodeRecord: (p) => ({ key: IDS[0], endMs: START + p[0] * 60e3 }) };
  const session = new SeedLinkSession({
    url: "ws://test/seedlink",
    version: 4,
    pipeline: true,
    ids: [IDS[0]],
    label: "",
    mseed: fake,
    endMs: END_MS,
    onRecord: (r) => got.records.push(r),
    onStatus: (s) => got.states.push(s.connected),
    onError: () => {},
    onEnd: () => got.ends++,
  });
  session.start(START);
  await tick();
  const ws = FakeSocket.last;
  for (let answered = 0; !ws.sent.includes("END"); ) {
    await tick();
    while (answered < ws.sent.length && ws.sent[answered] !== "END") {
      answered++;
      ws.reply("OK");
    }
  }
  await tick();
  const frame = (minutes) => ws.onmessage({ data: seFrame("2", minutes, "XX_A", new Uint8Array([minutes])).buffer });
  return { session, ws, got, frame };
}

test("a time window ends at a record reaching its end", async () => {
  const { session, got, frame } = await windowSession();
  frame(3);
  frame(9);
  assert.equal(got.ends, 0);
  frame(10);
  assert.equal(got.ends, 1);
  assert.equal(got.records.length, 3);
  assert.equal(session.running, false);
});

/// Answer a connection's commands up to END, and let it stream
async function answer(ws) {
  await tick();
  for (let answered = 0; !ws.sent.includes("END"); ) {
    await tick();
    while (answered < ws.sent.length && ws.sent[answered] !== "END") {
      answered++;
      ws.reply("OK");
    }
  }
  await tick();
}

test("a time window ends at the server's END, or at a close that brought nothing", async () => {
  let w = await windowSession();
  w.frame(2);
  w.ws.reply("END");
  assert.equal(w.got.ends, 1);
  assert.equal(w.session.running, false);
  w = await windowSession();
  w.ws.onclose?.();
  await tick();
  assert.equal(w.got.ends, 1);
  assert.equal(w.session.running, false, "no reconnect");
});

test("a time window whose connection is lost resumes, until one brings nothing new", async () => {
  const { session, ws, got, frame } = await windowSession();
  frame(2);
  frame(4);
  ws.onclose({ code: 1006, reason: "" });
  assert.equal(got.ends, 0);
  clearTimeout(session.timer); // not waiting out the backoff
  session.connect();
  await tick();
  const second = FakeSocket.last;
  assert.notEqual(second, ws);
  second.onclose(); // lost before the data was asked for: not the end
  assert.equal(got.ends, 0);
  clearTimeout(session.timer);
  session.connect();
  await tick();
  const third = FakeSocket.last;
  await answer(third);
  assert.match(third.sent.find((c) => c.startsWith("DATA")), /^DATA 5 2026-01-01T00:00:00 /);
  third.onclose({ code: 1000, reason: "" });
  assert.equal(got.ends, 1);
  assert.equal(session.running, false);
  assert.equal(got.records.length, 2);
});

test("a resumed v3 time window drops the records it read already", () => {
  const got = [];
  const session = new SeedLinkSession({
    version: 3,
    ids: [IDS[0]],
    endMs: END_MS,
    mseed: { decodeRecord: (rec) => rec },
    onRecord: (r) => got.push(r.endMs),
    onError: () => {},
  });
  session.running = true;
  const record = (minutes) => session.onFrame({ seq: 1, payload: { key: IDS[0], endMs: START + minutes * 60e3, length: 1 } });
  record(2);
  record(4);
  session.readTo = new Map(session.ends); // as connect does
  session.progressed = false;
  record(4);
  assert.equal(session.progressed, false, "nothing new");
  record(6);
  assert.equal(session.progressed, true);
  assert.deepEqual(got, [2, 4, 6].map((m) => START + m * 60e3));
});

test("stream patterns select labeled copies only by their label", () => {
  const plain = "IU_ANMO_00_B_H_Z";
  const labeled = "IU_ANMO_00_B_H_Z:LL";
  assert.ok(streamPattern("IU_*").test(plain));
  assert.ok(!streamPattern("IU_*").test(labeled));
  assert.ok(streamPattern("*:LL").test(labeled));
  assert.ok(!streamPattern("*:LL").test(plain));
  assert.ok(streamPattern("*_*_*_*_*_*").test(plain));
  assert.ok(!streamPattern("*_*_*_*_*_*").test(labeled));
  // the built-in default, every stream: * and *:*
  assert.ok(streamPattern("*").test(plain) && !streamPattern("*").test(labeled));
  assert.ok(streamPattern("*:*").test(labeled) && !streamPattern("*:*").test(plain));
  assert.ok(streamPattern("iu_anmo_?0_b_h_z").test(plain), "case-insensitive, ? one character");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_?").test(labeled));
  assert.ok(!streamPattern("IU.ANMO*").test("IUxANMO_00_B_H_Z"), "other characters are literal");
});

test("stream patterns take [sets], never matching the label's colon", () => {
  const id = "IU_ANMO_00_B_H_Z";
  assert.ok(streamPattern("IU_ANMO_00_B_H_[ZNE]").test(id));
  assert.ok(streamPattern("IU_ANMO_00_B_H_[zne]").test(id), "case-insensitive");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_[NE]").test(id));
  assert.ok(streamPattern("IU_ANMO_[0-1]0_B_H_Z").test(id), "a range");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_[!Z]").test(id), "negated with !");
  assert.ok(streamPattern("IU_ANMO_00_B_H_[^N]").test(id), "negated with ^");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_Z[:]LL").test(`${id}:LL`), "a set never matches :");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_Z[!X]LL").test(`${id}:LL`), "nor a negated one");
  assert.ok(streamPattern("IU_ANMO_00_B_H_Z[").test(`${id}[`), "an unclosed [ is literal");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_[Z-N]").test(id), "a range the wrong way round holds nothing");
  assert.ok(streamPattern("IU_ANMO_00_B_H_[Z-NZ]").test(id), "beside others");
  assert.ok(streamPattern("IU_ANMO_00_B_H_[!Z-N]").test(id), "negated, anything");
  assert.ok(!streamPattern("IU_ANMO_00_B_H_Z[!Z-N]LL").test(`${id}:LL`), "but :");
  assert.ok(streamPattern("IU_ANMO_00_B_H_[-Z]").test("IU_ANMO_00_B_H_-"), "a - at an end is literal");
});

test("codesPattern builds a stream pattern from the codes", () => {
  assert.equal(codesPattern({}), "*_*_*_*");
  assert.equal(codesPattern({ net: "iu", sta: " anmo ", loc: "00", chan: "bhz" }), "IU_ANMO_00_B_H_Z");
  assert.equal(codesPattern({ net: "IU", loc: "--", chan: "BHZ" }), "IU_*__B_H_Z");
  assert.equal(codesPattern({ chan: "BH?" }), "*_*_*_B_H_?");
  assert.equal(codesPattern({ chan: "BH[ZNE]" }), "*_*_*_B_H_[ZNE]");
  assert.equal(codesPattern({ chan: "B*" }), "*_*_*_B*", "only three characters are split");
  assert.equal(codesPattern({ chan: "*" }), "*_*_*_*");
  assert.equal(codesPattern({ chan: "*Z" }), "*_*_*_*Z");
  assert.equal(codesPattern({ chan: "BH*" }), "*_*_*_BH*");
  assert.equal(codesPattern({ chan: "BHZE" }), "*_*_*_BHZE");
  assert.equal(codesPattern({ chan: "?" }), "*_*_*_?");
  assert.equal(codesPattern({ chan: ":LL" }), "*_*_*_*:LL");
  assert.equal(codesPattern({ chan: "BHZ:ll" }), "*_*_*_B_H_Z:LL");
  assert.equal(codesPattern({ chan: "B_H_Z" }), "*_*_*_B_H_Z");
  assert.equal(codesPattern({ chan: "BHZ", label: "ll" }), "*_*_*_B_H_Z:LL");
  assert.equal(codesPattern({ label: "*" }), "*_*_*_*:*");
  assert.equal(codesPattern({ chan: "BHZ:XX", label: "LL" }), "*_*_*_B_H_Z:LL", "the label field comes first");
  assert.ok(streamPattern(codesPattern({ label: "*" })).test("IU_ANMO_00_B_H_Z:LL"));
  assert.ok(!streamPattern(codesPattern({ label: "*" })).test("IU_ANMO_00_B_H_Z"));
  assert.ok(streamPattern(codesPattern({ net: "IU", chan: "BH[ZN]" })).test("IU_ANMO_00_B_H_Z"));
  assert.ok(streamPattern(codesPattern({ loc: "--" })).test("XX_STA__H_H_Z"));
  assert.ok(!streamPattern(codesPattern({ loc: "--" })).test("IU_ANMO_00_B_H_Z"));
});

/// The streams of `list` that entries select
function matched(entries, list) {
  const res = entries.map(streamPattern);
  return list.filter((id) => res.some((re) => re.test(id)));
}

test("compactPatterns writes picked streams as patterns exact on the list", () => {
  const chans = (sta, codes) => codes.split(" ").map((c) => `${sta}_${c}`);
  const all = [
    ...chans("IU_ANMO", "00_B_H_1 00_B_H_2 00_B_H_Z 00_L_H_Z 10_B_H_Z"),
    ...chans("IU_COLA", "00_B_H_E 00_B_H_N 00_B_H_Z 00_L_H_Z"),
    ...chans("IU_MAJO", "00_B_H_1 00_B_H_2 00_B_H_Z 00_L_H_Z"),
    ...chans("II_BFO", "00_B_H_Z 00_L_H_Z"),
  ];
  const pick = (re) => all.filter((id) => re.test(id));
  const compact = (ids, selected) => compactPatterns(ids, all, selected);
  assert.deepEqual(compact([]), []);
  assert.deepEqual(compact(["IU_ANMO_00_B_H_Z"]), ["IU_ANMO_00_B_H_Z"], "one stream is its ID");
  assert.deepEqual(compact(pick(/ANMO_00_B/)), ["IU_ANMO_00_B_H_?"]);
  assert.deepEqual(compact(pick(/ANMO_00_B_H_[1Z]/)), ["IU_ANMO_00_B_H_[1Z]"], "a part, as a set");
  assert.deepEqual(compact(pick(/IU_.*_00_B_H_Z/)), ["IU_*_00_B_H_Z"]);
  assert.deepEqual(compact(pick(/(ANMO|COLA)_00_B_H_Z/)), ["IU_ANMO_00_B_H_Z", "IU_COLA_00_B_H_Z"], "not every station");
  assert.deepEqual(compact(pick(/IU_.*_00_B/)), ["IU_*_00_B_H_?"], "channels that differ by station");
  assert.deepEqual(compact(pick(/ANMO/)), ["IU_ANMO_*_*"], "a whole station");
  assert.deepEqual(compact(pick(/IU/)), ["IU_*_*_*"], "a whole network");
  assert.deepEqual(compact(all), ["*_*_*_*"], "every stream");
  const had = new Set(["IU_ANMO_00_B_H_2"]);
  assert.deepEqual(compact(pick(/ANMO_00_B_H_[1Z]/), had), ["IU_ANMO_00_B_H_?"], "may match those selected");
});

test("compactPatterns keeps labels, empty locations and irregular IDs apart", () => {
  const all = ["XX_A__B_H_N", "XX_A__B_H_Z", "XX_A__H_H_Z", "XX_A__B_H_N:LL", "XX_A__B_H_Z:LL", "XX_A__B_H_Z:QQ", "XX_A_LOG", "ODD"];
  assert.deepEqual(compactPatterns(["XX_A__B_H_N", "XX_A__B_H_Z"], all), ["XX_A__B_H_?"]);
  assert.deepEqual(compactPatterns(all.slice(3, 6), all), ["XX_A__B_H_?:LL", "XX_A__B_H_Z:QQ"]);
  assert.deepEqual(compactPatterns(["XX_A_LOG", "ODD"], all), ["ODD", "XX_A_LOG"]);
});

test("compactPatterns selects just what was picked, whatever is picked", () => {
  let seed = 7;
  const rand = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const all = [];
  for (const net of ["IU", "II", "U"])
    for (const sta of ["A", "AB", "ANMO", "COLA"])
      for (const loc of ["", "00", "10"])
        for (const chan of ["B_H_1", "B_H_Z", "H_N_Z", "L_D_", "B_H_Z:LL", "VEL_X_Y"]) if (rand(4)) all.push(`${net}_${sta}_${loc}_${chan}`);
  for (let i = 0; i < 300; i++) {
    const of = 1 + rand(8);
    const by = rand(2) ? codesPattern({ net: ["", "IU"][rand(2)], chan: ["BH?", "", "B*"][rand(3)] }) : "*";
    const ids = matched([by], all).filter(() => rand(8) < of);
    const selected = new Set(all.filter(() => i % 2 && !rand(5)));
    const got = new Set(matched(compactPatterns(ids, all, selected), all));
    assert.ok(ids.every((id) => got.has(id)), "all of them");
    assert.ok([...got].every((id) => ids.includes(id) || selected.has(id)), "and no others");
  }
});

/// A session not connected, for reselect's resume points
function idle(version, ids) {
  return new SeedLinkSession({ url: "ws://test/seedlink", version, ids, label: "", mseed });
}

test("reselect resumes the stations still selected, streams added to them included", () => {
  const later = START + 600000;
  const s = idle(4, ["XX_A_00_B_H_Z", "XX_B_00_B_H_Z", "XX_D_00_B_H_Z"]);
  s.lastSeq = new Map([["XX_A", 5n], ["XX_B", 7n], ["XX_D", 9n]]);
  s.reselect(["XX_A_00_B_H_Z", "XX_B_00_B_H_Z", "XX_B_00_B_H_N", "XX_C_00_B_H_Z"], later);
  assert.deepEqual(commandsV4(s.o, s.lastSeq, s.startMs), [
    "STATION XX_A",
    "SELECT 00_B_H_Z",
    "DATA 6",
    "STATION XX_B",
    "SELECT 00_B_H_N",
    "SELECT 00_B_H_Z",
    "DATA 8",
    "STATION XX_C",
    "SELECT 00_B_H_Z",
    `DATA ALL ${v4Time(later)}`,
  ]);
  assert.ok(!s.lastSeq.has("XX_D"), "a station no longer selected forgets where it was");
  // the same streams, in another order: nothing changes
  s.reselect(["XX_C_00_B_H_Z", "XX_B_00_B_H_N", "XX_B_00_B_H_Z", "XX_A_00_B_H_Z"], START);
  assert.equal(s.startMs, later);
});

test("reselect over v3 resumes by time", () => {
  const later = START + 600000;
  const s = idle(3, ["XX_A_00_B_H_Z", "XX_B_00_B_H_Z"]);
  s.ends = new Map([["XX_A_00_B_H_Z", START + 1000], ["XX_B_00_B_H_Z", START + 2000]]);
  s.reselect(["XX_A_00_B_H_Z", "XX_A_00_B_H_N", "XX_C_00_B_H_Z"], later);
  const r = s.resumePoints();
  assert.deepEqual(commandsV3(s.o, r.time, r.startMs), [
    "STATION A XX",
    "SELECT 00BHN",
    "SELECT 00BHZ",
    `TIME ${v3Time(START + 1000)}`,
    "STATION C XX",
    "SELECT 00BHZ",
    `TIME ${v3Time(later)}`,
  ]);
  assert.deepEqual([...s.ends.keys()], ["XX_A_00_B_H_Z"]);
});

test("reselect reconnects a running session at once with the new streams", async () => {
  globalThis.WebSocket = FakeSocket;
  const session = new SeedLinkSession({
    url: "ws://test/seedlink",
    version: 4,
    pipeline: true,
    ids: IDS,
    label: "",
    auth: null,
    agent: null,
    mseed,
    onRecord: () => {},
    onStatus: () => {},
    onError: () => {},
  });
  /// Answer every command OK until END
  const answer = async (ws) => {
    let answered = 0;
    for (let n = 0; n < 100 && !ws.sent.includes("END"); n++) {
      await tick();
      while (answered < ws.sent.length) {
        ws.sent[answered++];
        ws.reply("OK");
      }
    }
  };
  session.start(START);
  await tick();
  const first = FakeSocket.last;
  await answer(first);
  session.lastSeq.set("XX_A", 3n);
  const later = START + 600000;
  session.reselect(["XX_A_00_B_H_Z", "XX_E_00_B_H_Z"], later);
  await tick();
  const second = FakeSocket.last;
  assert.notEqual(second, first);
  await answer(second);
  assert.deepEqual(setup(second), [
    "SLPROTO 4.0",
    "STATION XX_A",
    "SELECT 00_B_H_Z",
    "DATA 4",
    "STATION XX_E",
    "SELECT 00_B_H_Z",
    `DATA ALL ${v4Time(later)}`,
    "END",
  ]);
  session.stop();
});

test("a live session reaches back no further than its window on a reconnect", () => {
  const now = Date.UTC(2026, 5, 1, 12);
  const window = 300000;
  const s = idle(4, ["XX_A_00_B_H_Z", "XX_B_00_B_H_Z", "XX_C_00_B_H_Z"]);
  s.startMs = now - 86400000 - window; // started a day ago
  s.lookbackMs = window;
  s.lastSeq = new Map([["XX_A", 5n], ["XX_B", 7n]]);
  // A was read until a moment ago; B was cut off an hour ago; C never sent
  s.ends = new Map([["XX_A_00_B_H_Z", now - 5000], ["XX_B_00_B_H_Z", now - 3600000]]);
  const r = s.resumePoints(now);
  assert.equal(r.startMs, now - window, "not the day-old start");
  assert.deepEqual(commandsV4(s.o, r.seq, r.startMs), [
    "STATION XX_A",
    "SELECT 00_B_H_Z",
    "DATA 6",
    "STATION XX_B",
    "SELECT 00_B_H_Z",
    `DATA ALL ${v4Time(now - window)}`,
    "STATION XX_C",
    "SELECT 00_B_H_Z",
    `DATA ALL ${v4Time(now - window)}`,
  ]);
});

test("a session started from now with a look-back resumes after a reconnect", () => {
  globalThis.WebSocket = FakeSocket;
  const s = idle(4, ["XX_A_00_B_H_Z"]);
  s.o.onStatus = () => {};
  const now = Date.now();
  s.start(now, 300000); // a label added to a view
  s.lastSeq = new Map([["XX_A", 5n]]);
  s.ends = new Map([["XX_A_00_B_H_Z", now + 20000]]);
  assert.equal(s.resumePoints(now + 60000).seq.get("XX_A"), 5n, "resumes by sequence");
  const r = s.resumePoints(now + 3600000);
  assert.ok(!r.seq.has("XX_A"), "cut off for longer than the look-back");
  assert.equal(r.startMs, now + 3600000 - 300000);
  s.stop();
});

test("v3 resumes a station at its stream read least far, within the window and not after now", () => {
  const now = Date.UTC(2026, 5, 1, 12);
  const window = 300000;
  const s = idle(3, ["XX_A_00_B_H_Z", "XX_A_00_B_H_N", "XX_B_00_B_H_Z", "XX_C_00_B_H_Z"]);
  s.startMs = now - window;
  s.lookbackMs = window;
  s.ends = new Map([
    ["XX_A_00_B_H_Z", now - 5000],
    ["XX_A_00_B_H_N", now - 20000], // lags its station's other stream
    ["XX_B_00_B_H_Z", now - 3600000], // cut off an hour ago
    ["XX_C_00_B_H_Z", now + 30000], // a clock ahead
  ]);
  const r = s.resumePoints(now);
  assert.equal(r.time.get("XX_A"), now - 20000);
  assert.equal(r.time.get("XX_B"), now - window);
  assert.equal(r.time.get("XX_C"), now);
});

test("a time window keeps its resume points however old", () => {
  const now = Date.UTC(2026, 5, 1, 12);
  const s = new SeedLinkSession({
    url: "ws://test/seedlink",
    version: 4,
    ids: ["XX_A_00_B_H_Z"],
    label: "",
    mseed,
    endMs: now - 86400000,
  });
  s.startMs = now - 2 * 86400000;
  s.lookbackMs = 1000;
  s.lastSeq = new Map([["XX_A", 5n]]);
  s.ends = new Map([["XX_A_00_B_H_Z", now - 1.5 * 86400000]]);
  const r = s.resumePoints(now);
  assert.equal(r.seq.get("XX_A"), 5n);
  assert.equal(r.startMs, now - 2 * 86400000);
});

test("reconnect opens a new connection at once, resuming", async () => {
  globalThis.WebSocket = FakeSocket;
  const session = new SeedLinkSession({
    url: "ws://test/seedlink",
    version: 4,
    pipeline: true,
    ids: ["XX_A_00_B_H_Z"],
    label: "",
    mseed,
    onRecord: () => {},
    onStatus: () => {},
    onError: () => {},
  });
  session.start(Date.now() - 300000);
  await tick();
  const first = FakeSocket.last;
  session.lastSeq.set("XX_A", 3n);
  session.reconnect();
  await tick();
  const second = FakeSocket.last;
  assert.notEqual(second, first);
  for (let n = 0; n < 20 && !second.sent.includes("DATA 4"); n++) {
    await tick();
    second.reply("OK");
  }
  assert.ok(second.sent.includes("DATA 4"), second.sent.join(" | "));
  session.stop();
});

/// Answer a socket's commands with `answer(command)` until END is sent
async function answerAll(ws, answer = () => "OK") {
  for (let answered = 0, n = 0; n < 50 && !ws.sent.includes("END"); n++) {
    await tick();
    while (answered < ws.sent.length && ws.sent[answered] !== "END") ws.reply(answer(ws.sent[answered++]));
  }
  await tick();
}

test("a session logs its connections, commands and replies, not data or credentials", async () => {
  globalThis.WebSocket = FakeSocket;
  for (const [auth, masked] of [["AUTH USERPASS me se cret", "AUTH USERPASS ***"], ["AUTH JWT secret", "AUTH JWT ***"]]) {
    const log = [];
    const session = new SeedLinkSession({
      url: "ws://test/seedlink",
      version: 4,
      ids: ["XX_A_00_B_H_Z"],
      auth,
      mseed,
      onRecord: () => {},
      onStatus: () => {},
      onError: () => {},
      log: (text) => log.push(text),
    });
    session.start(START, Infinity);
    await tick();
    const ws = FakeSocket.last;
    await answerAll(ws);
    ws.onmessage({ data: seFrame("2", 1, "XX_A", rec2).buffer });
    ws.reply("ERROR something");
    ws.onclose({ code: 1006, reason: "" });
    session.stop();
    assert.deepEqual(log.map((l) => l.replace(/in \d+\.\d s$/, "in T s")), [
      "Connecting to ws://test/seedlink (SeedLink4.0)",
      "Connected (subprotocol SeedLink4.0)",
      ...["SLPROTO 4.0", masked, "STATION XX_A", "SELECT 00_B_H_Z", "DATA ALL 2026-01-01T00:00:00"].flatMap((c) => [`> ${c}`, "< OK"]),
      "> END",
      "< ERROR something",
      "Closed by server or network (code 1006)",
      "Received 1 packet (512 bytes) in T s",
      "Connection closed by server: reconnecting in 1 s",
    ]);
  }
});

test("discovery logs its exchange, masking credentials a reply repeats", async () => {
  globalThis.WebSocket = FakeSocket;
  const log = [];
  const found = discover("ws://test/seedlink", { auth: "AUTH JWT secret", log: (text) => log.push(text) });
  const failed = assert.rejects(found, /Authentication failed/);
  await tick();
  const ws = FakeSocket.last;
  await tick();
  ws.reply("SeedLink v4.0 (test) :: SLPROTO:4.0");
  ws.reply("Test server");
  await tick();
  ws.reply("OK");
  await tick();
  ws.reply("ERROR ARGUMENTS AUTH JWT secret");
  await failed;
  assert.deepEqual(log, [
    "Connecting to ws://test/seedlink (SeedLink4.0, SeedLink3.1)",
    "Connected (subprotocol SeedLink4.0)",
    "> HELLO",
    "< SeedLink v4.0 (test) :: SLPROTO:4.0",
    "< Test server",
    "> SLPROTO 4.0",
    "< OK",
    "> AUTH JWT ***",
    "< ERROR ARGUMENTS AUTH JWT ***",
    "Failed: Authentication failed: ERROR ARGUMENTS AUTH JWT ***",
    "> BYE",
    "Closed by the viewer",
  ]);
});

test("a session logs the packets received every 10 s, none included, until it stops", async () => {
  globalThis.WebSocket = FakeSocket;
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const log = [];
    const session = new SeedLinkSession({
      url: "ws://test/seedlink",
      version: 4,
      ids: ["XX_A_00_B_H_Z"],
      mseed,
      onRecord: () => {},
      onStatus: () => {},
      onError: () => {},
      log: (text) => log.push(text),
    });
    session.start(START, Infinity);
    await tick();
    const ws = FakeSocket.last;
    await answerAll(ws);
    const from = log.length;
    ws.onmessage({ data: cat(seFrame("2", 1, "XX_A", rec2), seFrame("2", 2, "XX_A", rec2)).buffer });
    mock.timers.tick(10000);
    mock.timers.tick(10000);
    session.stop();
    mock.timers.tick(10000);
    assert.deepEqual(log.slice(from), [
      "Received 2 packets (1024 bytes) in 10 s",
      "Received 0 packets (0 bytes) in 10 s",
      "> BYE",
      "Closed by the viewer",
    ]);
  } finally {
    mock.timers.reset();
  }
});

test("a time window of several streams ends once each has reached its end, a clock ahead not counting", () => {
  const now = Date.now();
  const got = { records: 0, ends: 0 };
  const session = new SeedLinkSession({
    version: 4,
    ids: IDS.slice(0, 2),
    endMs: now - 1000,
    mseed: { decodeRecord: (rec) => rec },
    onRecord: () => got.records++,
    onEnd: () => got.ends++,
    onError: () => {},
  });
  session.running = true;
  const record = (key, endMs) => session.onFrame({ format: "3", seq: 1n, station: "XX_A", payload: { key, endMs, length: 1 } });
  record(IDS[1], now + 3600e3);
  record(IDS[0], now);
  record(IDS[0], now + 1000);
  assert.equal(got.ends, 0, "the other stream is still to come");
  record(IDS[1], now - 5000);
  assert.equal(got.ends, 0);
  record(IDS[1], now);
  assert.deepEqual(got, { records: 5, ends: 1 });
});

test("a session says which errors are refused commands, and that refused credentials end it", async () => {
  globalThis.WebSocket = FakeSocket;
  for (const refuse of ["STATION XX_B", "AUTH"]) {
    const errors = [];
    const states = [];
    const session = new SeedLinkSession({
      url: "ws://test/seedlink",
      version: 4,
      ids: IDS,
      auth: "AUTH JWT x",
      mseed,
      onRecord: () => {},
      onStatus: (s) => states.push(s),
      onError: (text, how) => errors.push([text, how]),
    });
    session.start(START);
    await tick();
    await answerAll(FakeSocket.last, (c) => (c.startsWith(refuse) ? "ERROR UNAUTHORIZED" : "OK"));
    if (refuse === "AUTH") {
      assert.deepEqual(states.at(-1), { connected: false, detail: "Authentication failed: ERROR UNAUTHORIZED", failed: true });
      assert.equal(session.running, false);
    } else {
      assert.deepEqual(errors, [["STATION XX_B: ERROR UNAUTHORIZED", { refused: true }]]);
      assert.deepEqual(states.at(-1), { connected: true });
    }
    session.stop();
  }
});

test("a stream's expected end moves on with the age of the list, unless it was idle", () => {
  const listed = START;
  const end = listed - 5000;
  assert.equal(expectedEnd({ end }, listed, listed), end);
  assert.equal(expectedEnd({ end }, listed, listed + 600e3), end + 600e3);
  assert.equal(expectedEnd({ end: listed + 60e3 }, listed, listed + 1000), listed + 1000, "never after now");
  assert.equal(expectedEnd({ end, idle: true }, listed, listed + 600e3), end);
  assert.equal(expectedEnd({ end: null }, listed), null);
  assert.equal(expectedEnd(undefined, listed), null);
});

test("history in a time window is in by its own records or its end, not by live records", () => {
  const p = new HistoryProgress();
  const to = START + 60e3;
  p.add("a", START, to, 7);
  p.add("b", START, to, 7);
  p.add("live", START, to);
  assert.equal(p.update("a", to + 2000), false, "a live record");
  assert.equal(p.update("a", to + 2000, 6), false, "an earlier window's");
  assert.equal(p.fraction(), 0);
  assert.equal(p.update("a", to - 500, 7), false, "not quite there: the rest would be missing");
  assert.equal(p.update("a", to, 7), true);
  assert.equal(p.update("live", to - 500), true);
  assert.equal(p.complete, false);
  assert.equal(p.finish("b", 6), false);
  assert.equal(p.finish("b", 7), true);
  assert.equal(p.complete, true);
  assert.equal(p.fraction(), 1);
  p.drop("b");
  assert.ok(p.complete);
  p.add("a", START, to, 8); // selected again
  assert.equal(p.complete, false);
});

test("a reply is waited for while it is arriving, and given up on when nothing comes", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const wire = new Wire({ send() {}, close() {} }, 4, null);
    const result = (p) => p.then((f) => f.payload.length, (e) => e.message);
    const bytes = seFrame("J", 1, "", new Uint8Array(300));
    const slow = result(wire.frame(20000));
    for (let i = 0; i < bytes.length; i += 100) {
      mock.timers.tick(15000);
      wire.ws.onmessage({ data: bytes.slice(i, i + 100).buffer });
    }
    assert.equal(await slow, 300);
    const none = result(wire.frame());
    mock.timers.tick(15000);
    assert.equal(await none, "No reply from server");
    assert.equal(wire.waiters.length, 0);
  } finally {
    mock.timers.reset();
  }
});
