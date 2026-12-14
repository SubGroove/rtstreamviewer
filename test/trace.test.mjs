// The envelope against a brute-force min/max over the raw samples
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEVELS, Points, TraceData, columnMs } from "../www/lib/trace.js";

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0) + 0.123;

/// A deterministic noisy signal
function signal(n, seed = 1) {
  const y = new Int32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    y[i] = Math.round(1000 * Math.sin(i / 50) + (s % 200) - 100 + i * 0.5);
  }
  return y;
}

/// Feed `y` at `rate` as records of `per` samples, in the order given
function feed(data, y, rate, per, order = null) {
  const recs = [];
  for (let i = 0; i < y.length; i += per) recs.push(i);
  for (const i of order ? order(recs) : recs) data.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + per));
}

/// Brute force over every column of width w
function brute(y, rate, w, t0, t1) {
  const cols = new Map();
  for (let i = 0; i < y.length; i++) {
    const t = T0 + (i * 1000) / rate;
    const k = Math.floor(t / w);
    if ((k + 0.5) * w < t0 - w || k > Math.floor(t1 / w)) continue;
    const c = cols.get(k) || { lo: Infinity, hi: -Infinity, n: 0, sum: 0 };
    c.lo = Math.min(c.lo, y[i]);
    c.hi = Math.max(c.hi, y[i]);
    c.n++;
    c.sum += y[i];
    cols.set(k, c);
  }
  return [...cols].filter(([k]) => k >= Math.floor(t0 / w)).sort((a, b) => a[0] - b[0]);
}

function check(data, y, rate, t0, t1, msPerPx) {
  const p = data.points(t0, t1, msPerPx, new Points());
  const L = [...Array(LEVELS).keys()].reverse().find((l) => data.levels[l].colMs <= msPerPx);
  assert.ok(L !== undefined, "a level is used");
  const w = data.levels[L].colMs;
  const want = brute(y, rate, w, t0, t1);
  assert.equal(p.size, want.length, `columns at ${msPerPx} ms/px`);
  want.forEach(([k, c], i) => {
    assert.equal(p.t[i], (k + 0.5) * w);
    assert.equal(p.lo[i], c.lo);
    assert.equal(p.hi[i], c.hi);
    assert.equal(p.n[i], c.n);
    assert.equal(p.sum[i], c.sum);
  });
}

test("column durations", () => {
  assert.equal(columnMs(300000, 4096), 62.5);
  assert.equal(columnMs(3 * 3600000, 4096), 2000);
  assert.ok(300000 / columnMs(300000, 5000) >= 5000);
});

test("envelope levels match brute force at several widths", () => {
  const rate = 40;
  const y = signal(40 * 600); // 10 minutes
  const data = new TraceData(900000, columnMs(600000, 4000));
  feed(data, y, rate, 237);
  const t1 = T0 + 600000;
  for (const px of [300, 777, 1000, 1999.5, 4000]) check(data, y, rate, T0 + 60000, t1, 540000 / px);
});

test("late and out-of-order records land in their columns", () => {
  const rate = 100;
  const y = signal(100 * 120, 7);
  const a = new TraceData(300000, 125);
  const b = new TraceData(300000, 125);
  feed(a, y, rate, 412);
  feed(b, y, rate, 412, (r) => [...r].reverse());
  for (const ms of [125, 333, 1000]) {
    const pa = a.points(T0, T0 + 120000, ms, new Points());
    const pb = b.points(T0, T0 + 120000, ms, new Points());
    assert.deepEqual([...pb.lo.subarray(0, pb.size)], [...pa.lo.subarray(0, pa.size)]);
    assert.deepEqual([...pb.hi.subarray(0, pb.size)], [...pa.hi.subarray(0, pa.size)]);
  }
  check(b, y, rate, T0, T0 + 120000, 500);
});

test("records sent again are not counted twice", () => {
  const rate = 20;
  const y = signal(20 * 60, 3);
  const data = new TraceData(120000, 250);
  feed(data, y, rate, 100);
  feed(data, y, rate, 100); // a reconnect resending everything
  data.append(T0 + 150 * 50, rate, y.slice(150, 350)); // overlapping two records
  check(data, y, rate, T0, T0 + 60000, 1000);
  const total = data.segments().reduce((n, c) => n + c.samples.length, 0);
  assert.equal(total, y.length);
});

test("gaps and the raw samples when zoomed in", () => {
  const rate = 10;
  const data = new TraceData(600000, 500);
  data.append(T0, rate, new Int32Array([1, 2, 3, 4, 5]));
  data.append(T0 + 10000, rate, new Int32Array([9, 8, 7]));
  const p = data.points(T0, T0 + 11000, 10, new Points()); // finer than level 0
  assert.deepEqual([...p.lo.subarray(0, p.size)], [1, 2, 3, 4, 5, 9, 8, 7]);
  assert.equal(p.gapMs, 150);
  assert.deepEqual(data.valueAt(T0 + 10120), { t: T0 + 10100, value: 8 });
  assert.equal(data.valueAt(T0 + 5000), null);
  const q = data.points(T0, T0 + 11000, 1000, new Points());
  assert.ok(q.t[1] - q.t[0] > q.gapMs, "the gap is wider than gapMs");
});

test("old samples are trimmed", () => {
  const rate = 10;
  const data = new TraceData(60000, 125);
  const y = signal(10 * 180);
  feed(data, y, rate, 50);
  assert.ok(data.segments()[0].startMs >= T0 + 120000 - 5000);
  assert.ok(data.valueAt(T0 + 1000) === null);
});

test("a shorter keep trims the samples held and rebuilds the envelope over the rest", () => {
  const rate = 20;
  const y = signal(20 * 600, 5); // 10 minutes
  const data = new TraceData(900000, columnMs(600000, 2000));
  feed(data, y, rate, 128);
  data.setKeep(180000, columnMs(120000, 2000));
  const start = data.segments()[0].startMs;
  assert.ok(start >= T0 + 600000 - 180000 - 128 * 50, "older chunks dropped");
  assert.equal(data.levels[0].colMs, columnMs(120000, 2000));
  const kept = y.slice(Math.round(((start - T0) * rate) / 1000));
  const t1 = T0 + 600000;
  const fresh = new TraceData(180000, data.colMs);
  data.segments().forEach((c) => fresh.append(c.startMs, c.rate, c.samples));
  for (const ms of [data.colMs, 500, 4000]) {
    const pa = data.points(start, t1, ms, new Points());
    const pb = fresh.points(start, t1, ms, new Points());
    assert.equal(pa.size, pb.size);
    assert.deepEqual([...pa.lo.subarray(0, pa.size)], [...pb.lo.subarray(0, pb.size)]);
    assert.deepEqual([...pa.sum.subarray(0, pa.size)], [...pb.sum.subarray(0, pb.size)]);
  }
  assert.equal(data.segments().reduce((n, c) => n + c.samples.length, 0), kept.length);
});

test("a longer keep takes older history sent again under the data held", () => {
  const rate = 20;
  const y = signal(20 * 600, 9); // 10 minutes
  const data = new TraceData(150000, columnMs(100000, 2000));
  feed(data, y, rate, 100, (r) => r.slice(-300)); // the last 100 s or so
  data.setKeep(900000, columnMs(600000, 2000));
  feed(data, y, rate, 100); // everything again, the overlap included
  const segs = data.segments();
  for (let i = 1; i < segs.length; i++) assert.ok(segs[i].startMs > segs[i - 1].endMs, "in order, no overlap");
  assert.equal(segs.reduce((n, c) => n + c.samples.length, 0), y.length);
  check(data, y, rate, T0, T0 + 600000, 1000);
});

test("rebuilding at a finer resolution gives the same as building from scratch", () => {
  const rate = 50;
  const y = signal(50 * 300, 11);
  const a = new TraceData(450000, 250);
  feed(a, y, rate, 300);
  a.rebuild(62.5);
  const b = new TraceData(450000, 62.5);
  feed(b, y, rate, 300);
  for (const ms of [62.5, 400, 2000]) {
    const pa = a.points(T0, T0 + 300000, ms, new Points());
    const pb = b.points(T0, T0 + 300000, ms, new Points());
    assert.equal(pa.size, pb.size);
    assert.deepEqual([...pa.hi.subarray(0, pa.size)], [...pb.hi.subarray(0, pb.size)]);
  }
});

test("mean", () => {
  const rate = 100;
  const n = 100 * 60;
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) y[i] = 5 + (i % 2 ? 3 : -3);
  const data = new TraceData(120000, 62.5);
  data.append(T0, rate, y);
  const mean = data.points(T0, T0 + 60000, 300, new Points()).mean();
  assert.ok(Math.abs(mean - 5) < 1e-9, `mean ${mean}`);
  assert.equal(new Points().mean(), null);
});

test("Points.trend fits the line through the samples", () => {
  const p = new Points();
  assert.equal(p.trend(), null);
  // columns of 4 samples each, on 3 + 0.002 * (t - T0)
  for (let k = 0; k < 100; k++) {
    const t = T0 + k * 1000;
    const v = 3 + 0.002 * (t - T0);
    p.push(t, v - 1, v + 1, 4, 4 * v);
  }
  const f = p.trend();
  const at = (t) => f.a + f.b * (t - f.t0);
  assert.ok(Math.abs(f.b - 0.002) < 1e-9);
  assert.ok(Math.abs(at(T0) - 3) < 1e-9);
  assert.ok(Math.abs(at(T0 + 99000) - (3 + 0.002 * 99000)) < 1e-9);
  // one column: flat at its mean
  const one = new Points();
  one.push(T0, 1, 5, 2, 6);
  assert.deepEqual(one.trend(), { t0: T0, a: 3, b: 0 });
});

test("a record ending half a window ahead leaves the window shown in place; further ahead it would not", () => {
  const rate = 20;
  const windowMs = 60000;
  const keepMs = 1.5 * windowMs;
  const now = T0 + windowMs; // the data reaches the clock
  const y = signal((windowMs / 1000) * rate);
  const shown = (data) => data.points(now - windowMs, now, columnMs(windowMs, 2000), new Points()).size;
  for (const [lead, kept] of [
    [keepMs - windowMs, true], // the most viewer.js lets through for this window
    [10 * windowMs, false], // a clock gone wrong: the data shown would be lost
  ]) {
    const data = new TraceData(keepMs, columnMs(windowMs, 2000));
    feed(data, y, rate, 100);
    const before = shown(data);
    data.append(now + lead - (99 * 1000) / rate, rate, signal(100, 2)); // ending lead ahead
    assert.equal(shown(data) === before, kept, `lead ${lead} ms`);
  }
});
