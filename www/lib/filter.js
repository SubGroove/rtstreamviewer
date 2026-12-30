// Waveform filters for the real time stream viewer: causal Butterworth high-pass,
// low-pass and band-pass filters, run record by record over a stream.
//
// Each filter is 4th order, a cascade of two biquads (bilinear transform,
// corners prewarped, so -3 dB falls exactly at each corner); a band-pass is
// a high-pass followed by a low-pass.  Causal, since live data cannot be
// looked ahead of.  A run of samples starts in the steady state for its
// first sample, as if that value had been held forever, so a high-pass does
// not ring from the stream's DC offset.
//
// Filters are named by ids, used in URLs: hpF, lpF or bpF1-F2, F in Hz.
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

/// The filters offered: [{id, label, title}], the first none
export const FILTERS = [
  { id: "", label: "None", title: "The data as recorded" },
  { id: "hp0.1", label: "HP 0.1 Hz", title: "High-pass 0.1 Hz: removes drift and the longest periods" },
  { id: "hp1", label: "HP 1 Hz", title: "High-pass 1 Hz: above the ocean microseisms" },
  { id: "lp0.1", label: "LP 0.1 Hz", title: "Low-pass 0.1 Hz: long periods only" },
  { id: "bp0.02-0.1", label: "BP 0.02–0.1 Hz", title: "Band-pass 0.02–0.1 Hz (10–50 s): surface waves of distant earthquakes" },
  { id: "bp0.5-2", label: "BP 0.5–2 Hz", title: "Band-pass 0.5–2 Hz: teleseismic P waves" },
  { id: "bp1-10", label: "BP 1–10 Hz", title: "Band-pass 1–10 Hz: local and regional earthquakes" },
];

const MAX_CORNER = 0.45; // of the sample rate: a corner at or above it is left out
// After a fresh start a step's transient falls below 3 % of its peak within
// about 2 periods of the lowest corner (2.4 for a band-pass to 1 %)
const SETTLE_PERIODS = 2;
const Q4 = [1 / (2 * Math.cos(Math.PI / 8)), 1 / (2 * Math.cos((3 * Math.PI) / 8))]; // 4th-order Butterworth

const NUM = String.raw`(\d+(?:\.\d*)?|\.\d+)`;
const ONE = new RegExp(`^(hp|lp)${NUM}$`);
const BAND = new RegExp(`^bp${NUM}-${NUM}$`);

/// A filter from its id: {id, kind ("hp", "lp" or "bp"), lo, hi} (lo for
/// hp, hi for lp, both for bp, in Hz), its id written canonically; null for
/// none or an id that isn't one
export function parseFilter(text) {
  const s = String(text ?? "").trim().toLowerCase();
  let m = ONE.exec(s);
  if (m) {
    const f = Number(m[2]);
    if (!(f > 0)) return null;
    return m[1] === "hp" ? { id: `hp${f}`, kind: "hp", lo: f, hi: null } : { id: `lp${f}`, kind: "lp", lo: null, hi: f };
  }
  m = BAND.exec(s);
  if (m) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    if (!(lo > 0) || !(hi > lo)) return null;
    return { id: `bp${lo}-${hi}`, kind: "bp", lo, hi };
  }
  return null;
}

/// A filter from the range it passes, lo to hi in Hz, null for no limit on
/// that side; null (none) with neither
export function rangeFilter(lo, hi) {
  if (lo === null && hi === null) return null;
  return parseFilter(hi === null ? `hp${lo}` : lo === null ? `lp${hi}` : `bp${lo}-${hi}`);
}

const STEPS = [10, 12, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90]; // of a decade, in tenths
const SCALE_BOTTOM = 0.01; // Hz

/// The frequencies a slider offers as corners when the highest sample rate
/// is `rate`: round ones, about evenly spaced in log, from 0.01 Hz (from two
/// decades below the Nyquist frequency when that is lower) to the last that
/// can apply at the rate
export function filterStops(rate) {
  const top = MAX_CORNER * Math.max(rate, 1e-3);
  const bottom = Math.min(SCALE_BOTTOM, Math.max(rate, 1e-3) / 200);
  const stops = [];
  for (let e = Math.floor(Math.log10(bottom)) - 2; ; e++) {
    for (const m of STEPS) {
      const f = Number(`${m}e${e}`); // parsed, so exactly the decimal
      if (f >= top) return stops;
      if (f >= bottom) stops.push(f);
    }
  }
}

/// Where a filter's corners are on a slider of these stops: [min, max], 1 to
/// stops.length for a stop (the nearest to a corner that is not one), 0 for
/// no low corner and stops.length + 1 for no high one
export function stopsOf(spec, stops) {
  const nearest = (f) => {
    let best = 0;
    for (let i = 1; i < stops.length; i++) {
      if (Math.abs(Math.log(stops[i] / f)) < Math.abs(Math.log(stops[best] / f))) best = i;
    }
    return best + 1;
  };
  return [spec?.lo ? nearest(spec.lo) : 0, spec?.hi ? nearest(spec.hi) : stops.length + 1];
}

/// A filter's description, for a tooltip
export function filterTitle(spec) {
  if (!spec) return FILTERS[0].title;
  const preset = FILTERS.find((f) => f.id === spec.id);
  if (preset) return preset.title;
  if (spec.kind === "hp") return `High-pass ${spec.lo} Hz`;
  if (spec.kind === "lp") return `Low-pass ${spec.hi} Hz`;
  return `Band-pass ${spec.lo}–${spec.hi} Hz`;
}

/// Whether two sample rates are the same but for how a datalogger rounds or
/// measures them: within 1 part in 10,000, as libmseed has it
export const sameRate = (a, b) => Math.abs(1 - a / b) < 1e-4;

/// One biquad, [b0, b1, b2, a1, a2] normalized by a0 (RBJ's forms)
function biquad(kind, f, rate, q) {
  const w = (2 * Math.PI * f) / rate;
  const c = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b = kind === "lp" ? [(1 - c) / 2, 1 - c, (1 - c) / 2] : [(1 + c) / 2, -(1 + c), (1 + c) / 2];
  return [b[0] / a0, b[1] / a0, b[2] / a0, (-2 * c) / a0, (1 - alpha) / a0];
}

/// Whether a corner (Hz, or null) can apply at a sample rate
const fitsRate = (f, rate) => f !== null && f < MAX_CORNER * rate;

/// Whether any part of a filter can apply at a sample rate: a band-pass with
/// its low corner too high would pass nothing useful
export const filterApplies = (spec, rate) => !!spec && rate > 0 && fitsRate(spec.kind === "lp" ? spec.hi : spec.lo, rate);

const MAX_DESIGNS = 256; // kept: a rate measured anew for each record makes many
const designs = new Map(); // "id@rate" -> sections

/// A filter's sections at a sample rate: a Float64Array of [b0, b1, b2,
/// a1, a2] rows, or null when no part of it can apply (every corner at or
/// above MAX_CORNER of the rate).  A band-pass whose high corner is too
/// high is a high-pass.
export function design(spec, rate) {
  if (!filterApplies(spec, rate)) return null;
  const key = `${spec.id}@${rate}`;
  if (designs.has(key)) return designs.get(key);
  const rows = [];
  const fits = (f) => fitsRate(f, rate);
  if (fits(spec.lo)) for (const q of Q4) rows.push(...biquad("hp", spec.lo, rate, q));
  if (fits(spec.hi)) for (const q of Q4) rows.push(...biquad("lp", spec.hi, rate, q));
  const sos = Float64Array.from(rows);
  if (designs.size >= MAX_DESIGNS) designs.clear();
  designs.set(key, sos);
  return sos;
}

/// How long a run's start rings, in ms: SETTLE_PERIODS periods of the
/// filter's lowest corner that applies at the rate; 0 when none applies
export function settleMs(spec, rate) {
  if (!filterApplies(spec, rate)) return 0;
  const f = fitsRate(spec.lo, rate) ? spec.lo : spec.hi;
  return (SETTLE_PERIODS * 1000) / f;
}

/// Filter state for a constant input x held forever (direct form II
/// transposed, two values per section)
function steady(sos, x) {
  const z = new Float64Array((sos.length / 5) * 2);
  for (let s = 0, o = 0; o < sos.length; s += 2, o += 5) {
    const [b0, b1, b2, a1, a2] = sos.subarray(o, o + 5);
    const y = ((b0 + b1 + b2) / (1 + a1 + a2)) * x;
    z[s + 1] = b2 * x - a2 * y;
    z[s] = b1 * x - a1 * y + z[s + 1];
    x = y;
  }
  return z;
}

/// A filter run over a stream's records in time order.  It goes on from
/// one record to the next when they join (the next starts a sample
/// interval after the last ended, at the same rate) and starts again,
/// in the steady state for its first sample, when they don't: at a gap, an
/// overlap or a new rate.  Where the filter can't apply at the rate, the
/// samples come out as they went in.
export class FilterRun {
  constructor(spec) {
    this.spec = spec;
    this.rate = 0;
    this.sos = null;
    this.z = null; // null: start again at the next sample
    this.nextMs = NaN; // where the next sample would be
  }

  /// Whether the filter applies at the latest rate
  get applicable() {
    return this.sos !== null;
  }

  /// Samples [from, to) of a record, filtered: a Float32Array
  run(startMs, rate, samples, from = 0, to = samples.length) {
    const n = Math.max(0, to - from);
    const out = new Float32Array(n);
    if (!n) return out;
    const dt = 1000 / rate;
    if (!sameRate(rate, this.rate)) {
      this.rate = rate;
      this.sos = design(this.spec, rate);
      this.z = null;
    }
    const t = startMs + from * dt;
    if (!(Math.abs(t - this.nextMs) <= dt / 2)) this.z = null;
    this.nextMs = startMs + to * dt;
    const sos = this.sos;
    if (!sos) {
      for (let i = 0; i < n; i++) out[i] = samples[from + i];
      return out;
    }
    if (!this.z) this.z = steady(sos, samples[from]);
    const z = this.z;
    const m = sos.length;
    for (let i = 0; i < n; i++) {
      let x = samples[from + i];
      for (let o = 0, s = 0; o < m; o += 5, s += 2) {
        const y = sos[o] * x + z[s];
        z[s] = sos[o + 1] * x - sos[o + 3] * y + z[s + 1];
        z[s + 1] = sos[o + 2] * x - sos[o + 4] * y;
        x = y;
      }
      out[i] = x;
    }
    return out;
  }

  /// Where the run is, to go on from later (setState)
  state() {
    return { rate: this.rate, sos: this.sos, z: this.z && this.z.slice(), nextMs: this.nextMs };
  }

  setState(st) {
    this.rate = st.rate;
    this.sos = st.sos;
    this.z = st.z && st.z.slice();
    this.nextMs = st.nextMs;
  }
}
