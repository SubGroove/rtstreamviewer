// The helicorder's envelope and line layout
import { test } from "node:test";
import assert from "node:assert/strict";
import { HeliData, SnippetData, fitRange, heliColumnMs, lineLayout, zoomRange } from "../www/lib/helicorder.js";
import { selectionRange } from "../www/lib/plot.js";

const HOUR = 3600e3;
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

function signal(n) {
  const y = new Int32Array(n);
  for (let i = 0; i < n; i++) y[i] = Math.round(1000 * Math.sin(i / 7)) + (i % 13);
  return y;
}

/// Brute force over [t0, t1): {mean, half}
function brute(y, startMs, rate, t0, t1) {
  let n = 0;
  let sum = 0;
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < y.length; i++) {
    const t = startMs + (i * 1000) / rate;
    if (t < t0 || t >= t1) continue;
    n++;
    sum += y[i];
    mn = Math.min(mn, y[i]);
    mx = Math.max(mx, y[i]);
  }
  const mean = sum / n;
  return { mean, half: Math.max(mx - mean, mean - mn) };
}

test("lines end with the one holding now, at multiples of the line length", () => {
  const now = T0 + 17 * 60e3 + 5e3; // 12:17:05
  const { first, count } = lineLayout(24 * HOUR, 30 * 60e3, now);
  assert.equal(count, 48);
  assert.equal(first + count * 30 * 60e3, T0 + 30 * 60e3); // the last line ends 12:30
  assert.equal(first % (30 * 60e3), 0);
  assert.equal(lineLayout(HOUR, 2 * HOUR, now).count, 1);
});

test("column duration gives at least a column per pixel", () => {
  const w = heliColumnMs(30 * 60e3, 2800);
  assert.ok((30 * 60e3) / w >= 2800);
  assert.ok((30 * 60e3) / (2 * w) < 2800);
  assert.equal(heliColumnMs(30 * 60e3, 10), heliColumnMs(30 * 60e3, 1024)); // at least 1024
});

test("line statistics match the samples, records in any size", () => {
  const rate = 40;
  const y = signal(rate * 1200); // 20 minutes
  const data = new HeliData(HOUR, 250);
  for (let i = 0; i < y.length; i += 333) data.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 333));
  for (const [a, b] of [
    [T0, T0 + 600e3],
    [T0 + 600e3, T0 + 1200e3],
    [T0 + 300e3, T0 + 301e3],
  ]) {
    const got = data.stats(a, b);
    const want = brute(y, T0, rate, a, b);
    assert.ok(Math.abs(got.mean - want.mean) < 1e-6, `mean ${got.mean} ${want.mean}`);
    assert.equal(got.half, want.half);
  }
  assert.equal(data.stats(T0 + 1300e3, T0 + 1400e3), null);
});

test("records sent again are not counted twice", () => {
  const rate = 20;
  const y = signal(rate * 60);
  const once = new HeliData(HOUR, 500);
  const twice = new HeliData(HOUR, 500);
  for (let i = 0; i < y.length; i += 100) {
    const rec = [T0 + (i * 1000) / rate, rate, y.slice(i, i + 100)];
    once.append(...rec);
    twice.append(...rec);
    twice.append(...rec); // the same record again
    if (i) twice.append(T0 + ((i - 50) * 1000) / rate, rate, y.slice(i - 50, i + 100)); // overlapping
  }
  const span = [T0, T0 + 60e3];
  assert.deepEqual(twice.stats(...span), once.stats(...span));
});

test("columns older than the span are dropped", () => {
  const rate = 1;
  const data = new HeliData(600e3, 1000); // 10 minutes
  const y = signal(1800); // 30 minutes
  data.append(T0, rate, y);
  assert.equal(data.stats(T0, T0 + 600e3), null);
  assert.ok(data.stats(T0 + 1300e3, T0 + 1800e3));
});

test("a wider-column copy keeps the line statistics", () => {
  const rate = 40;
  const y = signal(rate * 600);
  const fine = new HeliData(HOUR, 250);
  fine.append(T0, rate, y);
  const coarse = new HeliData(2 * HOUR, 1000);
  coarse.absorb(fine);
  for (const [a, b] of [
    [T0, T0 + 600e3],
    [T0 + 120e3, T0 + 300e3],
  ]) {
    const got = coarse.stats(a, b);
    const want = fine.stats(a, b);
    assert.ok(Math.abs(got.mean - want.mean) < 1e-6);
    assert.equal(got.half, want.half);
  }
  // later samples carry on after the copied ones, not counted twice
  coarse.append(T0, rate, y);
  assert.ok(Math.abs(coarse.stats(T0, T0 + 600e3).mean - fine.stats(T0, T0 + 600e3).mean) < 1e-6);
});

test("history fills the time before the live data, without overlap", () => {
  const rate = 10;
  const y = signal(rate * 600); // 10 minutes
  const at = (i) => T0 + (i * 1000) / rate;
  const all = new HeliData(HOUR, 1000);
  all.append(T0, rate, y);
  // the live data from minute 4 on, then history up to it in records
  // that overlap it and are sent again
  const data = new HeliData(HOUR, 1000);
  data.append(at(2400), rate, y.slice(2400));
  assert.equal(data.earliestMs, at(2400));
  data.beginHistory(data.earliestMs);
  for (let i = 0; i < 3000; i += 250) {
    data.appendHistory(at(i), rate, y.slice(i, i + 300));
    data.appendHistory(at(i), rate, y.slice(i, i + 300)); // again
  }
  // live records reaching back before the split add nothing there
  data.append(at(2300), rate, y.slice(2300, 2500));
  assert.equal(data.earliestMs, T0);
  for (const [a, b] of [[T0, T0 + 600e3], [T0, T0 + 240e3], [T0 + 200e3, T0 + 300e3]]) {
    assert.deepEqual(data.stats(a, b), all.stats(a, b));
  }
});

test("with no data yet, live samples before the split are left to the history", () => {
  const rate = 1;
  const y = signal(120);
  const data = new HeliData(HOUR, 1000);
  data.beginHistory(T0 + 60e3);
  data.append(T0 + 30e3, rate, y.slice(30, 120)); // a live record reaching back
  data.appendHistory(T0, rate, y.slice(0, 90));
  const all = new HeliData(HOUR, 1000);
  all.append(T0, rate, y);
  assert.deepEqual(data.stats(T0, T0 + 120e3), all.stats(T0, T0 + 120e3));
});

test("a click selects two minutes about it; a drag its stretch, at most an hour", () => {
  assert.deepEqual(selectionRange(T0, T0 + 5, false), [T0 - 60e3, T0 + 60e3]);
  assert.deepEqual(selectionRange(T0 + 300e3, T0, true), [T0, T0 + 300e3]);
  assert.deepEqual(selectionRange(T0, T0 + 2 * HOUR, true), [T0, T0 + HOUR]);
  assert.deepEqual(selectionRange(T0 + 2 * HOUR, T0, true), [T0, T0 + HOUR]);
});

/// Every sample a SnippetData holds, in order: [[t, v]]
function held(data) {
  const out = [];
  for (const c of data.chunks) for (let i = 0; i < c.samples.length; i++) out.push([c.startMs + (i * 1000) / c.rate, c.samples[i]]);
  return out;
}

test("a snippet holds each sample of its range once, history and live split", () => {
  const rate = 10;
  const y = signal(1200); // 2 minutes
  const at = (i) => T0 + (i * 1000) / rate;
  // the range is seconds 20 to 100; live data from second 60 on
  const data = new SnippetData(at(200), at(1000), at(600));
  data.append(at(500), rate, y.slice(500, 800)); // reaches back before the split
  data.append(at(700), rate, y.slice(700, 1200)); // overlaps the last
  for (let i = 0; i < 700; i += 100) {
    data.appendHistory(at(i), rate, y.slice(i, i + 150));
    data.appendHistory(at(i), rate, y.slice(i, i + 150)); // again
  }
  const want = [];
  for (let i = 199; i <= 1001; i++) want.push([at(i), y[i]]);
  assert.deepEqual(held(data), want);
  assert.equal(data.empty, false);
  assert.deepEqual(data.valueAt(at(300) + 20), { t: at(300), value: y[300] });
  assert.equal(new SnippetData(at(0), at(10), at(10)).empty, true);
});

test("a wider snippet takes over another's samples and asks only for the rest", () => {
  const rate = 10;
  const y = signal(1200);
  const at = (i) => T0 + (i * 1000) / rate;
  const send = (data, from, to) => {
    for (let i = 0; i < 1200; i += 100) if (i + 100 > from && i < to) data.appendHistory(at(i), rate, y.slice(i, i + 100));
  };
  const old = new SnippetData(at(405), at(655), at(655));
  send(old, 405, 655);
  const data = new SnippetData(at(205), at(1000), at(850));
  const missing = data.absorb(old);
  assert.deepEqual(missing, [[at(205), at(405)], [at(655), at(850)]]);
  data.append(at(800), rate, y.slice(800, 1200));
  for (const [from, to] of missing) {
    data.beginHistory(from, to);
    send(data, (from - T0) / 100, (to - T0) / 100);
  }
  const want = [];
  for (let i = 204; i <= 1001; i++) want.push([at(i), y[i]]);
  assert.deepEqual(held(data), want);
  assert.equal(data.emptyIn(at(300), at(310)), false);
  assert.equal(data.emptyIn(at(1100), at(1110)), true);
  // apart from it: nothing to take over
  const far = new SnippetData(at(0), at(100), at(100));
  assert.deepEqual(far.absorb(old), [[at(0), at(100)]]);
  assert.equal(far.empty, true);
});

test("a zoomed view keeps its length and place within the limits", () => {
  assert.deepEqual(fitRange(10e3, 20e3, 0, 100e3), [10e3, 20e3]);
  assert.deepEqual(fitRange(-5e3, 5e3, 0, 100e3), [0, 10e3]);
  assert.deepEqual(fitRange(95e3, 105e3, 0, 100e3), [90e3, 100e3]);
  assert.deepEqual(fitRange(10e3, 10.2e3, 0, 100e3), [9.6e3, 10.6e3]); // a second at least
  assert.deepEqual(fitRange(-1e3, 200e3, 0, 100e3), [0, 100e3]);
  assert.deepEqual(fitRange(0, 5 * HOUR, 0, 24 * HOUR), [2 * HOUR, 3 * HOUR]);
  // the time under the pointer stays in place
  assert.deepEqual(zoomRange(0, 100e3, 25e3, 0.5, 0, 100e3), [12.5e3, 62.5e3]);
  assert.deepEqual(zoomRange(12.5e3, 62.5e3, 25e3, 2, 0, 100e3), [0, 100e3]);
});

test("a closer look keeps the samples that overlap those held apart", () => {
  const rate = 10;
  const y = signal(1200); // 2 minutes
  const other = y.map((v) => v + 1);
  const at = (i) => T0 + i * 100;
  const n = (s) => s.overlaps.map((l) => l.reduce((a, c) => a + c.samples.length, 0));
  const s = new SnippetData(at(0), at(1199), at(600));
  // live, from the split on: a record straddling it is the history's before it
  s.append(at(500), rate, y.slice(500, 800));
  s.append(at(900), rate, y.slice(900, 1200));
  assert.deepEqual(n(s), []);
  s.append(at(820), rate, y.slice(820, 880)); // late, filling a gap: not an overlap
  assert.deepEqual(n(s), []);
  s.append(at(550), rate, other.slice(550, 650));
  assert.deepEqual(n(s), [50]);
  s.append(at(600), rate, other.slice(600, 650)); // again
  assert.deepEqual(n(s), [50]);
  s.append(at(600), rate, y.slice(600, 650)); // another version
  assert.deepEqual(n(s), [50, 50]);
  s.append(at(900), rate, y.slice(900, 1200), true); // asked for again: the same are skipped
  assert.deepEqual(n(s), [50, 50]);
  // history
  s.beginHistory(at(0), at(600));
  s.appendHistory(at(0), rate, y.slice(0, 400));
  s.appendHistory(at(300), rate, other.slice(300, 700));
  assert.deepEqual(n(s), [150, 50]);
  assert.deepEqual(s.overlapsAt(at(350)).map((o) => o.value), [other[350]]);
  assert.equal(s.valueAt(at(350)).value, y[350]);
  // taken over by a wider one, before its split
  const w = new SnippetData(at(-100), at(1199), at(600));
  w.absorb(s);
  assert.deepEqual(n(w), [100]);
});
