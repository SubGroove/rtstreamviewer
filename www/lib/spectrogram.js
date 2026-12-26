// Spectrograms for the real time stream viewer: columns computed as data arrives,
// kept as an image, so drawing is a scaled copy and never an FFT.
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

import { sameRate } from "./filter.js";

const SPECTRO_COLUMNS = 800; // at most about this many columns per window
const DB_OFFSET = 200; // stored dB: (dB + DB_OFFSET) * DB_SCALE, 0 marks no data
const DB_SCALE = 50;
const HIST_LO = -100; // colour-range histogram, 1 dB bins
const HIST_BINS = 400;
const SLICE_MS = 10; // tapes are filled for this long between frames

/// Viridis, interpolated from its published colours at ninths of the range
const VIRIDIS = (() => {
  const anchors = ["440154", "482878", "3e4989", "31688e", "26828e", "1f9e89", "35b779", "6ece58", "fde725"].map(
    (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)),
  );
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (anchors.length - 1);
    const a = Math.min(anchors.length - 2, Math.floor(x));
    const f = x - a;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(anchors[a][c] * (1 - f) + anchors[a + 1][c] * f);
  }
  return lut;
})();

const newCanvas = (w, h) => {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};

/// Per FFT length: the bit-reversed order of its n / 2 points, and the cosine
/// and sine of 2 pi k / n for k below n / 2
const fftTables = new Map();

function fftTable(n) {
  let t = fftTables.get(n);
  if (t) return t;
  const m = n / 2;
  t = { rev: new Uint32Array(m), cos: new Float64Array(m), sin: new Float64Array(m) };
  for (let i = 0; i < m; i++) {
    if (i) t.rev[i] = (t.rev[i >> 1] >> 1) | (i & 1 ? m >> 1 : 0);
    t.cos[i] = Math.cos((2 * Math.PI * i) / n);
    t.sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  fftTables.set(n, t);
  return t;
}

/// FFT of the real samples x (length n, a power of two, at least 4) into
/// re/im, bins 0 to n / 2 (length n / 2 + 1).  The even and odd samples are
/// transformed together, as the real and imaginary parts of n / 2 points,
/// and then told apart by their symmetry.
export function realFft(x, re, im) {
  const n = x.length;
  const m = n / 2;
  const { rev, cos, sin } = fftTable(n);
  for (let i = 0; i < m; i++) {
    const j = 2 * rev[i];
    re[i] = x[j];
    im[i] = x[j + 1];
  }
  for (let half = 1; half < m; half <<= 1) {
    const stride = m / half; // of the table: 2 pi k / (2 half)
    for (let k = 0; k < half; k++) {
      const c = cos[k * stride];
      const s = sin[k * stride];
      for (let a = k; a < m; a += 2 * half) {
        const b = a + half;
        const tr = re[b] * c + im[b] * s;
        const ti = im[b] * c - re[b] * s;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  const r0 = re[0];
  const i0 = im[0];
  re[0] = r0 + i0;
  im[0] = 0;
  re[m] = r0 - i0;
  im[m] = 0;
  for (let k = 1; k <= m / 2; k++) {
    const q = m - k;
    const er = (re[k] + re[q]) / 2; // of the even samples
    const ei = (im[k] - im[q]) / 2;
    const or = (im[k] + im[q]) / 2; // of the odd
    const oi = (re[q] - re[k]) / 2;
    const tr = or * cos[k] + oi * sin[k];
    const ti = oi * cos[k] - or * sin[k];
    re[k] = er + tr;
    im[k] = ei + ti;
    re[q] = er - tr;
    im[q] = ti - ei;
  }
}

/// Spectrogram columns of one trace, computed as data arrives.  Columns sit
/// on a time grid (column k is centred at k * hop seconds) in a ring that
/// holds a little more than the window; their colours are kept in an
/// offscreen canvas, so drawing is a copy and never an FFT.
export class SpectrogramTape {
  /// windowMs: the window shown; step: the least time between columns, as a
  /// fraction of the FFT's length
  constructor(windowMs, step = 1 / 2) {
    this.duration = windowMs / 1000;
    this.step = step;
    this.sr = 0; // sizes are set by the first segment
  }

  init(sr) {
    const span = sr * this.duration;
    this.sr = sr;
    this.n = Math.min(1024, Math.max(64, 2 ** Math.round(Math.log2(Math.max(1, span / 100)))));
    this.hop = Math.max(Math.ceil(this.n * this.step), Math.ceil(span / SPECTRO_COLUMNS));
    this.hopSec = this.hop / sr;
    this.bins = this.n / 2 + 1;
    this.cap = Math.ceil((1.5 * this.duration) / this.hopSec) + 2;
    this.window = new Float64Array(this.n);
    let sumSq = 0;
    for (let i = 0; i < this.n; i++) {
      this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.n - 1)));
      sumSq += this.window[i] ** 2;
    }
    this.norm = 2 / (sr * sumSq); // one-sided power spectral density
    this.x = new Float64Array(this.n);
    this.re = new Float64Array(this.bins);
    this.im = new Float64Array(this.bins);
    this.db = new Uint16Array(this.cap * this.bins);
    this.slotK = new Float64Array(this.cap).fill(NaN);
    this.hist = new Uint32Array(HIST_BINS);
    this.lastK = -Infinity;
    this.lo = null; // colour range, dB
    this.hi = null;
    this.canvas = newCanvas(this.cap, this.bins);
    this.ctx = this.canvas.getContext("2d");
    this.column = this.ctx.createImageData(1, this.bins);
    this.buf = new Float64Array(this.n * 4);
    this.len = 0;
    this.skip = 0; // samples still to drop: a hop can be longer than the FFT
    this.runStart = 0; // time of buf[0], seconds
    this.runEnd = NaN; // time of the sample after the last fed, seconds
    this.unwrapped = null;
  }

  /// Add samples {startMs, rate, samples}: a continuation of the run, or a
  /// new run
  feed(seg) {
    const sr = seg.rate;
    if (!(sr > 0) || !seg.samples?.length) return;
    if (!sameRate(sr, this.sr)) this.init(sr);
    const start = seg.startMs / 1000;
    let y = seg.samples;
    if (!(Math.abs(start - this.runEnd) <= 0.5 / sr)) {
      this.len = 0;
      this.skip = 0;
      this.runStart = start;
    } else {
      // the records' times lead: a rate a little off would drift away from
      // them.  Not at every record, whose jitter could skip a column.
      const at = start + (this.skip - this.len) / this.sr;
      if (Math.abs(at - this.runStart) > this.hopSec / 4) this.runStart = at;
    }
    this.runEnd = start + y.length / sr;
    if (this.skip) {
      const drop = Math.min(this.skip, y.length);
      this.skip -= drop;
      y = y.subarray(drop);
    }
    if (this.len + y.length > this.buf.length) {
      const bigger = new Float64Array(Math.max(this.buf.length * 2, this.len + y.length));
      bigger.set(this.buf.subarray(0, this.len));
      this.buf = bigger;
    }
    this.buf.set(y, this.len);
    this.len += y.length;
    let added = false;
    while (this.len >= this.n) {
      const centre = this.runStart + (this.n - 1) / 2 / sr;
      this.addColumn(Math.round(centre / this.hopSec));
      const drop = Math.min(this.hop, this.len);
      this.buf.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.skip = this.hop - drop;
      this.runStart += this.hop / sr;
      added = true;
    }
    if (added) this.updateRange();
  }

  addColumn(k) {
    if (k <= this.lastK - this.cap) return; // older than the ring
    if (k > this.lastK) {
      // clear the slots skipped by a gap
      const from = Math.max(this.lastK + 1, k - this.cap + 1);
      for (let j = from; j < k; j++) this.clearSlot(j);
      this.lastK = k;
    }
    const slot = ((k % this.cap) + this.cap) % this.cap;
    this.clearSlot(k);
    const { n, x, re, im, buf } = this;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += buf[i];
    mean /= n;
    for (let i = 0; i < n; i++) x[i] = (buf[i] - mean) * this.window[i];
    realFft(x, re, im);
    const base = slot * this.bins;
    for (let b = 0; b < this.bins; b++) {
      const db = 10 * Math.log10((re[b] * re[b] + im[b] * im[b]) * this.norm + 1e-20);
      const q = Math.min(65535, Math.max(1, Math.round((db + DB_OFFSET) * DB_SCALE)));
      this.db[base + b] = q;
      this.hist[this.histBin(q)] += 1;
    }
    this.slotK[slot] = k;
    if (this.lo !== null) this.paintSlot(slot);
  }

  clearSlot(k) {
    const slot = ((k % this.cap) + this.cap) % this.cap;
    if (Number.isNaN(this.slotK[slot])) return;
    const base = slot * this.bins;
    for (let b = 0; b < this.bins; b++) {
      this.hist[this.histBin(this.db[base + b])] -= 1;
      this.db[base + b] = 0;
    }
    this.slotK[slot] = NaN;
    this.ctx.clearRect(slot, 0, 1, this.bins);
  }

  histBin(q) {
    const db = q / DB_SCALE - DB_OFFSET;
    return Math.min(HIST_BINS - 1, Math.max(0, Math.floor(db - HIST_LO)));
  }

  /// Colour range from the 5th and 99.5th percentiles of the ring; the
  /// ring is repainted only when the range moves by more than 3 dB
  updateRange() {
    let total = 0;
    for (const c of this.hist) total += c;
    if (!total) return;
    let lo = null;
    let hi = null;
    let acc = 0;
    for (let i = 0; i < HIST_BINS; i++) {
      acc += this.hist[i];
      if (lo === null && acc >= total * 0.05) lo = i + HIST_LO;
      if (acc >= total * 0.995) {
        hi = i + 1 + HIST_LO;
        break;
      }
    }
    if (hi - lo < 20) {
      const mid = (hi + lo) / 2;
      lo = mid - 10;
      hi = mid + 10;
    }
    if (this.lo === null || Math.abs(lo - this.lo) > 3 || Math.abs(hi - this.hi) > 3) {
      this.lo = lo;
      this.hi = hi;
      this.paintAll();
    }
  }

  colour(q, out, i) {
    const t = (q / DB_SCALE - DB_OFFSET - this.lo) / (this.hi - this.lo);
    const c = Math.min(255, Math.max(0, Math.round(t * 255))) * 3;
    out[i] = VIRIDIS[c];
    out[i + 1] = VIRIDIS[c + 1];
    out[i + 2] = VIRIDIS[c + 2];
    out[i + 3] = 255;
  }

  /// Paint one ring slot; the highest frequency is the top row
  paintSlot(slot) {
    const px = this.column.data;
    const base = slot * this.bins;
    for (let b = 0; b < this.bins; b++) this.colour(this.db[base + b], px, (this.bins - 1 - b) * 4);
    this.ctx.putImageData(this.column, slot, 0);
  }

  paintAll() {
    const img = this.ctx.createImageData(this.cap, this.bins);
    const px = img.data;
    for (let slot = 0; slot < this.cap; slot++) {
      if (Number.isNaN(this.slotK[slot])) continue;
      const base = slot * this.bins;
      for (let b = 0; b < this.bins; b++) {
        this.colour(this.db[base + b], px, ((this.bins - 1 - b) * this.cap + slot) * 4);
      }
    }
    this.ctx.putImageData(img, 0, 0);
  }

  /// Draw the columns within [t0, t1] (seconds) onto a width x height area
  draw(ctx, t0, t1, width, height) {
    if (!this.sr || this.lo === null || t1 <= t0) return;
    const kA = Math.max(Math.round(t0 / this.hopSec), this.lastK - this.cap + 1);
    const kB = Math.min(Math.round(t1 / this.hopSec), this.lastK);
    if (kA > kB) return;
    const x = (k) => (((k - 0.5) * this.hopSec - t0) / (t1 - t0)) * width;
    const count = kB - kA + 1;
    const slot = ((kA % this.cap) + this.cap) % this.cap;
    let src = this.canvas;
    let sx = slot;
    if (slot + count > this.cap) {
      // Where the ring wraps, copy both parts in order first: two scaled
      // draws would each be smoothed at their edges, leaving a seam
      if (!this.unwrapped) this.unwrapped = newCanvas(this.cap, this.bins);
      const u = this.unwrapped.getContext("2d");
      const first = this.cap - slot;
      u.clearRect(0, 0, this.cap, this.bins);
      u.drawImage(this.canvas, slot, 0, first, this.bins, 0, 0, first, this.bins);
      u.drawImage(this.canvas, 0, 0, count - first, this.bins, first, 0, count - first, this.bins);
      src = this.unwrapped;
      sx = 0;
    }
    ctx.drawImage(src, sx, 0, count, this.bins, x(kA), 0, x(kB + 1) - x(kA), height);
  }
}

/// Fills tapes from the samples held, a slice at a time between frames, so
/// that many of them never hold up the page: those in view first, then the
/// rest in the order added.  A tape being filled takes records arriving
/// meanwhile from the samples too: it must not be fed them as well.
export class TapeFiller {
  /// isVisible(key): whether a tape is in view, asked at every slice;
  /// onDone(key, tape): called when a tape has all the samples held
  constructor(isVisible, onDone) {
    this.isVisible = isVisible;
    this.onDone = onDone;
    this.jobs = new Map(); // key -> {tape, data, cursor}
    this.timer = 0;
  }

  /// Fill `tape` from `data`, a TraceData, in place of any other for `key`
  add(key, tape, data) {
    this.jobs.delete(key);
    this.jobs.set(key, { tape, data, cursor: -Infinity }); // cursor: start of the last chunk fed
    this.schedule();
  }

  has(key) {
    return this.jobs.has(key);
  }

  drop(key) {
    this.jobs.delete(key);
  }

  clear() {
    this.jobs.clear();
    clearTimeout(this.timer);
    this.timer = 0;
  }

  schedule() {
    if (this.timer || !this.jobs.size) return;
    this.timer = setTimeout(() => {
      this.timer = 0;
      this.step(SLICE_MS);
      this.schedule();
    });
  }

  /// The key to fill next: the first in view, or else the first
  next() {
    for (const key of this.jobs.keys()) if (this.isVisible(key)) return key;
    return this.jobs.keys().next().value;
  }

  /// Fill for about `budgetMs`, at least one chunk
  step(budgetMs) {
    const until = performance.now() + budgetMs;
    while (this.jobs.size) {
      const key = this.next();
      const job = this.jobs.get(key);
      const { tape, data } = job;
      // found by time: chunks come and go between slices
      for (let i = data.insertAt(job.cursor); i < data.chunks.length; i++) {
        const chunk = data.chunks[i];
        tape.feed(chunk);
        job.cursor = chunk.startMs;
        if (performance.now() >= until) return;
      }
      this.jobs.delete(key);
      this.onDone(key, tape);
      if (performance.now() >= until) return;
    }
  }
}
