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

const SPECTRO_COLUMNS = 800; // at most about this many columns per window
const DB_OFFSET = 200; // stored dB: (dB + DB_OFFSET) * DB_SCALE, 0 marks no data
const DB_SCALE = 50;
const HIST_LO = -100; // colour-range histogram, 1 dB bins
const HIST_BINS = 400;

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

/// In-place radix-2 FFT of re/im (length a power of two)
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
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
    this.re = new Float64Array(this.n);
    this.im = new Float64Array(this.n);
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
    if (sr !== this.sr) this.init(sr);
    const start = seg.startMs / 1000;
    let y = seg.samples;
    if (!(Math.abs(start - this.runEnd) <= 0.5 / sr)) {
      this.len = 0;
      this.skip = 0;
      this.runStart = start;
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
    const { n, re, im, buf } = this;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += buf[i];
    mean /= n;
    for (let i = 0; i < n; i++) {
      re[i] = (buf[i] - mean) * this.window[i];
      im[i] = 0;
    }
    fft(re, im);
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
