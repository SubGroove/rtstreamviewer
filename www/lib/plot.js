// Canvas plotting for the real time stream viewer: traces that scroll with
// the clock, a shared time axis, optional spectrogram strips, a hover readout, and
// pan and zoom while paused.  A click on a trace, or a drag along it, selects
// a stretch of its time.
//
// Each trace is a row of fixed height: a narrow canvas for its amplitude
// labels, redrawn only when its scale or size changes, its name (a DOM
// element over the plot area's upper left), and the plot area: two canvases
// ("tiles") each a plot width wide and fixed in time, side by side, moved
// with CSS transforms as the view scrolls.  The view is drawn in whole
// device pixels; only the columns it uncovers (and any that new data
// touched) are drawn, from the TraceData envelope (trace.js), so pixels are
// never copied.  Between whole pixels the tiles glide by a fraction of a
// pixel (smooth), and the view may trail the clock by the data's latency
// (delay) so new data is in place before it scrolls into view.  Traces out
// of view hold no canvas memory.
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

import { Points, TraceData, columnMs } from "./trace.js";

const MARGIN_L = 64; // CSS px, amplitude labels
const MARGIN_R = 36; // CSS px, room for the page's buttons beside each trace
const AXIS_H = 32;
export const MIN_SPAN_MS = 1000;
const HOLD_MS = 350; // touch and hold for the readout
const CLICK_MS = 120e3; // a click selects this much time, centred on it
export const SELECT_MAX_MS = 36e5; // the most a drag selects
export const DOUBLE_MS = 300; // while paused a click waits this long: a double-click goes live
export const DRAG_PX = 5; // a press moving less than this is a click
export const SELECT_COLOR = "rgba(31, 111, 235, .16)"; // --heli-select
const MEAN_HOLD = 0.05; // mean kept while within this fraction of the scale
const FRESH_MS = 30000; // records ending this recently measure the delay
const LAG_MAX_MS = 60000; // the most the view trails the clock
const LAG_HALF_LIFE_MS = 60000; // of the measured delay, decaying
const LAG_SLEW = 0.05; // the delay shown changes by at most this per ms

/// The colours of a CSS list value such as `#1f4f8f, rgb(0 0 0 / .5)`:
/// split at the commas outside parentheses, trimmed; [] for none
export function colorList(text) {
  const out = [];
  let depth = 0;
  let item = "";
  for (const c of text || "") {
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    if (c === "," && !depth) {
      out.push(item);
      item = "";
    } else item += c;
  }
  out.push(item);
  return out.map((s) => s.trim()).filter(Boolean);
}

// colours, overridden by CSS custom properties on the container (or its
// ancestors) named --plot-<name>, as a page theme sets them; the traces'
// colours come from --trace-colors (a list: the trace palette), or
// --plot-trace without one
const COLORS = {
  trace: "#1f4f8f",
  frame: "#d9dee5",
  grid: "#eef1f5",
  text: "#1d232b",
  muted: "#5f6b7a",
  "phase-p": "#c62828",
  "phase-s": "#1a7f37",
  overlap: "#d6119b",
};

/// The value subtracted from a trace at time t: off is {t0, a, b} or null
const offAt = (off, t) => (off ? off.a + off.b * (t - off.t0) : 0);
const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const FONT = `11px ${FONT_FAMILY}`;
export const OVERLAP_ALPHA = 0.7; // of overlapping samples, over the trace: where both are, the two blend
export const OVERLAP_DOT = 4; // CSS px either side of an overlapping sample on its own, to be seen
const DIM_ALPHA = 0.35; // of a trace where a filter's fresh start rings

export const MARKER_HIT = 4; // CSS px either side of a phase mark for the hover text

/// Phase marks ([{ms, phase, text}]) sorted by time, or null when they are
/// the same as `old`
export function newMarks(old, marks) {
  const next = [...marks].sort((a, b) => a.ms - b.ms);
  const same = next.length === old.length &&
    next.every((m, i) => m.ms === old[i].ms && m.phase === old[i].phase && m.text === old[i].text);
  return same ? null : next;
}

/// The marks within `near` ms of t
export const marksNear = (marks, t, near) => marks.filter((m) => Math.abs(m.ms - t) <= near);

export const markColor = (colors, m) => colors[m.phase === "S" ? "phase-s" : "phase-p"];

/// Send a pointer's events to el until it lifts
export function capturePointer(el, e) {
  try {
    el.setPointerCapture(e.pointerId);
  } catch (_) {
    // a pointer the browser no longer tracks: go on without capture
  }
}

/// The factor a wheel event zooms by, below 1 to zoom in
export function wheelFactor(e) {
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
  return Math.exp(dy * 0.002);
}

// time-axis steps, ms
const STEPS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5,
  108e5, 216e5, 432e5, 864e5,
];

const pad = (n, w = 2) => String(n).padStart(w, "0");

/// The time between axis ticks for spanMs across widthPx CSS px: a step
/// leaving room for labels
export function timeStep(spanMs, widthPx) {
  const pxPerMs = widthPx / spanMs;
  const minPx = spanMs < 2000 ? 110 : 80;
  return STEPS.find((s) => s * pxPerMs >= minPx) || STEPS[STEPS.length - 1];
}

/// "YYYY-MM-DD HH:MM:SS.sss" UTC
export function formatTime(ms) {
  return new Date(Math.round(ms)).toISOString().replace("T", " ").slice(0, 23);
}

/// "YYYY-MM-DD HH:MM:SS.sss" in the browser's time zone
export function formatLocalTime(ms) {
  const d = new Date(Math.round(ms));
  return `${dayOf(ms, true)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/// "YYYY-MM-DD" of a time, local or UTC
export function dayOf(ms, local) {
  const d = new Date(Math.round(ms));
  if (!local) return d.toISOString().slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

let zoneFormat = null;

/// The browser's time zone's short name at a time, such as "MST" or "GMT+1"
export function zoneName(ms) {
  zoneFormat ??= new Intl.DateTimeFormat(undefined, { timeZoneName: "short" });
  return zoneFormat.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value || "";
}

/// "Local (ZONE)" at a time
export function localLabel(ms) {
  const z = zoneName(ms);
  return z ? `Local (${z})` : "Local";
}

/// Tick values for [lo, hi]: about `count` of them at 1, 2 or 5 x 10^n
export function niceTicks(lo, hi, count) {
  const range = hi - lo;
  if (!(range > 0)) return { step: 0, ticks: [] };
  const raw = range / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { step, ticks };
}

/// An amplitude label for a tick `step` apart from its neighbours: with an
/// exponent when large or small, unless that would hide the step (ticks close
/// together far from 0)
export function formatValue(v, step) {
  const size = Math.abs(v);
  if (v !== 0 && (size >= 1e5 || size < 1e-3)) {
    // the exponent form's decimals down to the step's first digit
    const need = step > 0 ? Math.floor(Math.log10(size)) - Math.floor(Math.log10(step)) : 0;
    if (need <= 2) return v.toExponential(Math.abs(step / v) < 0.1 ? 2 : 1);
    if (size < 1e5 || size >= 1e10) return v.toExponential(Math.min(need, 15));
  }
  const decimals = Math.max(0, -Math.floor(Math.log10(step || 1)));
  return v.toFixed(Math.min(decimals, 6));
}

/// A time-axis label for a tick `step` apart from its neighbours, local or UTC
export function tickLabel(ms, step, local = false) {
  const d = new Date(ms);
  const [h, m, s, f] = local
    ? [d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]
    : [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()];
  const hm = `${pad(h)}:${pad(m)}`;
  if (step >= 6e4) return hm;
  const hms = `${hm}:${pad(s)}`;
  return step >= 1000 ? hms : `${hms}.${pad(f, 3)}`;
}

/// The time selected by a press at tDown let go at tUp: CLICK_MS about
/// tDown for a click, otherwise the two in order, at most SELECT_MAX_MS
/// from the earlier.  [t0, t1]
export function selectionRange(tDown, tUp, dragged) {
  if (!dragged) return [tDown - CLICK_MS / 2, tDown + CLICK_MS / 2];
  const t0 = Math.min(tDown, tUp);
  return [t0, Math.min(Math.max(tDown, tUp), t0 + SELECT_MAX_MS)];
}

/// Draw a tape's spectrogram over [t0, t1] (ms) in a box (CSS px) with its
/// frame, and frequency labels to its left
export function drawSpectrogram(ctx, tape, colors, { x, y, w, h }, t0, t1) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.translate(x, y);
  ctx.imageSmoothingEnabled = true;
  tape?.draw(ctx, t0 / 1000, t1 / 1000, w, h);
  ctx.restore();
  ctx.strokeStyle = colors.frame;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  const nyq = tape?.sr ? tape.sr / 2 : 0;
  if (!nyq) return;
  ctx.font = FONT;
  ctx.fillStyle = colors.muted;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const f = niceTicks(0, nyq, h > 90 ? 4 : 2);
  for (const v of f.ticks) {
    const yy = Math.min(y + h - 5, Math.max(y + 5, y + h - (v / nyq) * h));
    ctx.fillText(formatValue(v, f.step), x - 6, yy);
  }
  ctx.save();
  ctx.translate(x - 54, y + h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center";
  ctx.fillText("Hz", 0, 0);
  ctx.restore();
}

/// Size a canvas's backing store to its CSS box; true when it changed
function fit(canvas, dpr) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const bw = Math.max(1, Math.round(w * dpr));
  const bh = Math.max(1, Math.round(h * dpr));
  if (canvas.width === bw && canvas.height === bh && canvas._w === w && canvas._h === h) return false;
  canvas.width = bw;
  canvas.height = bh;
  canvas._w = w;
  canvas._h = h;
  return true;
}

/// Traces for a set of streams, scrolling with the clock
///
/// options: {windowMs, keepMs, demean, detrend, shared, smooth, delay,
///           oneColor, filter (from parseFilter, or null), onLiveChange(live),
///           onSelect(key, t0, t1): a click or drag selected this time,
///           rangeLabel(t0, t1): the text for a selection being dragged}
export class Plot {
  constructor(container, options) {
    this.el = container;
    this.el.classList.add("plot");
    this.windowMs = options.windowMs;
    this.keepMs = options.keepMs ?? options.windowMs * 1.5;
    this.keepRatio = this.keepMs / this.windowMs;
    this.demean = !!options.demean;
    this.detrend = !!options.detrend;
    this.filter = options.filter || null;
    this.shared = !!options.shared;
    this.smooth = !!options.smooth;
    this.delay = !!options.delay;
    this.oneColor = options.oneColor ?? true; // every trace in the palette's first colour
    this.readoutOn = !!options.readout; // the crosshair and readout under the pointer; off, only its markers' text
    this.lag = 0; // how late data arrives, ms: a decaying maximum
    this.shownLag = 0; // how far the view trails the clock, ms
    this.lastTick = 0; // clock at the last frame
    this.onLiveChange = options.onLiveChange || (() => {});
    this.onSelect = options.onSelect || (() => {});
    this.rangeLabel = options.rangeLabel || ((t0, t1) => `${formatTime(t0)} to ${formatTime(t1)} UTC`);
    this.selection = null; // {key, range: [t0, t1]} shaded on a trace, or null
    this.press = null; // {id, key, x, y, t, moved, before} while a press selects
    this.clickTimer = null; // a click while paused, waiting out a double-click
    this.dpr = window.devicePixelRatio || 1;
    this.colors = { ...COLORS, lines: [COLORS.trace] };
    this.traces = new Map(); // key -> trace
    this.keys = []; // trace keys in order
    this.readColors();
    this.colMs = columnMs(this.windowMs, this.maxPixels());
    this.live = true;
    this.endMs = Date.now(); // the view when paused
    this.spanMs = this.windowMs;
    this.lastEnd = NaN; // the view's end at the last draw
    this.lastSpan = NaN;
    this.sharedHalf = 0;
    this.hover = null; // {x (container px), key}
    this.running = false;
    this.raf = 0;
    this.points = new Points(); // the view, for measure
    this.strip = new Points(); // a range of columns, for drawRange
    this.pointers = new Map(); // id -> {x, y} while dragging or pinching
    this.holdTimer = null;
    this.holding = null; // the pointer id of a touch held for the readout

    // the time axis: a strip two plot widths wide, fixed in time and moved
    // like the tiles, redrawn about once per half window, with a row of
    // local times over a row of UTC times; the margin names the two
    this.axis = document.createElement("div");
    this.axis.className = "axis";
    const clip = document.createElement("div");
    Object.assign(clip.style, {
      position: "absolute",
      left: `${MARGIN_L}px`,
      right: `${MARGIN_R}px`,
      top: "0",
      bottom: "0",
      overflow: "hidden",
    });
    this.axisCanvas = document.createElement("canvas");
    Object.assign(this.axisCanvas.style, { position: "absolute", left: "0", top: "0" });
    clip.append(this.axisCanvas);
    this.axisDate = document.createElement("div");
    this.axisDate.className = "when";
    Object.assign(this.axisDate.style, { position: "absolute", right: `calc(100% - ${MARGIN_L - 6}px)`, top: "5px" });
    this.axis.append(clip, this.axisDate);
    this.axisW = 0; // CSS px
    this.axisFrom = NaN; // device column at the strip's left
    this.axisKey = "";
    this.axisTx = NaN;
    this.axisZone = "";
    this.zoneMinute = NaN; // the minute zoneText is for: the zone's name is asked once a minute
    this.zoneText = "";
    this.crosshair = document.createElement("div");
    this.crosshair.className = "crosshair";
    this.crosshair.hidden = true;
    this.band = document.createElement("div"); // the selection, in its trace's plot area
    Object.assign(this.band.style, {
      position: "absolute",
      left: "0",
      top: "0",
      bottom: "0",
      background: `var(--heli-select, ${SELECT_COLOR})`,
    });
    this.readout = document.createElement("div");
    this.readout.className = "readout";
    this.readout.hidden = true;
    this.el.append(this.axis, this.crosshair, this.readout);

    this.resizer = new ResizeObserver((entries) => {
      for (const e of entries) {
        const el = e.target;
        const t = el._trace;
        if (el === this.axis) {
          if (e.contentRect.width !== this.axisW) {
            this.axisW = e.contentRect.width;
            this.axisDirty = true;
            this.checkResolution();
          }
        } else if (!t) {
          continue;
        } else if (el === t.box) {
          t.plotH = Math.max(1, e.contentRect.height);
          t.full = true;
        } else if (el === t.labelCanvas) {
          if (fit(el, this.dpr)) t.labels = "";
        } else if (el === t.spec && t.visible) {
          if (fit(el, this.dpr)) t.specDirty = true;
        }
      }
      this.request();
    });
    this.resizer.observe(this.axis);
    this.seen = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const t = e.target._trace;
          if (!t) continue;
          t.visible = e.isIntersecting;
          if (t.visible) {
            t.full = true;
            if (t.spec) {
              fit(t.spec, this.dpr);
              t.specDirty = true;
            }
          } else {
            this.release(t);
          }
        }
        this.request();
      },
      { rootMargin: "200px 0px" },
    );
    this.watchDpr();
    this.listen();
  }

  /// Device pixels across the plot area now (at least 1024): the envelope
  /// is kept at this resolution, and rebuilt finer if the plot widens
  maxPixels() {
    return Math.max(1024, (this.axisW || this.el.clientWidth || 0) * this.dpr);
  }

  /// Rebuild the envelopes when the plot has outgrown their resolution
  checkResolution() {
    const finer = columnMs(this.windowMs, this.maxPixels());
    if (finer < this.colMs) {
      this.colMs = finer;
      for (const t of this.traces.values()) {
        t.data.rebuild(finer);
        t.full = true;
      }
    }
  }

  /// Free a trace's bitmaps while it is out of view
  release(t) {
    for (const c of t.tiles) {
      c.width = 0;
      c.height = 0;
      c.j = null;
    }
    if (t.spec) {
      t.spec.width = 0;
      t.spec.height = 0;
    }
    t.drawn = null;
  }

  /// Follow devicePixelRatio (browser zoom, a move to another monitor)
  watchDpr() {
    const mq = matchMedia(`(resolution: ${this.dpr}dppx)`);
    const changed = () => {
      if (this.destroyed) return;
      this.dpr = window.devicePixelRatio || 1;
      this.checkResolution();
      for (const t of this.traces.values()) {
        fit(t.labelCanvas, this.dpr);
        t.labels = "";
        if (t.spec && t.visible) fit(t.spec, this.dpr);
        t.full = true;
        t.specDirty = true;
      }
      this.axisDirty = true;
      this.request();
      this.watchDpr();
    };
    mq.addEventListener("change", changed, { once: true });
  }

  /// Take the colours from the page's CSS (--trace-colors, --plot-grid
  /// and so on)
  readColors() {
    const css = getComputedStyle(this.el);
    for (const name of Object.keys(COLORS)) {
      this.colors[name] = css.getPropertyValue(`--plot-${name}`).trim() || COLORS[name];
    }
    const lines = colorList(css.getPropertyValue("--trace-colors"));
    this.colors.lines = lines.length ? lines : [this.colors.trace];
    this.recolor();
  }

  /// Give each trace its colour: the palette's first, or cycling through
  /// the palette in key order; a trace whose colour changes is redrawn
  recolor() {
    const lines = this.colors.lines;
    this.keys.forEach((key, i) => {
      const t = this.traces.get(key);
      const color = lines[this.oneColor ? 0 : i % lines.length];
      if (t.color !== color) {
        t.color = color;
        t.full = true;
      }
    });
    this.request();
  }

  /// Redraw everything in the page's current colours (after a theme change)
  setColors() {
    this.readColors();
    for (const t of this.traces.values()) {
      t.full = true;
      t.labels = "";
      t.specDirty = true;
    }
    this.axisDirty = true;
    this.request();
  }

  // ------------------------------------------------------------ traces

  /// A trace for `key`, placed in key order; returns its row element, to
  /// which the caller may add controls (positioned in its first child, the
  /// plot box)
  addTrace(key, title) {
    const row = document.createElement("div");
    row.className = "trace";
    row.dataset.key = key;
    // the plot box: amplitude labels, plot area, name
    const box = document.createElement("div");
    box.className = "box";
    Object.assign(box.style, { position: "relative", height: "var(--trace-h, 60px)" });
    const labelCanvas = document.createElement("canvas");
    labelCanvas.className = "labels";
    Object.assign(labelCanvas.style, { position: "absolute", left: "0", top: "0", width: `${MARGIN_L}px`, height: "100%" });
    const plot = document.createElement("div");
    plot.className = "plot";
    Object.assign(plot.style, {
      position: "absolute",
      left: `${MARGIN_L}px`,
      right: `${MARGIN_R}px`,
      top: "0",
      bottom: "0",
      overflow: "hidden",
      pointerEvents: "none",
    });
    // moved by a fraction of a pixel between whole-pixel steps
    const slide = document.createElement("div");
    slide.className = "slide";
    Object.assign(slide.style, { position: "absolute", left: "0", top: "0", right: "0", bottom: "0" });
    const tiles = [0, 1].map(() => {
      const c = document.createElement("canvas");
      Object.assign(c.style, { position: "absolute", left: "0", top: "0" });
      c.width = 0;
      c.height = 0;
      c.j = null; // tile j holds device columns [j, j + 1) * width
      c.tx = NaN; // its offset, CSS px
      slide.append(c);
      return c;
    });
    plot.append(slide);
    const name = document.createElement("div");
    name.className = "title";
    name.textContent = title;
    Object.assign(name.style, { position: "absolute", left: `${MARGIN_L + 4}px`, top: "2px", pointerEvents: "none" });
    box.append(labelCanvas, plot, name);
    row.append(box);

    let lo = 0;
    let hi = this.keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.keys[mid] < key) lo = mid + 1;
      else hi = mid;
    }
    const next = this.keys[lo];
    this.keys.splice(lo, 0, key);
    this.el.insertBefore(row, next !== undefined ? this.traces.get(next).row : this.axis);

    const trace = {
      key,
      title,
      row,
      box,
      labelCanvas,
      slide,
      tiles,
      plotH: 1, // CSS px
      sub: NaN, // the slide's offset, CSS px
      spec: null,
      tape: null,
      name,
      markers: [], // [{ms, phase, text}] by time, drawn as lines
      data: new TraceData(this.keepMs, this.colMs, this.filter),
      unfiltered: false, // the filter can't apply at the stream's rate
      visible: false, // until the IntersectionObserver says
      full: true, // the plot area needs drawing in full
      dirtyLo: Infinity, // times new data touched since the last draw
      dirtyHi: -Infinity,
      specDirty: false,
      mid: 0,
      half: 0, // own scale
      off: null, // the mean or trend line subtracted as drawn: {t0, a, b}
      drawn: null, // the scale and time scale the tiles were drawn with
      valid: [0, 0], // device columns [a, b) drawn and in view
      labels: "", // the scale and size the labels were drawn for
    };
    row._trace = trace;
    box._trace = trace;
    labelCanvas._trace = trace;
    this.traces.set(key, trace);
    this.recolor(); // a cycling palette moves on for the traces after it
    this.resizer.observe(box);
    this.resizer.observe(labelCanvas);
    this.seen.observe(row);
    this.request();
    return row;
  }

  /// Take a trace away, with its data
  removeTrace(key) {
    const t = this.traces.get(key);
    if (!t) return;
    this.resizer.unobserve(t.box);
    this.resizer.unobserve(t.labelCanvas);
    this.seen.unobserve(t.row);
    this.release(t);
    t.row.remove();
    this.traces.delete(key);
    this.keys.splice(this.keys.indexOf(key), 1);
    if (this.hover?.key === key) this.clearHover();
    if (this.press?.key === key) this.cancelSelection();
    if (this.selection?.key === key) this.setSelection(null, null);
    this.recolor();
    // a shared scale may shrink without it
    if (this.shared) for (const o of this.traces.values()) o.full = true;
    this.request();
  }

  /// Add samples to a trace.  Returns those at times it did not hold yet, in
  /// pieces: [{startMs, rate, samples}].  `again` is as for TraceData.append
  append(key, startMs, rate, samples, again = false) {
    const t = this.traces.get(key);
    if (!t || !(rate > 0) || !samples.length) return [];
    // true: samples held after these were filtered again
    if (t.data.append(startMs, rate, samples, again)) t.full = true;
    this.markUnfiltered(t);
    const w = t.data.colMs;
    const endMs = startMs + ((samples.length - 1) * 1000) / rate;
    t.dirtyLo = Math.min(t.dirtyLo, startMs - w);
    t.dirtyHi = Math.max(t.dirtyHi, endMs + w);
    // how long ago a fresh record's first sample was: the delay that would
    // have had it in place before it scrolled into view
    const now = Date.now();
    if (now - endMs < FRESH_MS) this.lag = Math.max(this.lag, Math.min(now - startMs, this.lagCap()));
    this.request();
    return t.data.added;
  }

  /// Mark times on a trace (predicted phase arrivals): each a line across
  /// the plot area labeled at its foot with its `phase` ("P" or "S"); `text` describes
  /// it under the pointer.  Replaces the trace's markers.
  setMarkers(key, markers) {
    const t = this.traces.get(key);
    if (!t) return;
    const next = newMarks(t.markers, markers);
    if (!next) return;
    t.markers = next;
    t.full = true;
    if (this.hover?.key === key) this.showHover();
    this.request();
  }

  /// Shade [t0, t1] (an array) on a trace, or nothing (null)
  setSelection(key, range) {
    this.selection = key !== null && range ? { key, range } : null;
    this.request();
  }

  /// Give up a selection being made, as Esc does; true when there was one
  cancelSelection() {
    clearTimeout(this.clickTimer);
    const p = this.press;
    if (!p) return false;
    clearTimeout(this.holdTimer);
    this.press = null;
    this.selection = p.before;
    if (this.hover) this.showHover();
    this.request();
    return true;
  }

  /// Extend the selection being dragged to the pointer
  dragSelection() {
    const p = this.press;
    p.range = selectionRange(p.t, this.timeAt(p.toX, true), true);
    this.selection = { key: p.key, range: p.range };
  }

  /// Move the selection's band to where the view shows it
  placeBand() {
    const plot = this.selection && this.traces.get(this.selection.key)?.slide.parentElement;
    if (!plot) {
      this.band.remove();
      return;
    }
    if (this.band.parentElement !== plot) plot.append(this.band);
    const pw = this.plotWidth();
    const start = this.exactEnd() - this.spanMs;
    const [a, b] = this.selection.range.map((t) => Math.max(0, Math.min(pw, ((t - start) / this.spanMs) * pw)));
    this.band.style.transform = `translateX(${a}px)`;
    this.band.style.width = b > a ? `${Math.max(1, b - a)}px` : "0";
  }

  /// A tooltip on a trace's name ("" for none)
  setTitleTip(key, text) {
    const t = this.traces.get(key);
    if (!t) return;
    t.name.title = text;
    t.name.style.pointerEvents = text ? "auto" : "none";
  }

  /// Show a spectrogram strip under a trace, drawn from `tape`; null
  /// removes it
  setSpectrogram(key, tape) {
    const t = this.traces.get(key);
    if (!t) return;
    if (tape && !t.spec) {
      t.spec = document.createElement("canvas");
      t.spec.className = "spec";
      t.spec._trace = t;
      t.box.after(t.spec);
      this.resizer.observe(t.spec); // sized there: here would lay the page out for each trace
    } else if (!tape && t.spec) {
      this.resizer.unobserve(t.spec);
      t.spec.remove();
      t.spec = null;
    }
    t.tape = tape;
    t.specDirty = true;
    this.request();
  }

  setOptions({ demean, detrend, shared, smooth, delay, readout, oneColor }) {
    if (readout !== undefined) {
      this.readoutOn = readout;
      if (this.hover) this.showHover();
    }
    if (demean !== undefined) this.demean = demean;
    if (detrend !== undefined) this.detrend = detrend;
    if (shared !== undefined) this.shared = shared;
    if (smooth !== undefined) this.smooth = smooth;
    if (oneColor !== undefined) this.oneColor = oneColor;
    this.recolor();
    if (delay !== undefined) {
      this.delay = delay;
      this.shownLag = delay ? this.lag : 0; // one jump, then it follows
    }
    for (const t of this.traces.values()) {
      t.half = 0; // rescale from scratch
      t.off = null;
      t.full = true;
    }
    this.request();
  }

  /// Filter the traces (null: none): every trace's samples held are
  /// filtered again, and the traces drawn again from scratch
  setFilter(filter) {
    this.filter = filter;
    for (const t of this.traces.values()) {
      t.data.setFilter(filter);
      this.markUnfiltered(t);
      t.full = true;
      t.half = 0;
      t.off = null;
    }
    this.sharedHalf = 0;
    if (this.hover) this.showHover();
    this.request();
  }

  /// Mark a trace's name when the filter can't apply at its rate
  markUnfiltered(t) {
    const u = t.data.unfiltered;
    if (u === t.unfiltered) return;
    t.unfiltered = u;
    t.name.classList.toggle("unfiltered", u);
  }

  /// A new window (Time range): the traces keep the samples still within
  /// the time held, with their envelopes rebuilt for it
  setWindow(windowMs) {
    this.windowMs = windowMs;
    this.keepMs = windowMs * this.keepRatio;
    this.colMs = columnMs(windowMs, this.maxPixels());
    for (const t of this.traces.values()) {
      t.data.setKeep(this.keepMs, this.colMs);
      t.full = true;
      t.half = 0;
      t.off = null;
      t.drawn = null;
    }
    this.lag = Math.min(this.lag, this.lagCap());
    this.shownLag = Math.min(this.shownLag, this.lagCap());
    this.axisDirty = true;
    if (this.live) this.spanMs = windowMs;
    else {
      this.spanMs = Math.min(this.spanMs, this.keepMs);
      this.clampView();
    }
    this.request();
  }

  /// Follow the clock, or hold the view (for panning and zooming)
  setLive(live) {
    if (live === this.live) return;
    if (!live) {
      this.endMs = this.viewEnd();
    } else {
      this.spanMs = this.windowMs;
      for (const t of this.traces.values()) t.half = 0;
    }
    this.live = live;
    this.el.classList.toggle("paused", !live);
    for (const t of this.traces.values()) t.full = true;
    this.axisDirty = true;
    this.request();
    this.onLiveChange(live);
  }

  // ------------------------------------------------------------ animation

  start() {
    this.running = true;
    this.request();
  }

  /// Stop drawing (the page is hidden); data is still taken
  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  request() {
    if (this.running && !this.raf && !this.destroyed) this.raf = requestAnimationFrame(() => this.frame());
  }

  /// Width of the plot area, CSS px
  plotWidth() {
    return Math.max(1, (this.axisW || this.el.clientWidth) - MARGIN_L - MARGIN_R);
  }

  /// Device pixels across the plot area
  devWidth() {
    return Math.max(1, Math.round(this.plotWidth() * this.dpr));
  }

  /// Milliseconds per device pixel
  msPerDevicePx() {
    return this.spanMs / this.devWidth();
  }

  /// The most the view may trail the clock
  lagCap() {
    return Math.min(LAG_MAX_MS, this.windowMs / 4);
  }

  /// The view's end, unsnapped: now (less the delay) when live
  exactEnd() {
    return this.live ? Date.now() - (this.delay ? this.shownLag : 0) : this.endMs;
  }

  /// The view's end snapped to whole device pixels, as drawn
  viewEnd() {
    const step = this.msPerDevicePx();
    return Math.ceil(this.exactEnd() / step) * step;
  }

  /// Follow the measured delay: it decays, and the delay shown moves
  /// toward it slowly so the scroll speed hardly changes
  updateLag() {
    const now = Date.now();
    const dt = this.lastTick ? Math.min(1000, now - this.lastTick) : 0;
    this.lastTick = now;
    this.lag *= 2 ** (-dt / LAG_HALF_LIFE_MS);
    if (!this.delay) return;
    if (!this.shownLag) this.shownLag = this.lag;
    const most = LAG_SLEW * dt;
    this.shownLag += Math.max(-most, Math.min(most, this.lag - this.shownLag));
  }

  frame() {
    this.raf = 0;
    if (!this.running) return;
    this.updateLag();
    const step = this.msPerDevicePx();
    const end = this.viewEnd();
    // between whole pixels, the plot glides by the fraction left over
    const sub = this.smooth ? (end - this.exactEnd()) / step / this.dpr : 0;
    const moved = end !== this.lastEnd || this.spanMs !== this.lastSpan;
    this.lastEnd = end;
    this.lastSpan = this.spanMs;
    const t0 = end - this.spanMs;
    const tickStep = this.tickStep();

    const todo = new Set();
    for (const t of this.traces.values()) {
      if (t.visible && (moved || t.full || t.specDirty || t.dirtyLo <= t.dirtyHi)) todo.add(t);
    }
    for (const t of todo) this.measure(t, t0, end, step);
    if (this.shared) {
      // the largest of the traces' own scales is shared
      let half = 0;
      for (const t of this.traces.values()) half = Math.max(half, t.half);
      if (half !== this.sharedHalf) {
        this.sharedHalf = half;
        for (const t of this.traces.values()) if (t.visible) todo.add(t);
      }
    }
    const view = { t0, end, step, k: Math.round(end / step), tickStep };
    for (const t of todo) this.render(t, view, moved);
    for (const t of this.traces.values()) {
      if (t.visible && t.sub !== sub) {
        t.sub = sub;
        t.slide.style.transform = sub ? `translateX(${sub}px)` : "";
      }
    }
    this.placeAxis(view, sub);
    if (this.press?.moved) this.dragSelection(); // the traces scroll under the pointer
    this.placeBand();
    if (moved && this.hover) this.showHover();
    if (this.live) this.request(); // keep following the clock
  }

  /// Update a trace's mean or trend and its scale from the data in
  /// [t0, t1].  Columns up to 8 pixels wide are enough: their min, max,
  /// count and sum merge exactly, so only the view's edges are a little
  /// less exact.
  measure(t, t0, t1, step) {
    const p = t.data.points(t0, t1, step * 8, this.points);
    if (this.detrend || this.demean) {
      // keep the line drawn while the new one stays close to it at both
      // ends of the view, so the plot can scroll instead of being drawn
      // again; the line is fixed in time, so tiles drawn at different
      // moments agree
      let fit = null;
      if (this.detrend) fit = p.trend();
      else {
        const mean = p.mean();
        if (mean !== null) fit = { t0: 0, a: mean, b: 0 };
      }
      const tol = MEAN_HOLD * ((this.shared ? this.sharedHalf : t.half) || 0);
      const close = (u) => Math.abs(offAt(fit, u) - offAt(t.off, u)) <= tol;
      if (fit && !(t.off && close(t0) && close(t1))) t.off = fit;
    } else {
      t.off = null;
    }
    const off = t.off;
    let lo = Infinity;
    let hi = -Infinity;
    const widen = () => {
      for (let i = 0; i < p.size; i++) {
        const o = offAt(off, p.t[i]);
        if (p.lo[i] - o < lo) lo = p.lo[i] - o;
        if (p.hi[i] - o > hi) hi = p.hi[i] - o;
      }
    };
    widen();
    // overlapping samples are in the scale, though not in the mean or trend
    for (const o of t.data.overlaps()) {
      o.points(t0, t1, step * 8, p);
      widen();
    }
    if (lo > hi) return;
    // keep the scale while the data stays inside it and fills most of it
    const half = (hi - lo) / 2 || Math.max(1, Math.abs(lo) * 0.01);
    const inside = lo >= t.mid - t.half && hi <= t.mid + t.half;
    if (!t.half || !inside || half < 0.6 * t.half) {
      t.half = half * 1.1;
      t.mid = (hi + lo) / 2;
    }
  }

  /// Bring a trace's canvases up to date with the view.  The plot area is
  /// drawn in full when its scale, mean, size or time scale changed;
  /// otherwise only the columns that came into view and those new data
  /// touched are drawn, and the tiles move.
  render(t, view, moved) {
    const { step, k, tickStep } = view;
    const half = (this.shared ? this.sharedHalf : t.half) || 1;
    const labels = `${t.mid} ${half} ${t.labelCanvas.width} ${t.labelCanvas.height}`;
    if (labels !== t.labels) {
      this.drawLabels(t, t.mid, half);
      t.labels = labels;
    }
    const W = this.devWidth();
    const H = Math.max(1, Math.round(t.plotH * this.dpr));
    const tiles = t.tiles;
    let full = t.full;
    if (tiles[0].width !== W || tiles[0].height !== H) {
      for (const c of tiles) {
        c.width = W;
        c.height = H;
        c.style.width = `${W / this.dpr}px`;
        c.style.height = `${H / this.dpr}px`;
      }
      full = true;
    }
    const d = t.drawn;
    full ||= !d || d.step !== step || d.tickStep !== tickStep || d.mid !== t.mid || d.half !== half || d.off !== t.off;

    // the view is device columns [o, o + W), drawn from o - 1 so a glide
    // of up to a pixel uncovers nothing; tiles j0 and j0 + 1 hold it
    const o = k - W;
    const j0 = Math.floor((o - 1) / W);
    let [a, b] = full ? [0, 0] : t.valid;
    if (full) for (const c of tiles) c.j = null;
    for (const j of [j0, j0 + 1]) {
      if (tiles.some((c) => c.j === j)) continue;
      tiles.find((c) => c.j !== j0 && c.j !== j0 + 1).j = j;
    }
    a = Math.max(a, j0 * W);
    b = Math.min(b, (j0 + 2) * W);
    const draw = (ca, cb) => {
      ca = Math.max(ca, o - 1);
      cb = Math.min(cb, o + W);
      for (const c of tiles) {
        const xa = Math.max(ca, c.j * W) - c.j * W;
        const xb = Math.min(cb, (c.j + 1) * W) - c.j * W;
        if (xa < xb) this.drawRange(t, c.getContext("2d"), xa, xb, c.j * W, step, tickStep, half);
      }
    };
    if (a >= b || b <= o - 1 || a >= o + W) {
      draw(o - 1, o + W);
    } else {
      // a column of overlap: the line into the new columns starts there
      if (o - 1 < a) draw(o - 1, a + 2);
      if (b < o + W) draw(b - 2, o + W);
    }
    if (!full && t.dirtyLo <= t.dirtyHi) {
      // as far either side as a line from a changed column reaches
      const pad = 3 * step + (t.data.rate ? 1500 / t.data.rate : 0);
      draw(Math.floor((t.dirtyLo - pad) / step), Math.ceil((t.dirtyHi + pad) / step));
    }
    t.valid = [o - 1, o + W];
    for (const c of tiles) {
      const tx = (c.j * W - o) / this.dpr;
      if (tx !== c.tx) {
        c.tx = tx;
        c.style.transform = `translateX(${tx}px)`;
      }
    }
    t.dirtyLo = Infinity;
    t.dirtyHi = -Infinity;
    t.full = false;
    t.drawn = { step, tickStep, mid: t.mid, half, off: t.off };
    if (t.spec && (moved || full || t.specDirty)) this.drawSpectrogram(t, view.t0, view.end);
    t.specDirty = false;
  }

  /// Draw device columns [xa, xb) of a trace's plot area: the time grid and
  /// the trace.  Column x covers [origin + x, origin + x + 1) * step ms, so
  /// a column is drawn the same however the range is cut.
  drawRange(t, ctx, xa, xb, origin, step, tickStep, half) {
    if (xb <= xa) return;
    const H = ctx.canvas.height;
    ctx.save();
    ctx.beginPath();
    ctx.rect(xa, 0, xb - xa, H);
    ctx.clip();
    ctx.clearRect(xa, 0, xb - xa, H);
    const lw = Math.max(1, Math.round(this.dpr)); // 1 CSS px
    const ta = (origin + xa) * step;
    const tb = (origin + xb) * step;

    // the time grid
    ctx.fillStyle = this.colors.grid;
    for (let v = Math.ceil((ta - lw * step) / tickStep) * tickStep; v < tb + lw * step; v += tickStep) {
      ctx.fillRect(Math.round(v / step - origin), 0, lw, H);
    }

    // marker lines and labels reaching into [xa, xb), each drawn whole and
    // clipped, so a column is drawn the same however the range is cut
    const marks = this.markersIn(t, ctx, xa, xb, origin, step, lw);
    for (const m of marks) {
      ctx.fillStyle = markColor(this.colors, m);
      ctx.fillRect(m.x, 0, lw, H);
    }

    // the trace, then the samples overlapping it
    ctx.lineWidth = lw;
    ctx.lineJoin = "bevel";
    ctx.strokeStyle = t.color;
    const view = { ta, tb, origin, step, lw, H, half };
    const zones = t.data.transients();
    this.strokeDimmed(zones, ctx, this.tracePath(t, t.data, view), xa, xb, origin, step, H);
    for (const o of t.data.overlaps()) {
      ctx.strokeStyle = this.colors.overlap;
      const both = [...zones, ...o.transients()].sort((p, q) => p[0] - q[0]);
      this.strokeDimmed(both, ctx, this.tracePath(t, o, view, true), xa, xb, origin, step, H, OVERLAP_ALPHA);
    }
    if (marks.length) {
      // at the bottom: the stream's name covers the top left
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      for (const m of marks) {
        ctx.fillStyle = markColor(this.colors, m);
        ctx.fillText(m.phase, m.x + 2 * lw, H - Math.round(2 * this.dpr));
      }
    }
    ctx.restore();
  }

  /// The line through a trace's samples, or those of one of its layers of
  /// overlapping samples (`data`), over the times [ta, tb) and a little either
  /// side: a device column holding a single value is drawn at that value's own
  /// time; otherwise, as a vertical stroke between the lowest and highest
  /// values in it, drawn in the direction the trace moves from the previous
  /// column (so a rising trace enters at the bottom and leaves at the top),
  /// joined to the next column's.  With `dots`, a value alone between gaps,
  /// which a line can't show, is marked by a short stroke.
  tracePath(t, data, { ta, tb, origin, step, lw, H, half }, dots = false) {
    const p = data.points(ta - 3 * step - (data.rate ? 1500 / data.rate : 0), tb + 3 * step, step, this.strip);
    const off = t.off;
    const lo = t.mid - half;
    const ys = H / (2 * half);
    const xoff = lw % 2 ? 0.5 : 0;
    const path = new Path2D();
    let col = NaN;
    let mn = 0;
    let mx = 0;
    let count = 0; // points in the column
    let first = 0; // times of the column's first and last points
    let last = -Infinity;
    let prev = -Infinity; // time of the previous column's last point
    let prevMid = NaN; // the previous column's middle value, NaN after a gap
    let alone = null; // the value begun after a gap, while nothing joins it: [x, y]
    const dot = () => {
      if (!dots || !alone) return;
      path.moveTo(alone[0], alone[1] - OVERLAP_DOT * lw);
      path.lineTo(alone[0], alone[1] + OVERLAP_DOT * lw);
    };
    const emit = () => {
      const gap = first - prev > p.gapMs;
      if (gap) dot();
      if (gap) prevMid = NaN;
      const mid = (mn + mx) / 2;
      // a single value at its own time; a stroke on the pixel grid, crisp
      const x = count === 1 && mn === mx ? first / step - origin : col + xoff;
      const down = prevMid > mid;
      const ya = H - ((down ? mx : mn) - lo) * ys;
      if (gap) path.moveTo(x, ya);
      else path.lineTo(x, ya);
      if (mx !== mn) path.lineTo(x, H - ((down ? mn : mx) - lo) * ys);
      alone = gap && mx === mn ? [x, ya] : null;
      prev = last;
      prevMid = mid;
    };
    for (let i = 0; i < p.size; i++) {
      const tt = p.t[i];
      const x = Math.floor(tt / step - origin);
      const o = offAt(off, tt);
      if (x !== col) {
        if (!Number.isNaN(col)) emit();
        col = x;
        mn = p.lo[i] - o;
        mx = p.hi[i] - o;
        count = 0;
        first = tt;
      } else {
        if (p.lo[i] - o < mn) mn = p.lo[i] - o;
        if (p.hi[i] - o > mx) mx = p.hi[i] - o;
      }
      count++;
      last = tt;
    }
    if (!Number.isNaN(col)) emit();
    dot();
    return path;
  }

  /// Stroke a trace's path over device columns [xa, xb) at opacity `alpha`,
  /// dimmed in `zones`, where its filter rings after starting again
  /// (TraceData.transients), by start time
  strokeDimmed(zones, ctx, path, xa, xb, origin, step, H, alpha = 1) {
    const dim = [];
    for (const [z0, z1] of zones) {
      const a = Math.max(xa, Math.floor(z0 / step - origin));
      const b = Math.min(xb, Math.ceil(z1 / step - origin));
      if (a < b) dim.push([a, b]);
    }
    if (!dim.length) {
      ctx.globalAlpha = alpha;
      ctx.stroke(path);
      ctx.globalAlpha = 1;
      return;
    }
    const clear = new Path2D();
    const dimmed = new Path2D();
    let x = xa;
    for (const [a, b] of dim) {
      if (a > x) clear.rect(x, 0, a - x, H);
      dimmed.rect(a, 0, b - a, H);
      x = Math.max(x, b);
    }
    if (x < xb) clear.rect(x, 0, xb - x, H);
    ctx.save();
    ctx.clip(clear);
    ctx.globalAlpha = alpha;
    ctx.stroke(path);
    ctx.restore();
    ctx.save();
    ctx.clip(dimmed);
    ctx.globalAlpha = alpha * DIM_ALPHA;
    ctx.stroke(path);
    ctx.restore();
  }

  /// A trace's markers whose line or label reaches into device columns
  /// [xa, xb) of a tile: [{x, phase}], setting the label font on ctx
  markersIn(t, ctx, xa, xb, origin, step, lw) {
    const out = [];
    if (!t.markers.length) return out;
    ctx.font = `${Math.round(11 * this.dpr)}px ${FONT_FAMILY}`;
    for (const m of t.markers) {
      const x = Math.floor(m.ms / step - origin);
      if (x >= xb || x + 2 * lw + ctx.measureText(m.phase).width <= xa) continue;
      out.push({ x, phase: m.phase });
    }
    return out;
  }

  /// The trace's amplitude axis, left of the plot area
  drawLabels(t, mid, half) {
    const c = t.labelCanvas;
    const ctx = c.getContext("2d");
    const W = c._w;
    const H = c._h;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const lo = mid - half;
    const y = (v) => H - ((v - lo) / (2 * half)) * H;
    ctx.font = FONT;
    ctx.fillStyle = this.colors.muted;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    // the most ticks whose labels fit apart and inside, preferring the
    // fewest that give three
    let best = { step: 0, at: [] };
    search: for (const count of H > 120 ? [4, 6, 8] : [3, 5, 8]) {
      const amp = niceTicks(lo, mid + half, count);
      // every tick, or every other one (with 0)
      for (const m of [1, 2]) {
        const at = amp.ticks
          .filter((v) => Math.round(v / amp.step) % m === 0)
          .map((v) => [v, Math.round(y(v)) + 0.5])
          .filter(([, yy]) => yy >= 6 && yy <= H - 6);
        if (at.some(([, yy], i) => i && Math.abs(yy - at[i - 1][1]) < 12)) continue;
        if (at.length > best.at.length) best = { step: amp.step * m, at };
        if (at.length >= 3) break search;
      }
    }
    ctx.beginPath();
    for (const [v, yy] of best.at) {
      ctx.fillText(formatValue(v, best.step), W - 6, yy, W - 8); // a long one condensed to fit
      ctx.moveTo(W - 4, yy);
      ctx.lineTo(W, yy);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = this.colors.muted;
    ctx.stroke();
  }

  drawSpectrogram(t, t0, t1) {
    if (!t.spec._w) return; // new, not sized yet
    const ctx = t.spec.getContext("2d");
    const W = t.spec._w;
    const H = t.spec._h;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const top = 2;
    const box = { x: MARGIN_L, y: top, w: W - MARGIN_L - MARGIN_R, h: Math.max(1, H - top - 6) };
    drawSpectrogram(ctx, t.tape, this.colors, box, t0, t1);
  }

  /// The time between axis ticks: a step leaving room for labels
  tickStep() {
    return timeStep(this.spanMs, this.plotWidth());
  }

  /// Keep the axis strip covering the view, drawing it again when the view
  /// has moved past it or its scale changed, and move it into place
  placeAxis({ t0, step, k, tickStep }, sub) {
    const W = this.devWidth();
    const o = k - W;
    const key = `${step} ${tickStep} ${W} ${this.dpr}`;
    if (this.axisDirty || key !== this.axisKey || o - 1 < this.axisFrom || o + W > this.axisFrom + 2 * W) {
      this.axisFrom = o - (W >> 1);
      this.axisKey = key;
      this.axisDirty = false;
      this.drawAxis(this.axisFrom, W, step, tickStep);
    }
    const tx = (this.axisFrom - o) / this.dpr + sub;
    if (tx !== this.axisTx) {
      this.axisTx = tx;
      this.axisCanvas.style.transform = `translateX(${tx}px)`;
    }
    const minute = Math.floor(t0 / 60000);
    if (minute !== this.zoneMinute) {
      this.zoneMinute = minute;
      this.zoneText = localLabel(t0);
    }
    const zone = this.zoneText;
    if (zone !== this.axisZone) {
      // a long zone name in smaller type rather than over the ticks; what
      // still does not fit runs off to the left
      const el = this.axisDate;
      el.textContent = `${zone}\nUTC`;
      el.style.fontSize = "";
      const w = el.offsetWidth;
      if (w > MARGIN_L - 6) el.style.fontSize = `${Math.max(8, Math.floor((11 * (MARGIN_L - 6)) / w))}px`;
      this.axisZone = w ? zone : ""; // measure again once laid out
    }
  }

  /// Draw the axis strip: device columns [from, from + 2W), each column
  /// x covering [from + x, from + x + 1) * step ms as in the tiles, so its
  /// ticks line up with their grid lines.  Labels: local time over UTC
  /// time, each the date instead at the first tick of a new day
  drawAxis(from, W, step, tickStep) {
    const c = this.axisCanvas;
    const dpr = this.dpr;
    c.width = 2 * W;
    c.height = Math.round(AXIS_H * dpr);
    c.style.width = `${(2 * W) / dpr}px`;
    c.style.height = `${AXIS_H}px`;
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const lw = Math.max(1, Math.round(dpr)) / dpr;
    ctx.fillStyle = this.colors.muted;
    ctx.fillRect(0, 0, (2 * W) / dpr, lw);
    ctx.font = FONT;
    ctx.textBaseline = "top";
    ctx.textAlign = "center";
    const a = from * step;
    const b = (from + 2 * W) * step;
    let v = Math.ceil(a / tickStep) * tickStep;
    const rows = [
      { local: true, y: 6, day: dayOf(v - tickStep, true) },
      { local: false, y: 18, day: dayOf(v - tickStep, false) },
    ];
    for (; v < b; v += tickStep) {
      const x = Math.round(v / step - from) / dpr;
      ctx.fillRect(x, 0, lw, 5);
      for (const r of rows) {
        const day = dayOf(v, r.local);
        ctx.fillText(day !== r.day ? day : tickLabel(v, tickStep, r.local), x + lw / 2, r.y);
        r.day = day;
      }
    }
  }

  // ------------------------------------------------------------ hover

  /// The time at container x, or null outside the plot area; when `clamp`,
  /// the nearest time in it instead
  timeAt(x, clamp = false) {
    const pw = this.plotWidth();
    if (clamp) x = Math.max(MARGIN_L, Math.min(MARGIN_L + pw, x));
    if (x < MARGIN_L || x > MARGIN_L + pw) return null;
    const end = this.viewEnd();
    return end - this.spanMs + ((x - MARGIN_L) / pw) * this.spanMs;
  }

  setHover(clientX, clientY) {
    const box = this.el.getBoundingClientRect();
    const row = document.elementFromPoint(clientX, clientY)?.closest?.(".trace");
    this.hover = {
      x: clientX - box.left,
      y: clientY - box.top,
      key: row && this.el.contains(row) ? row.dataset.key : null,
    };
    this.showHover();
  }

  clearHover() {
    this.hover = null;
    this.crosshair.hidden = true;
    this.readout.hidden = true;
  }

  /// The crosshair and readout at the pointer; with the readout off, only
  /// the text of the markers there, in the same box.  While a selection is
  /// dragged, its range instead.
  showHover() {
    const h = this.hover;
    const dragged = this.press?.moved ? this.press.range : null;
    const t = h && this.timeAt(h.x, !!dragged);
    if (t === null || !h) {
      this.crosshair.hidden = true;
      this.readout.hidden = true;
      return;
    }
    this.crosshair.hidden = !this.readoutOn;
    this.crosshair.style.transform = `translateX(${Math.round(h.x)}px)`;
    const lines = dragged ? [this.rangeLabel(...dragged)] : this.readoutOn ? [`${formatLocalTime(t)} ${localLabel(t)}`, `${formatTime(t)} UTC`] : [];
    const tr = !dragged && h.key && this.traces.get(h.key);
    if (tr && this.readoutOn) {
      const s = tr.data.valueAt(t);
      const shown = (at) => {
        const v = at.value - offAt(tr.off, at.t);
        return Number.isInteger(v) ? String(v) : v.toPrecision(6);
      };
      if (s) {
        const text = shown(s);
        const notes = [];
        if (this.filter && !tr.unfiltered) {
          const settling = tr.data.transients().some(([z0, z1]) => s.t >= z0 && s.t < z1);
          notes.push(settling ? "filter settling" : "filtered");
        }
        if (tr.off) notes.push(this.detrend ? "detrended" : "demeaned");
        const note = notes.length ? ` (${notes.join(", ")})` : "";
        lines.push(`${tr.title}  ${text}${note}`);
      } else {
        lines.push(`${tr.title}  no data`);
      }
      for (const o of tr.data.overlaps()) {
        const at = o.valueAt(t);
        if (at) lines.push(`overlapping data  ${shown(at)}`);
      }
    }
    if (tr) {
      const near = (MARKER_HIT * this.spanMs) / this.plotWidth();
      for (const m of marksNear(tr.markers, t, near)) lines.push(`${m.phase}  ${m.text}`);
    }
    if (!lines.length) {
      this.readout.hidden = true;
      return;
    }
    const text = lines.join("\n");
    this.readout.textContent = text;
    // measured again only when the text's length changes: a time under the
    // pointer changes every frame while scrolling, its width hardly ever
    if (this.readout.hidden || text.length !== this.readoutLen) {
      this.readout.hidden = false;
      this.readoutLen = text.length;
      this.readoutW = this.readout.offsetWidth;
    }
    const w = this.readoutW;
    const left = Math.max(0, h.x + 12 + w > this.el.clientWidth ? h.x - 12 - w : h.x + 12);
    this.readout.style.transform = `translate(${Math.round(left)}px, ${Math.round(h.y + 12)}px)`;
  }

  // ------------------------------------------------------------ input

  listen() {
    const el = this.el;
    this.handlers = {
      pointermove: (e) => this.onMove(e),
      pointerdown: (e) => this.onDown(e),
      pointerup: (e) => this.onUp(e),
      pointercancel: (e) => this.onUp(e, true),
      pointerleave: (e) => {
        if (e.pointerType === "mouse" && !this.pointers.size && !this.press) this.clearHover();
      },
      wheel: (e) => this.onWheel(e),
      dblclick: (e) => {
        clearTimeout(this.clickTimer);
        if (!this.live && this.timeAt(e.clientX - el.getBoundingClientRect().left) !== null) this.setLive(true);
      },
    };
    for (const [ev, fn] of Object.entries(this.handlers)) {
      el.addEventListener(ev, fn, ev === "wheel" ? { passive: false } : undefined);
    }
  }

  /// A press selects time on its trace.  While paused, a press with Shift
  /// pans, and a second finger turns the first one's selection into a pinch.
  onDown(e) {
    if (e.target.closest("button")) return;
    clearTimeout(this.clickTimer);
    const x = e.clientX - this.el.getBoundingClientRect().left;
    const t = this.timeAt(x);
    if (t === null || this.holding !== null) return;
    const touch = e.pointerType === "touch";
    if (!touch && e.button !== 0) return;
    const p = this.press;
    if (!this.live && touch && (p || this.pointers.size)) {
      if (p) {
        this.cancelSelection();
        this.clearHover();
        this.pointers.set(p.id, { x: p.x + p.toX - p.fromX, y: p.y });
      }
      this.startPan(e);
      return;
    }
    if (p || this.pointers.size) return;
    if (!this.live && e.shiftKey) {
      this.startPan(e);
      if (e.pointerType === "mouse") this.el.classList.add("dragging");
      return;
    }
    const row = e.target.closest(".trace");
    if (!row || !this.el.contains(row)) return;
    capturePointer(this.el, e);
    e.preventDefault();
    this.press = {
      id: e.pointerId,
      key: row.dataset.key,
      x: e.clientX,
      y: e.clientY,
      t,
      fromX: x, // in the container
      toX: x,
      moved: false,
      range: null,
      before: this.selection,
    };
    if (!touch) return;
    // touch and hold shows the readout until the finger lifts
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      this.cancelSelection();
      this.holding = e.pointerId;
      this.setHover(e.clientX, e.clientY);
    }, HOLD_MS);
  }

  startPan(e) {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    capturePointer(this.el, e);
    e.preventDefault();
  }

  onMove(e) {
    const pan = this.pointers.get(e.pointerId);
    if (pan) {
      this.dragTo(e, pan);
      return;
    }
    const p = this.press;
    if (p?.id === e.pointerId) {
      p.toX = e.clientX - this.el.getBoundingClientRect().left;
      if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) >= DRAG_PX) {
        clearTimeout(this.holdTimer); // a drag, not a hold
        p.moved = true;
      }
      if (p.moved) {
        this.dragSelection();
        this.request();
      }
      if (p.moved || e.pointerType === "mouse") this.setHover(e.clientX, e.clientY);
      return;
    }
    if (e.pointerType === "mouse" || this.holding === e.pointerId) this.setHover(e.clientX, e.clientY);
  }

  onUp(e, cancelled = false) {
    if (this.holding === e.pointerId) {
      this.holding = null;
      this.clearHover();
    }
    const p = this.press;
    if (p?.id === e.pointerId) {
      if (cancelled) this.cancelSelection();
      else this.endPress(p);
      if (e.pointerType === "mouse") this.showHover();
      else this.clearHover();
    }
    if (this.pointers.delete(e.pointerId)) {
      this.pinch = null;
      if (!this.pointers.size) this.el.classList.remove("dragging");
    }
  }

  /// A press let go: select what it dragged over, or the time about a click
  endPress(p) {
    clearTimeout(this.holdTimer);
    if (p.moved) this.dragSelection();
    this.press = null;
    const [t0, t1] = p.moved ? p.range : selectionRange(p.t, p.t, false);
    if (p.moved || this.live) this.onSelect(p.key, t0, t1);
    else {
      this.clickTimer = setTimeout(() => {
        if (this.traces.has(p.key)) this.onSelect(p.key, t0, t1);
      }, DOUBLE_MS);
    }
  }

  /// One pointer pans; two pinch to zoom about their midpoint
  dragTo(e, p) {
    const msPerPx = this.spanMs / this.plotWidth();
    if (this.pointers.size === 1) {
      this.endMs -= (e.clientX - p.x) * msPerPx;
      p.x = e.clientX;
      p.y = e.clientY;
      this.clampView();
      return;
    }
    p.x = e.clientX;
    p.y = e.clientY;
    const [a, b] = [...this.pointers.values()];
    const dist = Math.max(10, Math.abs(a.x - b.x));
    const mid = (a.x + b.x) / 2 - this.el.getBoundingClientRect().left;
    if (this.pinch) {
      const tMid = this.timeAt(mid) ?? this.endMs - this.spanMs / 2;
      this.zoomAbout(tMid, this.pinch.dist / dist);
      // keep the time under the fingers' midpoint there
      this.endMs -= (mid - this.pinch.mid) * (this.spanMs / this.plotWidth());
      this.clampView();
    }
    this.pinch = { dist, mid };
  }

  onWheel(e) {
    if (this.live) return; // the page scrolls
    const x = e.clientX - this.el.getBoundingClientRect().left;
    const t = this.timeAt(x);
    if (t === null) return;
    e.preventDefault();
    this.zoomAbout(t, wheelFactor(e));
  }

  zoomAbout(t, factor) {
    const span = Math.min(this.keepMs, Math.max(MIN_SPAN_MS, this.spanMs * factor));
    const f = span / this.spanMs;
    this.endMs = t + (this.endMs - t) * f;
    this.spanMs = span;
    this.clampView();
  }

  /// Keep the paused view within the time held
  clampView() {
    const now = Date.now();
    this.endMs = Math.min(now + this.spanMs * 0.05, Math.max(now - this.keepMs + this.spanMs, this.endMs));
    this.request();
  }

  destroy() {
    this.destroyed = true;
    this.stop();
    this.resizer.disconnect();
    this.seen.disconnect();
    clearTimeout(this.holdTimer);
    clearTimeout(this.clickTimer);
    for (const [ev, fn] of Object.entries(this.handlers)) this.el.removeEventListener(ev, fn);
  }
}
