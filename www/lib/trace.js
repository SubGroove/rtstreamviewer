// Time series storage for the real time stream viewer: raw samples, plus a min/max
// envelope in columns fixed in time, so that drawing costs about the width
// of the plot whatever the sample rate or window length.
//
// Column k of level L covers [k, k+1) * colMs * 2^L milliseconds of
// absolute time.  Samples always fall in the same columns, so scrolling
// never changes what a column holds, and a resize only changes which level
// is drawn.  Level 0 is sized for the largest screen (see columnMs); levels
// 1..LEVELS-1 each merge two columns of the level below.
//
// Samples covering times already held (an overlap) are kept apart, in
// layers of their own: see TraceData.append.
//
// This file is part of rtstreamviewer.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//   https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// Copyright 2026 Chad Trabant

import { FilterRun, filterApplies, sameRate, settleMs } from "./filter.js";

export const LEVELS = 7; // level 0 and six merged levels, up to 64 columns

export const MAX_OVERLAPS = 3; // the most layers of overlapping samples kept

/// The time of a chunk's last sample
const endOf = (c) => c.startMs + (c.samples.length - 1) * (1000 / c.rate);

/// Index in chunks (by startMs, not overlapping) at which one starting at t goes
function insertIndex(chunks, t) {
  if (!chunks.length || chunks[chunks.length - 1].startMs <= t) return chunks.length;
  let lo = 0;
  let hi = chunks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (chunks[mid].startMs <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/// Cut a record at the chunks held (by startMs, not overlapping):
/// [{from, to, covered}], sample ranges in order, covered being those at
/// times the chunks hold.  A sample within half an interval of a chunk is
/// covered, as is one between two chunks that join.
export function coveredPieces(chunks, startMs, rate, samples) {
  const dt = 1000 / rate;
  const n = samples.length;
  const out = [];
  const add = (from, to, covered) => {
    const last = out[out.length - 1];
    if (last && last.covered === covered) last.to = to;
    else out.push({ from, to, covered });
  };
  let i = 0; // the first sample not yet placed
  const endMs = startMs + (n - 1) * dt;
  let k = Math.max(0, insertIndex(chunks, startMs) - 1);
  for (; i < n && k < chunks.length && chunks[k].startMs <= endMs + dt / 2; k++) {
    const c = chunks[k];
    const a = Math.min(n, Math.max(i, Math.floor((c.startMs - startMs) / dt - 0.5) + 1));
    let b = Math.min(n, Math.max(a, Math.floor((endOf(c) - startMs) / dt + 0.5) + 1));
    const next = chunks[k + 1];
    if (next && next.startMs - endOf(c) <= 1500 / c.rate) {
      b = Math.min(n, Math.max(b, Math.floor((next.startMs - startMs) / dt - 0.5) + 1));
    }
    if (b <= a) continue;
    if (a > i) add(i, a, false);
    add(a, b, true);
    i = b;
  }
  if (i < n) add(i, n, false);
  return out;
}

/// Whether the chunks hold these very samples: the same values at the same times
export function holdsSame(chunks, startMs, rate, samples) {
  const dt = 1000 / rate;
  let k = Math.max(0, insertIndex(chunks, startMs + dt / 2) - 1);
  for (let i = 0; i < samples.length; k++) {
    const c = chunks[k];
    if (!c || !sameRate(c.rate, rate)) return false;
    const at = (startMs + i * dt - c.startMs) / dt;
    const m = Math.round(at);
    if (m < 0 || Math.abs(at - m) > 0.05) return false;
    if (m >= c.samples.length && i) return false;
    const n = Math.min(samples.length - i, c.samples.length - m);
    for (let j = 0; j < n; j++) if (c.samples[m + j] !== samples[i + j]) return false;
    i += Math.max(0, n);
  }
  return true;
}

/// The filter's state just before a sample at t, going on over the samples
/// of `chunks`: {startMs, rate, samples, from, z}, `from` and `z` being the
/// state (or null) before and after each.  Null where they don't lead up to t.
export function stateBefore(chunks, filter, t, rate) {
  const dt = 1000 / rate;
  const c = chunks[insertIndex(chunks, t - dt / 2) - 1];
  if (!c?.z || !sameRate(c.rate, rate)) return null;
  const m = Math.ceil((t - c.startMs) / dt - 0.5);
  let st = null;
  if (m >= c.samples.length) {
    if (Math.abs(t - (endOf(c) + dt)) > dt / 2) return null; // a gap
    st = { ...c.z };
  } else if (m > 0) {
    const run = new FilterRun(filter);
    if (c.from) run.setState(c.from);
    run.run(c.startMs, c.rate, c.samples, 0, m);
    st = run.state();
  }
  if (st) st.nextMs = t;
  return st;
}

/// The level-0 column duration for a window drawn at up to `pixels` device
/// pixels: the largest power-of-two fraction (or multiple) of a second that
/// gives at least one column per pixel
export function columnMs(windowMs, pixels) {
  const target = windowMs / Math.max(1, pixels);
  return 1000 * 2 ** Math.floor(Math.log2(target / 1000));
}

/// One level of the envelope: a ring of columns, each the min, max, count
/// and sum of the samples in it (also a helicorder's, helicorder.js)
export class Level {
  constructor(colMs, cap) {
    this.colMs = colMs;
    this.cap = cap;
    this.k = new Float64Array(cap).fill(NaN); // absolute column in each slot
    this.min = new Float32Array(cap);
    this.max = new Float32Array(cap);
    this.n = new Uint32Array(cap);
    this.sum = new Float64Array(cap);
    this.lastK = -Infinity;
  }

  slot(k) {
    return ((k % this.cap) + this.cap) % this.cap;
  }

  /// The slot holding column k, or -1
  find(k) {
    const s = this.slot(k);
    return this.k[s] === k ? s : -1;
  }

  /// The slot for column k, emptied when it held an older column; -1 when
  /// k is older than the ring
  claim(k) {
    if (k <= this.lastK - this.cap) return -1;
    if (k > this.lastK) this.lastK = k;
    const s = this.slot(k);
    if (this.k[s] !== k) {
      this.k[s] = k;
      this.min[s] = Infinity;
      this.max[s] = -Infinity;
      this.n[s] = 0;
      this.sum[s] = 0;
    }
    return s;
  }
}

/// Samples of one stream, with their envelope.  With a filter (filter.js)
/// each chunk also holds its samples filtered (`out`) and the filter's state
/// at its end (`z`), and the envelope, the raw points and valueAt are of the
/// filtered samples; `samples` stays as recorded.  A chunk where the filter
/// starts again (`fresh`: the stream's first, after a gap or a new rate)
/// rings for a while; `transients` says where.
///
/// `overlap` holds samples covering times already held, as a TraceData of its
/// own, whose `overlap` holds those covering its times in turn: the layers.
/// Everything else here is of the first samples held alone.
export class TraceData {
  /// keepMs: how much time to hold (1.5 x the window); colMs: from columnMs;
  /// filter: from parseFilter, or null
  /// under, for a layer: the TraceData whose times it covers, and its depth
  constructor(keepMs, colMs, filter = null, under = null, depth = 0) {
    this.keepMs = keepMs;
    this.under = under;
    this.depth = depth;
    this.overlap = null;
    this.added = []; // what the last append held that was not held before: [{startMs, rate, samples}]
    this.chunks = []; // {startMs, rate, samples, endMs, out, from, z, fresh}, by startMs
    this.rate = 0; // of the latest chunk
    this.latestMs = -Infinity; // end of the latest sample
    this.filter = filter;
    this.trimmedZone = null; // [t0, t1]: a fresh start's ringing, its chunk trimmed
    this.zones = null; // transients(), cached
    this.build(colMs);
  }

  /// Whether a filter is set that can't apply at the stream's rate (its
  /// corners too high for it): the samples are shown unfiltered
  get unfiltered() {
    return !!this.filter && this.rate > 0 && !filterApplies(this.filter, this.rate);
  }

  /// The layers of overlapping samples, the earliest received first
  overlaps() {
    const out = [];
    for (let o = this.overlap; o; o = o.overlap) out.push(o);
    return out;
  }

  /// Filter the samples held anew (null: none), and rebuild the envelope
  setFilter(filter) {
    for (const d of [this, ...this.overlaps()]) {
      d.filter = filter;
      d.trimmedZone = null;
      for (let i = 0; i < d.chunks.length; i++) d.filterChunk(i);
    }
    this.rebuild(this.colMs);
  }

  /// Whether chunk b follows chunk a with no gap, at the same rate
  static joined(a, b) {
    if (!a || !b || !sameRate(a.rate, b.rate)) return false;
    const dt = 1000 / a.rate;
    return Math.abs(b.startMs - (a.endMs + dt)) <= dt / 2;
  }

  /// Filter chunk i, going on from the chunk before when it joins it.  In a
  /// layer, one that joins none goes on from the samples underneath, so that
  /// the same samples come out the same and only a difference shows.
  filterChunk(i) {
    const c = this.chunks[i];
    this.zones = null;
    if (!this.filter) {
      c.out = null;
      c.from = null;
      c.z = null;
      c.fresh = false;
      return;
    }
    const run = new FilterRun(this.filter);
    const prev = this.chunks[i - 1];
    // the run compares with the rate it was designed at, not the last chunk's
    const goesOn = !!prev?.z && TraceData.joined(prev, c) && sameRate(c.rate, prev.z.rate);
    c.from = goesOn ? prev.z : this.under && stateBefore(this.under.chunks, this.filter, c.startMs, c.rate);
    if (c.from) run.setState(c.from);
    c.out = run.run(c.startMs, c.rate, c.samples);
    c.z = run.state();
    c.fresh = !c.from;
  }

  /// Where the filter rings after starting again: [[t0, t1], ...] in time
  /// order, each from a fresh chunk's first sample for settleMs (none
  /// without a filter, or where it can't apply)
  transients() {
    if (this.zones) return this.zones;
    const out = [];
    if (this.filter) {
      if (this.trimmedZone) out.push(this.trimmedZone);
      for (const c of this.chunks) {
        const d = c.fresh ? settleMs(this.filter, c.rate) : 0;
        if (d) out.push([c.startMs, c.startMs + d]);
      }
    }
    this.zones = out;
    return out;
  }

  build(colMs) {
    this.colMs = colMs;
    this.levels = [];
    for (let L = 0; L < LEVELS; L++) {
      const w = colMs * 2 ** L;
      this.levels.push(new Level(w, Math.ceil(this.keepMs / w) + 4));
    }
  }

  /// Rebuild the envelope at another column duration, from the samples held
  rebuild(colMs) {
    this.build(colMs);
    for (const c of this.chunks) this.envelopeAdd(c);
    this.overlap?.rebuild(colMs);
  }

  /// Hold another span of time (a Time range change): drop what is now too
  /// old, and rebuild the envelope at `colMs` with rings sized to keepMs
  setKeep(keepMs, colMs) {
    for (const d of [this, ...this.overlaps()]) d.keepMs = keepMs;
    this.trim();
    this.rebuild(colMs);
  }

  /// Add a record's samples: those at times not held yet here, those that
  /// overlap samples held (a clock step, another source of the stream, or a
  /// record sent again) in the layer over them, `overlap`.  A layer skips what
  /// it already holds with the same values, so records sent again and again
  /// are kept once.  With a filter, a record joining samples held after it
  /// (history filling in before live data) changes their filtered values:
  /// they are filtered again and the whole envelope rebuilt, and append
  /// returns true.  `added` then has the samples at times not held before.
  /// `again`: the viewer asked for data it holds once more, so the very samples
  /// held are skipped, not kept as overlapping
  append(startMs, rate, samples, again = false) {
    this.added = [];
    if (!(rate > 0) || !samples.length) return false;
    const rebuilt = this.place(startMs, rate, samples, again);
    if (rebuilt) this.rebuild(this.colMs);
    if (!this.under) this.trim();
    return rebuilt;
  }

  /// append, without trimming or rebuilding: whether to rebuild
  place(startMs, rate, samples, again = false) {
    const dt = 1000 / rate;
    const pieces = coveredPieces(this.chunks, startMs, rate, samples);
    let rebuilt = false;
    for (const p of pieces) {
      if (p.covered) continue;
      const piece = { startMs: startMs + p.from * dt, rate, samples: samples.subarray(p.from, p.to) };
      if (!this.under) this.added.push(piece);
      if (this.insert(piece.startMs, rate, piece.samples)) rebuilt = true;
    }
    for (const p of pieces) {
      if (!p.covered || this.depth >= MAX_OVERLAPS) continue;
      const t = startMs + p.from * dt;
      const y = samples.subarray(p.from, p.to);
      if ((this.under || again) && holdsSame(this.chunks, t, rate, y)) continue;
      this.overlap ||= new TraceData(this.keepMs, this.colMs, this.filter, this.under || this, this.depth + 1);
      if (this.overlap.place(t, rate, y)) rebuilt = true;
    }
    return rebuilt;
  }

  /// Hold samples at times not held yet.  True when samples held after them
  /// were filtered again: the envelope is to be rebuilt
  insert(startMs, rate, samples) {
    const chunk = { startMs, rate, samples, endMs: startMs + (samples.length - 1) * (1000 / rate) };
    const at = this.insertAt(startMs);
    this.chunks.splice(at, 0, chunk);
    if (chunk.endMs > this.latestMs) {
      this.latestMs = chunk.endMs;
      this.rate = rate;
    }
    let rebuilt = false;
    if (this.filter) {
      this.filterChunk(at);
      // the chunks it joins after it: filtered again, from it on
      for (let i = at + 1; i < this.chunks.length && TraceData.joined(this.chunks[i - 1], this.chunks[i]); i++) {
        this.filterChunk(i);
        rebuilt = true;
      }
      // and the layers over them, which go on from them
      if (rebuilt && !this.under) {
        for (const o of this.overlaps()) {
          for (let i = 0; i < o.chunks.length; i++) if (o.chunks[i].endMs >= startMs) o.filterChunk(i);
        }
      }
    }
    if (!rebuilt) this.envelopeAdd(chunk);
    return rebuilt;
  }

  /// Index at which a chunk starting at t goes
  insertAt(t) {
    return insertIndex(this.chunks, t);
  }

  /// Drop chunks wholly older than keepMs before the latest data, a layer's
  /// with those of the samples underneath
  trim(latestMs = this.latestMs) {
    if (this.overlap) {
      this.overlap.trim(latestMs);
      if (!this.overlap.chunks.length) this.overlap = this.overlap.overlap;
      for (let o = this.overlap, d = this.depth + 1; o; o = o.overlap) o.depth = d++;
    }
    const before = latestMs - this.keepMs;
    let n = 0;
    while (n < this.chunks.length && this.chunks[n].endMs < before) n++;
    if (!n) return;
    // a fresh start trimmed may still ring over the chunks kept
    for (let i = 0; i < n; i++) {
      const c = this.chunks[i];
      const d = c.fresh && this.filter ? settleMs(this.filter, c.rate) : 0;
      if (d) this.trimmedZone = [c.startMs, c.startMs + d];
    }
    if (this.trimmedZone && this.trimmedZone[1] < before) this.trimmedZone = null;
    this.chunks.splice(0, n);
    this.zones = null;
  }

  /// Add a chunk to level 0, then update the merged levels above it
  envelopeAdd(c) {
    const base = this.levels[0];
    const w = base.colMs;
    const dt = 1000 / c.rate;
    const y = c.out || c.samples;
    let kLo = Infinity;
    let kHi = -Infinity;
    // runs of samples in one column
    let k = Math.floor(c.startMs / w);
    let mn = Infinity;
    let mx = -Infinity;
    let n = 0;
    let sum = 0;
    const flush = () => {
      const s = base.claim(k);
      if (s < 0) return;
      if (mn < base.min[s]) base.min[s] = mn;
      if (mx > base.max[s]) base.max[s] = mx;
      base.n[s] += n;
      base.sum[s] += sum;
      if (k < kLo) kLo = k;
      if (k > kHi) kHi = k;
    };
    for (let i = 0; i < y.length; i++) {
      const ki = Math.floor((c.startMs + i * dt) / w);
      if (ki !== k) {
        if (n) flush();
        k = ki;
        mn = Infinity;
        mx = -Infinity;
        n = 0;
        sum = 0;
      }
      const v = y[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      n++;
      sum += v;
    }
    if (n) flush();
    // merged levels: recompute each parent of a changed column
    for (let L = 1; L < LEVELS && kLo <= kHi; L++) {
      const below = this.levels[L - 1];
      const lv = this.levels[L];
      kLo = Math.floor(kLo / 2);
      kHi = Math.floor(kHi / 2);
      for (let k = kLo; k <= kHi; k++) {
        const s = lv.claim(k);
        if (s < 0) continue;
        let mn = Infinity;
        let mx = -Infinity;
        let n = 0;
        let sum = 0;
        for (const ck of [2 * k, 2 * k + 1]) {
          const cs = below.find(ck);
          if (cs < 0 || below.n[cs] === 0) continue;
          if (below.min[cs] < mn) mn = below.min[cs];
          if (below.max[cs] > mx) mx = below.max[cs];
          n += below.n[cs];
          sum += below.sum[cs];
        }
        lv.min[s] = mn;
        lv.max[s] = mx;
        lv.n[s] = n;
        lv.sum[s] = sum;
      }
    }
  }

  /// The envelope over [t0, t1] with at least one column per `msPerPx`
  /// (when the samples are that dense), into `out`, a Points.  Uses the
  /// coarsest level whose columns are no wider than msPerPx, or the raw
  /// samples when even level 0 is too coarse (zoomed in).
  points(t0, t1, msPerPx, out) {
    out.clear();
    let L = -1;
    for (let l = LEVELS - 1; l >= 0; l--) {
      if (this.levels[l].colMs <= msPerPx) {
        L = l;
        break;
      }
    }
    const dt = this.rate > 0 ? 1000 / this.rate : 0;
    if (L < 0) {
      this.rawPoints(t0, t1, out);
      out.gapMs = 1.5 * dt;
      return out;
    }
    const lv = this.levels[L];
    const w = lv.colMs;
    const kA = Math.max(Math.floor(t0 / w), lv.lastK - lv.cap + 1);
    const kB = Math.min(Math.floor(t1 / w), lv.lastK);
    for (let k = kA; k <= kB; k++) {
      const s = lv.find(k);
      if (s < 0 || lv.n[s] === 0) continue;
      out.push((k + 0.5) * w, lv.min[s], lv.max[s], lv.n[s], lv.sum[s]);
    }
    // a gap is more than one empty column, or more than a sample interval
    out.gapMs = Math.max(2 * w, 1.5 * dt) + 1e-6;
    return out;
  }

  /// Samples within [t0, t1] (and one either side, so lines reach the edges)
  rawPoints(t0, t1, out) {
    const c = this.chunks;
    let i = Math.max(0, this.insertAt(t0) - 1);
    for (; i < c.length && c[i].startMs <= t1; i++) {
      const { startMs } = c[i];
      const samples = c[i].out || c[i].samples;
      const dt = 1000 / c[i].rate;
      if (c[i].endMs < t0 - dt) continue;
      const a = Math.max(0, Math.floor((t0 - startMs) / dt) - 1);
      const b = Math.min(samples.length - 1, Math.ceil((t1 - startMs) / dt) + 1);
      for (let m = a; m <= b; m++) {
        const v = samples[m];
        out.push(startMs + m * dt, v, v, 1, v);
      }
    }
  }

  /// The sample nearest t, or null when none is within a sample interval:
  /// {t, value}
  valueAt(t) {
    const c = this.chunks;
    const i = this.insertAt(t);
    let best = null;
    for (const ch of [c[i - 1], c[i]]) {
      if (!ch) continue;
      const dt = 1000 / ch.rate;
      const m = Math.min(ch.samples.length - 1, Math.max(0, Math.round((t - ch.startMs) / dt)));
      const ts = ch.startMs + m * dt;
      if (Math.abs(ts - t) <= dt && (!best || Math.abs(ts - t) < Math.abs(best.t - t))) {
        best = { t: ts, value: (ch.out || ch.samples)[m] };
      }
    }
    return best;
  }

  /// The samples held, in time order, as recorded (unfiltered):
  /// [{startMs, rate, samples}]
  segments() {
    return this.chunks;
  }
}

/// Envelope points: column centre times, min, max, and the count and sum
/// of the samples, for the mean
export class Points {
  constructor() {
    this.size = 0;
    this.grow(1024);
    this.gapMs = Infinity;
  }

  grow(cap) {
    const copy = (Ctor, old) => {
      const a = new Ctor(cap);
      if (old) a.set(old.subarray(0, this.size));
      return a;
    };
    this.t = copy(Float64Array, this.t);
    this.lo = copy(Float64Array, this.lo);
    this.hi = copy(Float64Array, this.hi);
    this.n = copy(Float64Array, this.n);
    this.sum = copy(Float64Array, this.sum);
    this.cap = cap;
  }

  clear() {
    this.size = 0;
  }

  push(t, lo, hi, n, sum) {
    if (this.size === this.cap) this.grow(this.cap * 2);
    const i = this.size++;
    this.t[i] = t;
    this.lo[i] = lo;
    this.hi[i] = hi;
    this.n[i] = n;
    this.sum[i] = sum;
  }

  /// Mean of the samples, or null with none
  mean() {
    let n = 0;
    let sum = 0;
    for (let i = 0; i < this.size; i++) {
      n += this.n[i];
      sum += this.sum[i];
    }
    return n ? sum / n : null;
  }

  /// The least-squares line through the samples, taking each column's
  /// samples at its centre time: {t0, a, b}, the value at t being
  /// a + b * (t - t0), with t0 the samples' mean time; null with none
  trend() {
    // times from the first point's, for precision with epoch milliseconds
    const base = this.t[0];
    let n = 0;
    let st = 0;
    let sy = 0;
    for (let i = 0; i < this.size; i++) {
      n += this.n[i];
      st += this.n[i] * (this.t[i] - base);
      sy += this.sum[i];
    }
    if (!n) return null;
    const tm = st / n;
    const a = sy / n;
    let stt = 0;
    let sty = 0;
    for (let i = 0; i < this.size; i++) {
      const dt = this.t[i] - base - tm;
      stt += this.n[i] * dt * dt;
      sty += dt * (this.sum[i] - this.n[i] * a);
    }
    return { t0: base + tm, a, b: stt > 0 ? sty / stt : 0 };
  }
}
