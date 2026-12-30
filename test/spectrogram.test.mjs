// Tests for the real time stream viewer's spectrogram columns (lib/spectrogram.js).

import { test } from "node:test";
import assert from "node:assert/strict";

// a stand-in canvas: the columns' colours are not checked here
globalThis.OffscreenCanvas ??= class {
  constructor(width, height) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return {
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
      clearRect() {},
      drawImage() {},
    };
  }
};

const { SpectrogramTape, TapeFiller, realFft } = await import("../www/lib/spectrogram.js");
const { SnippetData } = await import("../www/lib/helicorder.js");
const { TraceData } = await import("../www/lib/trace.js");

/// Feed `seconds` of noise at `rate` in records of `perRecord` samples
function feed(tape, rate, seconds, perRecord = 400) {
  for (let i = 0; i * perRecord < rate * seconds; i++) {
    const samples = Float64Array.from({ length: perRecord }, () => Math.random() - 0.5);
    tape.feed({ startMs: (i * perRecord * 1000) / rate, rate, samples });
  }
}

/// The ring's columns, in order
const columns = (tape) => [...tape.slotK].filter((k) => !Number.isNaN(k)).sort((a, b) => a - b);

test("columns are one hop apart", () => {
  const tape = new SpectrogramTape(5 * 60e3);
  feed(tape, 100, 120);
  assert.ok(tape.hop <= tape.n);
  const ks = columns(tape);
  assert.ok(ks.length > 10);
  ks.slice(1).forEach((k, i) => assert.equal(k, ks[i] + 1));
});

test("a hop longer than the FFT skips the samples between columns", () => {
  // 3 hours at 100 Hz: the hop (1350 samples) is longer than the FFT (1024)
  const tape = new SpectrogramTape(3 * 3600e3);
  feed(tape, 100, 600);
  assert.ok(tape.hop > tape.n);
  const ks = columns(tape);
  assert.ok(ks.length > 10);
  ks.slice(1).forEach((k, i) => assert.equal(k, ks[i] + 1));
});

/// A closer look at [t0, t1] (s) split at `split`, its records from `from`
/// to `to` but for those in `gap`, and its spectrogram
function closer(t0, t1, split, from, to, gap = [0, 0]) {
  const rate = 100;
  const data = new SnippetData(t0 * 1000, t1 * 1000, split * 1000);
  for (let t = from; t < to; t += 4) {
    if (t >= gap[0] && t < gap[1]) continue;
    const samples = Float64Array.from({ length: 4 * rate }, () => Math.random() - 0.5);
    data.append(t * 1000, rate, samples); // live first, history after, as they come
  }
  for (let t = from; t < split; t += 4) {
    if (t >= gap[0] && t < gap[1]) continue;
    const samples = Float64Array.from({ length: 4 * rate }, () => Math.random() - 0.5);
    data.appendHistory(t * 1000, rate, samples);
  }
  const tape = new SpectrogramTape(data.t1 - data.t0, 1 / 8);
  for (const c of data.chunks) tape.feed(c);
  return tape;
}

test("a closer look's spectrogram covers its range, joined where history meets live data", () => {
  const tape = closer(1000, 1120, 1050, 960, 1160);
  const ks = columns(tape);
  ks.slice(1).forEach((k, i) => assert.equal(k, ks[i] + 1));
  // to within half an FFT and a column of each end
  const edge = tape.n / 2 / tape.sr + tape.hopSec;
  assert.ok(ks[0] * tape.hopSec <= 1000 + edge);
  assert.ok(ks.at(-1) * tape.hopSec >= 1120 - edge);
});

test("a gap in a closer look is blank in its spectrogram", () => {
  const tape = closer(1000, 1120, 1000, 960, 1160, [1040, 1060]);
  const times = columns(tape).map((k) => k * tape.hopSec);
  assert.ok(times.some((t) => t < 1040) && times.some((t) => t > 1060));
  assert.ok(!times.some((t) => t > 1040 && t < 1060));
});

test("the FFT of real samples matches a direct transform", () => {
  for (const n of [64, 128, 256, 512, 1024]) {
    const signals = {
      noise: () => Math.random() - 0.5,
      sinusoid: (i) => Math.sin((2 * Math.PI * 5.3 * i) / n + 1),
      dc: () => 1,
      nyquist: (i) => (i % 2 ? -1 : 1),
    };
    for (const [name, f] of Object.entries(signals)) {
      const x = Float64Array.from({ length: n }, (_, i) => f(i));
      const re = new Float64Array(n / 2 + 1);
      const im = new Float64Array(n / 2 + 1);
      realFft(x, re, im);
      for (let k = 0; k <= n / 2; k++) {
        let r = 0;
        let m = 0;
        for (let i = 0; i < n; i++) {
          const a = (-2 * Math.PI * ((i * k) % n)) / n;
          r += x[i] * Math.cos(a);
          m += x[i] * Math.sin(a);
        }
        assert.ok(Math.hypot(re[k] - r, im[k] - m) < 1e-9, `${name}, ${n} samples, bin ${k}`);
      }
    }
  }
});

/// Records of 4 s of noise at 100 Hz, `count` of them from record `from`
const records = (from, count) =>
  Array.from({ length: count }, (_, i) => ({
    startMs: (from + i) * 4000,
    rate: 100,
    samples: Float64Array.from({ length: 400 }, () => Math.random() - 0.5),
  }));

function held(recs, keepMs = 450e3) {
  const data = new TraceData(keepMs, 250);
  for (const r of recs) data.append(r.startMs, r.rate, r.samples);
  return data;
}

/// A filler stepped by hand; done lists the keys finished
function filler(visible = new Set()) {
  const done = [];
  const f = new TapeFiller((key) => visible.has(key), (key) => done.push(key));
  f.schedule = () => {};
  return { f, done };
}

test("a tape filled in slices is as one fed at once, with records coming and going", () => {
  const recs = records(0, 140);
  const data = held(recs.slice(0, 100));
  const tape = new SpectrogramTape(300e3);
  const { f, done } = filler();
  f.add("a", tape, data);
  let next = 100;
  let steps = 0;
  while (f.has("a")) {
    f.step(0); // one chunk
    steps++;
    if (steps % 2 && next < recs.length) {
      const r = recs[next++];
      data.append(r.startMs, r.rate, r.samples);
    }
  }
  assert.deepEqual(done, ["a"]);
  assert.ok(data.chunks[0].startMs > 0); // some were trimmed
  const whole = new SpectrogramTape(300e3);
  for (const r of recs) whole.feed(r);
  assert.deepEqual(tape.slotK, whole.slotK);
  assert.deepEqual(tape.db, whole.db);
});

test("tapes in view are filled first, as the view changes", () => {
  const visible = new Set(["c"]);
  const { f, done } = filler(visible);
  for (const key of ["a", "b", "c", "d"]) f.add(key, new SpectrogramTape(300e3), held(records(0, 5)));
  for (let i = 0; i < 2; i++) f.step(0);
  visible.clear();
  visible.add("d");
  while (f.has("d")) f.step(0);
  assert.deepEqual(done, ["d"]);
  f.step(Infinity);
  assert.deepEqual(done, ["d", "a", "b", "c"]);
});

test("a tape dropped or replaced is never finished", () => {
  const finished = [];
  const f = new TapeFiller(() => false, (key, tape) => finished.push(tape));
  f.schedule = () => {};
  const [a, b, c] = [0, 1, 2].map(() => new SpectrogramTape(300e3));
  const data = held(records(0, 5));
  f.add("x", a, data);
  f.add("y", b, data);
  f.step(0);
  f.add("x", c, data);
  f.drop("y");
  f.step(Infinity);
  assert.deepEqual(finished, [c]);
});

test("a rate that varies a little goes on in the same tape, its columns at the records' times", () => {
  const tape = new SpectrogramTape(5 * 60e3);
  let startMs = 0;
  // 5 parts in 100,000 off the first record's on average: 15 ms in 5 minutes
  for (let i = 0; i < 75; i++) {
    const rate = i ? 100.005 + (i % 2 ? 0.001 : -0.001) : 100;
    tape.feed({ startMs, rate, samples: Float64Array.from({ length: 400 }, () => Math.random() - 0.5) });
    startMs += 400000 / rate;
  }
  const ks = columns(tape);
  assert.ok(ks.length > 200, `${ks.length} columns`);
  ks.slice(1).forEach((k, i) => assert.equal(k, ks[i] + 1));
  // a day of it does not drift away
  for (let i = 0; i < 21600; i++) {
    tape.feed({ startMs, rate: 100.005, samples: new Float64Array(400) });
    startMs += 400000 / 100.005;
  }
  const end = (tape.runStart + (tape.len - tape.skip) / tape.sr) * 1000;
  assert.ok(Math.abs(end - startMs) < 1000 * tape.hopSec, `${end - startMs} ms off`);
  // another rate starts anew
  tape.feed({ startMs, rate: 50, samples: new Float64Array(400) });
  assert.equal(tape.sr, 50);
});

test("a tape fed what a trace newly holds is not changed by overlapping data", () => {
  const rate = 100;
  const y = (hz) => Float64Array.from({ length: rate * 120 }, (_, i) => 1000 * Math.sin((2 * Math.PI * hz * i) / rate));
  const [first, other] = [y(5), y(30)];
  const run = (records) => {
    const data = new TraceData(450e3, 250);
    const live = new SpectrogramTape(300e3);
    for (const [s, a, b] of records) {
      data.append(a * 10, rate, s.slice(a, b));
      for (const p of data.added) live.feed(p);
    }
    const alone = new SpectrogramTape(300e3);
    for (let i = 0; i < first.length; i += 100) alone.feed({ startMs: i * 10, rate, samples: first.slice(i, i + 100) });
    assert.ok(columns(alone).length > 50);
    assert.deepEqual(columns(live), columns(alone));
    assert.deepEqual(live.db, alone.db);
  };
  const one = [];
  const two = []; // two sources, record by record
  for (let i = 0; i < first.length; i += 100) {
    one.push([first, i, i + 100]);
    two.push([first, i, i + 100], [other, i, i + 100]);
  }
  one.splice(80, 0, [other, 3000, 5050]); // a clock step back
  run(one);
  run(two);
});
