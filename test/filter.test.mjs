// Filters: their design, runs across records, and their use in the traces,
// helicorders and snippets
import { test } from "node:test";
import assert from "node:assert/strict";
import { FILTERS, FilterRun, design, filterApplies, filterStops, parseFilter, rangeFilter, sameRate, settleMs, stopsOf } from "../www/lib/filter.js";
import { TraceData } from "../www/lib/trace.js";
import { HeliData, SnippetData } from "../www/lib/helicorder.js";

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);

/// Gain in dB of the sections at frequency f
function gainDb(sos, f, rate) {
  const w = (2 * Math.PI * f) / rate;
  let mag = 1;
  for (let o = 0; o < sos.length; o += 5) {
    const [b0, b1, b2, a1, a2] = sos.subarray(o, o + 5);
    const num = [b0 + b1 * Math.cos(w) + b2 * Math.cos(2 * w), -(b1 * Math.sin(w) + b2 * Math.sin(2 * w))];
    const den = [1 + a1 * Math.cos(w) + a2 * Math.cos(2 * w), -(a1 * Math.sin(w) + a2 * Math.sin(2 * w))];
    mag *= Math.hypot(...num) / Math.hypot(...den);
  }
  return 20 * Math.log10(mag);
}

/// A deterministic noisy signal with an offset
function signal(n, seed = 1) {
  const y = new Int32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    y[i] = 5000 + Math.round(1000 * Math.sin(i / 7) + (s % 400) - 200);
  }
  return y;
}

test("filter ids parse, canonically; others are none", () => {
  for (const f of FILTERS.slice(1)) assert.equal(parseFilter(f.id).id, f.id);
  assert.deepEqual(parseFilter("BP0.50-2.0"), { id: "bp0.5-2", kind: "bp", lo: 0.5, hi: 2 });
  assert.deepEqual(parseFilter("lp5"), { id: "lp5", kind: "lp", lo: null, hi: 5 });
  for (const bad of ["", null, "none", "bp2-1", "hp0", "hp-1", "bp1", "x1", "hp1hz"]) assert.equal(parseFilter(bad), null);
});

test("a filter from the range it passes", () => {
  assert.equal(rangeFilter(null, null), null);
  assert.equal(rangeFilter(1, null).id, "hp1");
  assert.equal(rangeFilter(null, 0.1).id, "lp0.1");
  assert.equal(rangeFilter(0.02, 0.1).id, "bp0.02-0.1");
});

test("slider stops: round, rising, all of use at the rate", () => {
  for (const rate of [0.001, 0.1, 1, 20, 40, 100, 200, 1000]) {
    const stops = filterStops(rate);
    assert.ok(stops.length > 12, `${rate}`);
    assert.ok(stops.at(-1) < 0.45 * rate && stops.at(-1) > 0.3 * rate, `${rate}`);
    assert.ok(stops.every((f, i) => i === 0 || f > stops[i - 1]));
    for (const f of stops) assert.equal(parseFilter(`hp${f}`)?.lo, f);
  }
  const stops = filterStops(100);
  assert.equal(stops[0], 0.01);
  assert.equal(stops.at(-1), 40);
  for (const f of FILTERS.slice(1).map((f) => parseFilter(f.id))) {
    for (const c of [f.lo, f.hi]) assert.ok(c === null || stops.includes(c), f.id);
  }
});

test("slider positions: every range there and back; corners off the stops", () => {
  const stops = filterStops(100);
  const n = stops.length;
  for (let a = 0; a <= n; a++) {
    for (let b = a + 1; b <= n + 1; b++) {
      const spec = rangeFilter(a ? stops[a - 1] : null, b <= n ? stops[b - 1] : null);
      assert.deepEqual(stopsOf(spec, stops), [a, b]);
    }
  }
  assert.deepEqual(stopsOf(parseFilter("bp3.3-7"), stops), [stops.indexOf(3) + 1, stops.indexOf(7) + 1]);
  // outside the scale: at its first or last stop, not at "no limit"
  assert.deepEqual(stopsOf(parseFilter("bp0.001-80"), stops), [1, n]);
});

test("Butterworth response: -3 dB at the corners, flat between, steep outside", () => {
  const rate = 100;
  const bp = design(parseFilter("bp1-10"), rate);
  assert.ok(Math.abs(gainDb(bp, 1, rate) + 3.01) < 0.15);
  assert.ok(Math.abs(gainDb(bp, 10, rate) + 3.01) < 0.15);
  assert.ok(Math.abs(gainDb(bp, 3.2, rate)) < 0.2);
  assert.ok(gainDb(bp, 0.25, rate) < -40);
  assert.ok(gainDb(bp, 40, rate) < -40);
  const hp = design(parseFilter("hp0.1"), 200); // a low corner at a high rate
  assert.ok(Math.abs(gainDb(hp, 0.1, 200) + 3.01) < 0.15);
  assert.ok(gainDb(hp, 0.025, 200) < -40);
  const lp = design(parseFilter("lp0.1"), 1);
  assert.ok(Math.abs(gainDb(lp, 0.1, 1) + 3.01) < 0.15);
});

test("corners too high for the rate are left out", () => {
  // 1-10 Hz at 20 Hz: the 10 Hz corner is dropped, a high-pass remains
  assert.equal(design(parseFilter("bp1-10"), 20).length, 10);
  assert.ok(filterApplies(parseFilter("bp1-10"), 20));
  // at 1 Hz neither corner fits
  assert.equal(design(parseFilter("bp1-10"), 1), null);
  assert.equal(design(parseFilter("hp1"), 1), null);
  assert.ok(!filterApplies(parseFilter("hp1"), 1));
});

test("a run starts in the steady state: no transient for a constant", () => {
  const y = new Int32Array(500).fill(1234);
  const hp = new FilterRun(parseFilter("hp1")).run(T0, 100, y);
  assert.ok(hp.every((v) => Math.abs(v) < 1e-3));
  const lp = new FilterRun(parseFilter("lp1")).run(T0, 100, y);
  assert.ok(lp.every((v) => Math.abs(v - 1234) < 1e-2));
});

test("records that join go on; a gap or a new rate starts again", () => {
  const spec = parseFilter("bp0.5-2");
  const y = signal(1000);
  const whole = new FilterRun(spec).run(T0, 40, y);
  const run = new FilterRun(spec);
  const parts = [];
  for (let i = 0; i < y.length; i += 64) parts.push(...run.run(T0, 40, y, i, Math.min(y.length, i + 64)));
  assert.deepEqual(Float32Array.from(parts), whole);
  // a gap: the next record starts as a fresh run would
  const after = run.run(T0 + 60e3, 40, y, 0, 100);
  assert.deepEqual(after, new FilterRun(spec).run(T0 + 60e3, 40, y, 0, 100));
  // where the filter can't apply, the samples pass through
  const raw = new FilterRun(parseFilter("hp1")).run(T0, 1, y, 0, 10);
  assert.deepEqual(Array.from(raw), Array.from(y.slice(0, 10)));
});

/// Level-0 columns of a TraceData, by column
function columns(data) {
  const lv = data.levels[0];
  const out = [];
  for (let s = 0; s < lv.cap; s++) if (!Number.isNaN(lv.k[s]) && lv.n[s]) out.push([lv.k[s], lv.min[s], lv.max[s], lv.n[s]]);
  return out.sort((a, b) => a[0] - b[0]);
}

test("trace: history joining live data is filtered as if in order", () => {
  const spec = parseFilter("hp1");
  const rate = 50;
  const y = signal(3000);
  const inOrder = new TraceData(600e3, 250, spec);
  for (let i = 0; i < y.length; i += 100) inOrder.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 100));
  // live data from sample 2000, then history from the start up to it
  const late = new TraceData(600e3, 250, spec);
  const rebuilt = [];
  for (let i = 2000; i < y.length; i += 100) rebuilt.push(late.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 100)));
  for (let i = 0; i < 2000; i += 100) rebuilt.push(late.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 100)));
  assert.equal(rebuilt.filter(Boolean).length, 1); // only the record that joins them
  const cols = (d) => columns(d).map((c) => c.map((v) => Math.round(v * 1000) / 1000));
  assert.deepEqual(cols(late), cols(inOrder));
  // the raw samples are kept; no filter gives them back
  late.setFilter(null);
  const raw = new TraceData(600e3, 250);
  for (let i = 0; i < y.length; i += 100) raw.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 100));
  assert.deepEqual(columns(late), columns(raw));
  assert.equal(late.valueAt(T0).value, y[0]);
  late.setFilter(spec);
  assert.deepEqual(cols(late), cols(inOrder));
});

test("trace: a filter that can't apply at the rate is marked", () => {
  const d = new TraceData(600e3, 1000, parseFilter("hp1"));
  d.append(T0, 1, signal(10));
  assert.ok(d.unfiltered);
  assert.equal(d.valueAt(T0).value, signal(10)[0]);
});

test("helicorder: filtered as it takes records", () => {
  const spec = parseFilter("bp0.5-2");
  const rate = 40;
  const y = signal(4000);
  const heli = new HeliData(3600e3, 500, spec);
  for (let i = 0; i < y.length; i += 128) heli.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + 128));
  const ref = new HeliData(3600e3, 500);
  ref.append(T0, rate, new FilterRun(spec).run(T0, rate, y));
  const t1 = T0 + (y.length * 1000) / rate;
  const a = heli.stats(T0, t1);
  const b = ref.stats(T0, t1);
  assert.ok(Math.abs(a.mean - b.mean) < 1e-3 && Math.abs(a.half - b.half) < 1e-3);
  assert.ok(Math.abs(a.mean) < 50); // the offset is gone
});

test("snippet: a view filters each stretch, the samples kept as recorded", () => {
  const spec = parseFilter("hp1");
  const rate = 20;
  const y = signal(800);
  const s = new SnippetData(T0, T0 + 40e3, T0);
  s.append(T0, rate, y.slice(0, 400));
  s.append(T0 + 30e3, rate, y.slice(600)); // after a gap
  const v = s.view(spec).chunks;
  assert.deepEqual(v[0].samples, new FilterRun(spec).run(T0, rate, y.slice(0, 400)));
  assert.deepEqual(v[1].samples, new FilterRun(spec).run(T0 + 30e3, rate, y.slice(600)));
  assert.equal(s.view(spec).chunks, v); // cached
  assert.equal(s.chunks[0].samples[0], y[0]);
  assert.equal(s.valueAt(T0).value, y[0]);
  assert.equal(s.valueAt(T0, spec).value, v[0].samples[0]);
});

/// HeliData's columns by column: k -> [min, max, n, sum]
function heliColumns(d) {
  const out = new Map();
  for (let s = 0; s < d.cap; s++) if (!Number.isNaN(d.k[s]) && d.n[s]) out.set(d.k[s], [d.min[s], d.max[s], d.n[s], d.sum[s]]);
  return out;
}

/// The largest difference of two HeliData's column extremes
function heliDiff(a, b) {
  const ca = heliColumns(a);
  const cb = heliColumns(b);
  assert.deepEqual([...ca.keys()].sort(), [...cb.keys()].sort());
  let worst = 0;
  for (const [k, v] of ca) {
    const u = cb.get(k);
    assert.equal(u[2], v[2]);
    worst = Math.max(worst, Math.abs(u[0] - v[0]), Math.abs(u[1] - v[1]));
  }
  return worst;
}

/// A HeliData given y in order, in records of `rec` samples
function heliInOrder(spec, rate, y, rec) {
  const d = new HeliData(3600e3, 500, spec);
  for (let i = 0; i < y.length; i += rec) d.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + rec));
  return d;
}

test("helicorder: history joining live data refilters the live start", () => {
  const spec = parseFilter("bp0.5-2");
  const rate = 40;
  const rec = 128;
  const y = signal(12000);
  const ref = heliInOrder(spec, rate, y, rec);
  // split mid-column (columns are 500 ms, 20 samples): the history in the
  // split's column is put back
  for (const split of [4000, 4010]) {
    const late = new HeliData(3600e3, 500, spec);
    for (let i = split; i < y.length; i += rec) late.append(T0 + (i * 1000) / rate, rate, y.slice(i, i + rec));
    late.beginHistory(T0 + (split * 1000) / rate);
    for (let i = 0; i < split; i += rec) late.appendHistory(T0 + (i * 1000) / rate, rate, y.slice(i, i + rec));
    assert.equal(late.head, null);
    // what is left is the live run's own decayed start, past the head
    assert.ok(heliDiff(ref, late) < 0.5, `split ${split}: ${heliDiff(ref, late)}`);
  }
});

test("helicorder: a live run starting where history ends, or joined while in its head, goes on", () => {
  const spec = parseFilter("hp0.1");
  const rate = 20;
  const y = signal(6000);
  const ref = heliInOrder(spec, rate, y, 100);
  const split = 3000;
  const at = (i) => T0 + (i * 1000) / rate;
  // history first, then live
  const a = new HeliData(3600e3, 500, spec);
  a.beginHistory(at(split));
  for (let i = 0; i < split; i += 100) a.appendHistory(at(i), rate, y.slice(i, i + 100));
  for (let i = split; i < y.length; i += 100) a.append(at(i), rate, y.slice(i, i + 100));
  assert.ok(heliDiff(ref, a) < 1e-2);
  // live begins, history joins while the live run is still in its head
  // (40 s at 0.1 Hz), then live goes on from the refiltered head
  const b = new HeliData(3600e3, 500, spec);
  for (let i = split; i < split + 200; i += 100) b.append(at(i), rate, y.slice(i, i + 100));
  b.beginHistory(at(split));
  for (let i = 0; i < split; i += 100) b.appendHistory(at(i), rate, y.slice(i, i + 100));
  for (let i = split + 200; i < y.length; i += 100) b.append(at(i), rate, y.slice(i, i + 100));
  assert.ok(heliDiff(ref, b) < 1e-2);
});

test("trace: where a filter's fresh start rings", () => {
  const spec = parseFilter("hp1"); // settles in 2 s
  const rate = 50;
  const y = signal(1000);
  const d = new TraceData(600e3, 250, spec);
  d.append(T0, rate, y.slice(0, 500));
  d.append(T0 + 10e3, rate, y.slice(500)); // joined
  d.append(T0 + 60e3, rate, y.slice(0, 100)); // after a gap
  assert.deepEqual(d.transients(), [
    [T0, T0 + 2000],
    [T0 + 60e3, T0 + 62e3],
  ]);
  // the gap filled: one run from the start
  d.append(T0 + 20e3, rate, new Int32Array(2000).fill(5000));
  assert.deepEqual(d.transients(), [[T0, T0 + 2000]]);
  d.setFilter(null);
  assert.deepEqual(d.transients(), []);
  // a start trimmed while it still rings over what is kept
  const lp = new TraceData(20e3, 250, parseFilter("lp0.1")); // settles in 20 s
  lp.append(T0, rate, y.slice(0, 500));
  lp.append(T0 + 10e3, rate, y.slice(500, 1000));
  lp.append(T0 + 20e3, rate, y.slice(0, 500));
  lp.append(T0 + 30e3, rate, y.slice(500, 1000));
  assert.equal(lp.chunks[0].startMs, T0 + 10e3);
  assert.deepEqual(lp.transients(), [[T0, T0 + 20e3]]);
  // none where the filter can't apply
  const raw = new TraceData(600e3, 1000, spec);
  raw.append(T0, 1, signal(10));
  assert.deepEqual(raw.transients(), []);
});

test("a rate that varies a little from record to record does not start the filter again", () => {
  assert.ok(sameRate(100, 100.0001) && sameRate(100.0001, 100));
  assert.ok(!sameRate(100, 100.02) && !sameRate(100, 0) && !sameRate(20, 40));
  const spec = parseFilter("bp1-10");
  const y = signal(4000);
  const trace = new TraceData(3600e3, 125, spec);
  const heli = new HeliData(3600e3, 125, spec);
  let t = T0;
  for (let i = 0; i < 10; i++) {
    const rate = i % 2 ? 100.0001 : 100;
    const part = y.subarray(i * 400, (i + 1) * 400);
    trace.append(t, rate, part);
    heli.append(t, rate, part);
    t += 400000 / rate;
  }
  assert.deepEqual(trace.chunks.map((c) => c.fresh), [true, ...Array(9).fill(false)]);
  const whole = new FilterRun(spec).run(T0, 100, y);
  trace.chunks.forEach((c, i) => assert.deepEqual(c.out, whole.slice(i * 400, (i + 1) * 400)));
  trace.append(t, 50, y.subarray(0, 400));
  assert.equal(trace.chunks.at(-1).fresh, true, "another rate");
});

test("overlapping samples the same as those under them are filtered the same", () => {
  const spec = parseFilter("hp1");
  const rate = 50;
  const dt = 1000 / rate;
  const y = signal(4000);
  const d = new TraceData(600e3, 125, spec);
  for (let i = 0; i < 4000; i += 400) d.append(T0 + i * dt, rate, y.slice(i, i + 400));
  // from the first sample, mid-chunk, at a chunk's start, and after the last one's end
  for (const [a, b] of [[0, 90], [530, 700], [1600, 2000], [3900, 4000]]) d.append(T0 + a * dt, rate, y.slice(a, b));
  const same = () => {
    const [o] = d.overlaps();
    assert.equal(o.chunks.length, 4);
    for (const c of o.chunks) {
      for (let i = 0; i < c.samples.length; i++) assert.equal(c.out[i], d.valueAt(c.startMs + i * dt).value);
    }
    assert.ok(o.transients().length <= 1);
  };
  same();
  d.setFilter(parseFilter("lp2"));
  same();
  d.setFilter(spec);
  // the same in a closer look
  const s = new SnippetData(T0, T0 + 80e3, T0);
  for (const c of d.segments()) s.append(c.startMs, c.rate, c.samples);
  for (const c of d.overlaps()[0].segments()) s.appendOverlap(c.startMs, c.rate, c.samples);
  const v = s.view(spec);
  assert.equal(v.overlaps[0].length, 4);
  for (const c of v.overlaps[0]) {
    for (let i = 0; i < c.samples.length; i++) assert.equal(c.samples[i], s.valueAt(c.startMs + i * dt, spec).value);
  }
});

test("overlaps are filtered again when history joins the samples under them", () => {
  const spec = parseFilter("hp1");
  const rate = 50;
  const dt = 1000 / rate;
  const y = signal(2000);
  const d = new TraceData(600e3, 125, spec);
  d.append(T0 + 1000 * dt, rate, y.slice(1000));
  d.append(T0 + 1010 * dt, rate, y.slice(1010, 1100));
  assert.equal(d.append(T0, rate, y.slice(0, 1000)), true);
  const c = d.overlaps()[0].chunks[0];
  for (let i = 0; i < 90; i++) assert.equal(c.out[i], d.valueAt(c.startMs + i * dt).value);
});

test("whether a filter applies agrees with its design, around the highest corner", () => {
  for (const id of ["hp9", "lp9", "bp1-9", "bp9-12"]) {
    const spec = parseFilter(id);
    for (const rate of [0, 1, 19.9, 20, 20.1, 26, 27, 100]) {
      const applies = design(spec, rate) !== null;
      assert.equal(filterApplies(spec, rate), applies, `${id} at ${rate}`);
      assert.equal(settleMs(spec, rate) > 0, applies, `${id} at ${rate}`);
    }
  }
  assert.ok(!filterApplies(parseFilter("bp9-12"), 20), "a band-pass without its low corner");
  assert.ok(filterApplies(parseFilter("bp1-9"), 19), "one without its high corner is a high-pass");
  assert.equal(filterApplies(null, 100), false);
});
