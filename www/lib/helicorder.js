// Helicorder for the real time stream viewer: one stream drawn as a stack of lines,
// each a fixed stretch of time (a line length, such as 30 minutes), the
// oldest at the top and the newest, still filling, at the bottom, in the
// manner of a drum recorder.  A new line starts at each multiple of the
// line length, and the whole stack moves up a line.
//
// HeliData keeps only an envelope (min, max, count and sum per column of
// absolute time, as TraceData's level 0) for the span, not the samples, so
// a day of 100 Hz data costs a few MB.  Helicorder draws one HeliData on a
// canvas.  A click on it, or a drag along its lines, selects a stretch of
// time, as on the traces (plot.js); SnippetData holds that stretch's samples
// and Snippet draws them, with their spectrogram when asked, and zooms and
// pans over them.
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

import { Level, MAX_OVERLAPS, columnMs, coveredPieces, holdsSame, stateBefore } from "./trace.js";
import { FilterRun, sameRate, settleMs } from "./filter.js";
import {
  DOUBLE_MS,
  DRAG_PX,
  MARKER_HIT,
  MIN_SPAN_MS,
  OVERLAP_ALPHA,
  OVERLAP_DOT,
  SELECT_COLOR,
  SELECT_MAX_MS,
  capturePointer,
  colorList,
  dayOf,
  drawSpectrogram,
  formatValue,
  localLabel,
  markColor,
  marksNear,
  newMarks,
  niceTicks,
  selectionRange,
  tickLabel,
  timeStep,
  wheelFactor,
  zoneName,
} from "./plot.js";
import { SpectrogramTape } from "./spectrogram.js";

const HEAD_SETTLES = 2; // a live run's start kept as recorded: settleMs this many times over

const MARGIN_L = 50; // CSS px, line start times, local; at least
const MARGIN_R = 46; // CSS px, line start times, UTC
const MARGIN_T = 18; // minute labels
const MARGIN_B = 4;
const FILL = 0.35; // the typical line's half range, as a fraction of the line spacing
const CLIP = 2; // traces are clipped at this many line spacings from their line
const REDRAW_MS = 500; // the most often a live helicorder is drawn again
const FONT = '11px system-ui, -apple-system, "Segoe UI", sans-serif';
const MARK_LABEL_PITCH = 12; // CSS px: lines closer than this have no P and S labels

// line colours, cycling down the stack, and the rest; overridden by CSS
// custom properties --trace-colors (a list: the trace palette; else
// --heli-1 .. --heli-4) and --plot-<name>
const LINE_COLORS = ["#1d232b", "#c62828", "#1f4f8f", "#1a7f37"];
const COLORS = {
  frame: "#d9dee5",
  grid: "#eef1f5",
  text: "#1d232b",
  muted: "#5f6b7a",
  trace: "#1f4f8f",
  "phase-p": "#c62828",
  "phase-s": "#1a7f37",
  overlap: "#d6119b",
};

// steps for the minute ticks along the top, ms
const TICKS = [6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5];

const pad = (n) => String(n).padStart(2, "0");

/// The index of the first sample of a record after latestMs, the latest taken
const firstAfter = (latestMs, startMs, dt) =>
  startMs <= latestMs + dt / 2 ? Math.floor((latestMs - startMs) / dt + 0.5) + 1 : 0;

/// "HH:MM", local or UTC
function hhmm(ms, local) {
  const d = new Date(ms);
  return local ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/// The first line's start and the line count for a span ending with the
/// line that holds `now`: lines start at multiples of lineMs
export function lineLayout(spanMs, lineMs, now) {
  const count = Math.max(1, Math.round(spanMs / lineMs));
  const end = (Math.floor(now / lineMs) + 1) * lineMs;
  return { first: end - count * lineMs, count };
}

/// The envelope of one stream over a span: a ring of columns.  With a
/// filter, samples are filtered as they are taken (the envelope keeps no
/// samples to filter later): live and history each by a run of their own,
/// going on from record to record.  The live run's start would ring where
/// history joins it, so its first few periods are kept as recorded (the
/// head) until history reaches them; then they are filtered again, going on
/// from the history run, and their columns made again.
export class HeliData extends Level {
  /// keepMs: the time to hold (the span and a line more); colMs: the
  /// column duration (see heliColumnMs); filter: from parseFilter, or null
  constructor(keepMs, colMs, filter = null) {
    super(colMs, Math.ceil(keepMs / colMs) + 4);
    this.filter = filter;
    this.liveRun = filter ? new FilterRun(filter) : null;
    this.historyRun = filter ? new FilterRun(filter) : null;
    this.latestMs = -Infinity; // the latest sample taken
    this.earliestMs = Infinity; // the earliest sample taken
    this.rate = 0; // of the latest record
    this.version = 0; // bumped with every change, for redrawing
    // History asked for separately (appendHistory) fills the time before
    // splitMs; append takes nothing before it, so the two never overlap
    this.splitMs = -Infinity;
    this.historyMs = -Infinity; // the latest history sample taken
    // The live run's start: {startMs, endMs, records: [{startMs, rate,
    // samples}], open}, samples before endMs (a column boundary) as
    // recorded; open while the live run hasn't gone past them.  undefined
    // before the live run starts, null when none is kept.
    this.head = undefined;
    this.tail = []; // history filtered in the split's column: [{startMs, dt, values}]
  }

  /// Add a record's samples.  Samples at or before the latest one taken
  /// are skipped: a session resumes after its last record, so these are
  /// records sent again (late, out-of-order data is not drawn).  Samples
  /// before splitMs are left to the history.
  append(startMs, rate, samples) {
    if (!(rate > 0) || !samples.length) return;
    const dt = 1000 / rate;
    let i = firstAfter(this.latestMs, startMs, dt);
    if (startMs < this.splitMs) i = Math.max(i, Math.ceil((this.splitMs - startMs) / dt - 1e-9));
    if (i >= samples.length) return;
    if (this.liveRun) this.keepHead(startMs, rate, samples, i);
    this.take(this.liveRun, startMs, rate, samples, i, samples.length);
    this.latestMs = startMs + (samples.length - 1) * dt;
    this.rate = rate;
    this.version += 1;
  }

  /// Ask for history before splitMs: from now on append leaves earlier
  /// samples to appendHistory
  beginHistory(splitMs) {
    this.splitMs = splitMs;
    this.historyMs = -Infinity;
    this.tail = [];
  }

  /// Before the live run takes samples [from, ...) of a record: at its
  /// start, go on from the history run if it ends just there, otherwise
  /// begin the head; then keep the record's samples within the head
  keepHead(startMs, rate, samples, from) {
    const dt = 1000 / rate;
    const t = startMs + from * dt;
    if (this.head === undefined) {
      this.head = null;
      const h = this.historyRun;
      if (h.applicable && sameRate(rate, h.rate) && Math.abs(h.nextMs - t) <= dt / 2) {
        this.liveRun.setState(h.state());
        return;
      }
      const d = settleMs(this.filter, rate);
      if (!d) return;
      const w = this.colMs;
      this.head = { startMs: t, endMs: Math.ceil((t + HEAD_SETTLES * d) / w) * w, records: [], open: true };
    }
    const head = this.head;
    if (!head?.open) return;
    const to = Math.min(samples.length, Math.ceil((head.endMs - startMs) / dt - 1e-9));
    if (to > from) head.records.push({ startMs: startMs + from * dt, rate, samples: Float64Array.from(samples.subarray(from, to)) });
    if (to < samples.length) head.open = false;
  }

  /// Filter the head again going on from the history run, when that ends
  /// just before it: its columns are made again, with the history samples
  /// they hold (the tail)
  joinHead() {
    const head = this.head;
    const h = this.historyRun;
    if (!head?.records.length || !h.applicable) return;
    const first = head.records[0];
    const dt = 1000 / first.rate;
    if (!sameRate(first.rate, h.rate) || Math.abs(h.nextMs - head.startMs) > dt / 2) return;
    const w = this.colMs;
    const kA = Math.floor(head.startMs / w);
    const last = head.records[head.records.length - 1];
    const kB = Math.floor((last.startMs + (last.samples.length - 1) * (1000 / last.rate)) / w);
    for (let k = kA; k <= kB; k++) {
      const s = this.find(k);
      if (s < 0) continue;
      this.min[s] = Infinity;
      this.max[s] = -Infinity;
      this.n[s] = 0;
      this.sum[s] = 0;
    }
    for (const p of this.tail) {
      const from = Math.max(0, Math.ceil((kA * w - p.startMs) / p.dt - 1e-9));
      if (from < p.values.length) this.add(p.startMs, p.dt, p.values, from, p.values.length);
    }
    const run = new FilterRun(this.filter);
    run.setState(h.state());
    for (const r of head.records) this.add(r.startMs, 1000 / r.rate, run.run(r.startMs, r.rate, r.samples), 0, r.samples.length);
    if (head.open) this.liveRun.setState(run.state());
    this.head = null;
    this.tail = [];
  }

  /// Add a record of history: only its samples before splitMs, and after
  /// the latest history sample taken (records sent again on a reconnect)
  appendHistory(startMs, rate, samples) {
    if (!(rate > 0) || !samples.length) return;
    const dt = 1000 / rate;
    const i = firstAfter(this.historyMs, startMs, dt);
    const end = Math.min(samples.length, Math.ceil((this.splitMs - startMs) / dt - 1e-9));
    if (i >= end) return;
    this.take(this.historyRun, startMs, rate, samples, i, end);
    this.historyMs = startMs + (end - 1) * dt;
    if (this.head) this.joinHead();
    if (!this.rate) this.rate = rate;
    this.version += 1;
  }

  /// Take in the columns of another HeliData, as after a span or line
  /// length change: exact when these columns are as wide or wider (column
  /// durations are powers of two apart), otherwise each old column lands
  /// in the new one holding its start
  absorb(other) {
    for (let s = 0; s < other.cap; s++) {
      const k = other.k[s];
      if (Number.isNaN(k) || !other.n[s]) continue;
      const d = this.claim(Math.floor((k * other.colMs) / this.colMs));
      if (d < 0) continue;
      if (other.min[s] < this.min[d]) this.min[d] = other.min[s];
      if (other.max[s] > this.max[d]) this.max[d] = other.max[s];
      this.n[d] += other.n[s];
      this.sum[d] += other.sum[s];
    }
    if (other.latestMs > this.latestMs) {
      this.latestMs = other.latestMs;
      this.rate = other.rate;
      // filtered the same: the live run goes on, with no fresh start
      if (this.liveRun && other.liveRun && other.filter.id === this.filter.id) {
        this.liveRun.setState(other.liveRun.state());
        this.head = null;
      }
    }
    this.earliestMs = Math.min(this.earliestMs, other.earliestMs);
    this.version += 1;
  }

  /// Samples [from, to) of a record into their columns, through `run`
  /// when filtering
  take(run, startMs, rate, samples, from, to) {
    const dt = 1000 / rate;
    if (!run) {
      this.add(startMs, dt, samples, from, to);
      return;
    }
    const out = run.run(startMs, rate, samples, from, to);
    const t = startMs + from * dt;
    this.add(t, dt, out, 0, to - from);
    if (run === this.historyRun) {
      // history in the split's column, for joinHead to put back
      const a = Math.max(0, Math.ceil((Math.floor(this.splitMs / this.colMs) * this.colMs - t) / dt - 1e-9));
      if (a < out.length) this.tail.push({ startMs: t + a * dt, dt, values: out.slice(a) });
    }
  }

  /// Samples [from, to) of a record into their columns
  add(startMs, dt, samples, from, to) {
    this.earliestMs = Math.min(this.earliestMs, startMs + from * dt);
    const w = this.colMs;
    let k = NaN;
    let s = -1;
    for (let i = from; i < to; i++) {
      const ki = Math.floor((startMs + i * dt) / w);
      if (ki !== k) {
        k = ki;
        s = this.claim(k);
      }
      if (s < 0) continue;
      const v = samples[i];
      if (v < this.min[s]) this.min[s] = v;
      if (v > this.max[s]) this.max[s] = v;
      this.n[s] += 1;
      this.sum[s] += v;
    }
  }

  /// The slot holding column k with data in it, or -1
  find(k) {
    const s = super.find(k);
    return s >= 0 && this.n[s] ? s : -1;
  }

  /// The columns of [t0, t1): {mean, half} of their samples, half being
  /// the larger distance of the extremes from the mean; null with none
  stats(t0, t1) {
    const w = this.colMs;
    let n = 0;
    let sum = 0;
    let mn = Infinity;
    let mx = -Infinity;
    for (let k = Math.ceil(t0 / w), kB = Math.ceil(t1 / w) - 1; k <= kB; k++) {
      const s = this.find(k);
      if (s < 0) continue;
      n += this.n[s];
      sum += this.sum[s];
      if (this.min[s] < mn) mn = this.min[s];
      if (this.max[s] > mx) mx = this.max[s];
    }
    if (!n) return null;
    const mean = sum / n;
    return { mean, half: Math.max(mx - mean, mean - mn) };
  }
}

/// The column duration for lines lineMs long drawn at up to `pixels`
/// device pixels: at least one column per pixel
export function heliColumnMs(lineMs, pixels) {
  return columnMs(lineMs, Math.max(1024, pixels));
}

/// Draws a HeliData, as lines of the span ending now
///
/// options: {spanMs, lineMs, onHover(ms|null, [t0, t1] while dragging,
///           {marks, x, y}: the phase marks near the pointer and its place
///           on the canvas, CSS px, when not dragging), onSelect(t0, t1)}
export class Helicorder {
  constructor(container, options) {
    this.el = container;
    this.spanMs = options.spanMs;
    this.lineMs = options.lineMs;
    this.onHover = options.onHover || (() => {});
    this.onSelect = options.onSelect || (() => {});
    this.selection = null; // [t0, t1] marked on the lines, or null
    this.drag = null; // {id, x, y, t, moved, before} while a press selects
    this.data = null;
    this.gain = 1;
    this.marks = []; // phase marks, by time: [{ms, phase, text}]
    this.markVersion = 0;
    this.canvas = document.createElement("canvas");
    Object.assign(this.canvas.style, {
      display: "block",
      width: "100%",
      height: "100%",
      cursor: "crosshair",
      touchAction: "none", // a drag selects; the pane does not scroll
    });
    this.el.append(this.canvas);
    this.colors = { ...COLORS, lines: [...LINE_COLORS] };
    this.readColors();
    this.marginL = MARGIN_L; // wide enough for the local zone's name, set in draw
    this.drawn = ""; // what the canvas shows, to skip a redraw that changes nothing
    this.lastDraw = 0;
    this.timer = null;
    this.raf = 0;
    this.resizer = new ResizeObserver(() => this.request(true));
    this.resizer.observe(this.canvas);
    // a new line starts on the clock, without data
    this.clock = setInterval(() => this.request(), 1000);
    this.canvas.addEventListener("pointerdown", (e) => this.pressDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.pressMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.pressUp(e));
    this.canvas.addEventListener("pointercancel", (e) => {
      if (this.drag?.id === e.pointerId) this.cancelDrag();
    });
    this.canvas.addEventListener("pointerleave", () => {
      if (!this.drag) this.onHover(null);
    });
  }

  /// Mark predicted phase arrivals on the lines: [{ms, phase ("P" or "S"),
  /// text}], the text for the hover; replaces those marked
  setMarkers(marks) {
    const next = newMarks(this.marks, marks);
    if (!next) return;
    this.marks = next;
    this.markVersion++;
    this.request(true);
  }

  /// The phase marks near time t on the lines, for the hover
  marksAt(t) {
    if (t === null || !this.marks.length) return [];
    return marksNear(this.marks, t, (MARKER_HIT * this.lineMs) / this.layout().w);
  }

  /// Mark [t0, t1] on the lines (an array), or nothing (null)
  setSelection(range) {
    this.selection = range;
    this.request(true);
  }

  /// Give up a selection being dragged, as Esc does; true when there was one
  cancelDrag() {
    if (!this.drag) return false;
    this.selection = this.drag.before;
    this.drag = null;
    this.onHover(null);
    this.request(true);
    return true;
  }

  pressDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const t = this.timeAt(e);
    if (t === null) return;
    e.preventDefault();
    capturePointer(this.canvas, e);
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t, moved: false, before: this.selection };
  }

  pressMove(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) {
      if (!d) {
        const t = this.timeAt(e);
        const box = this.canvas.getBoundingClientRect();
        this.onHover(t, null, { marks: this.marksAt(t), x: e.clientX - box.left, y: e.clientY - box.top });
      }
      return;
    }
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_PX) return;
    d.moved = true;
    const t = this.timeAt(e, true);
    this.selection = selectionRange(d.t, t, true);
    this.onHover(t, this.selection);
    this.request(true);
  }

  pressUp(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    this.drag = null;
    const [t0, t1] = selectionRange(d.t, this.timeAt(e, true), d.moved);
    this.selection = [t0, t1];
    this.onHover(e.pointerType === "mouse" ? this.timeAt(e) : null);
    this.request(true);
    this.onSelect(t0, t1);
  }

  /// Show `data` (a HeliData, or null)
  setData(data) {
    this.data = data;
    this.onHover(null);
    this.request(true);
  }

  /// Scale the traces by `gain` (1 is the automatic scale)
  setGain(gain) {
    this.gain = gain;
    this.request(true);
  }

  /// Take the colours from the page's CSS; until the container is in the
  /// document it has none, so they are read again at the first draw
  readColors() {
    this.colorsRead = this.el.isConnected;
    const css = getComputedStyle(this.el);
    for (const name of Object.keys(COLORS)) {
      this.colors[name] = css.getPropertyValue(`--plot-${name}`).trim() || COLORS[name];
    }
    const lines = colorList(css.getPropertyValue("--trace-colors"));
    this.colors.lines = lines.length
      ? lines
      : LINE_COLORS.map((c, i) => css.getPropertyValue(`--heli-${i + 1}`).trim() || c);
    this.colors.select = css.getPropertyValue("--heli-select").trim() || SELECT_COLOR;
  }

  /// Redraw in the page's current colours (after a theme change)
  setColors() {
    this.readColors();
    this.request(true);
  }

  /// Draw again soon: at once when `now`, otherwise at most every REDRAW_MS
  request(now = false) {
    if (now) this.drawn = "";
    if (this.raf || this.timer) {
      if (!now || this.raf) return;
      clearTimeout(this.timer);
      this.timer = null;
    }
    const wait = now ? 0 : Math.max(0, this.lastDraw + REDRAW_MS - performance.now());
    const go = () => {
      this.timer = null;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.draw();
      });
    };
    if (wait) this.timer = setTimeout(go, wait);
    else go();
  }

  /// Geometry of the plot in CSS px: {x, y, w, h, pitch, first, count}
  layout() {
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    const { first, count } = lineLayout(this.spanMs, this.lineMs, Date.now());
    const w = Math.max(1, W - this.marginL - MARGIN_R);
    const h = Math.max(1, H - MARGIN_T - MARGIN_B);
    return { x: this.marginL, y: MARGIN_T, w, h, pitch: h / count, first, count, W, H };
  }

  /// The middle of the line holding time t, in client px, or null when no
  /// line holds it
  clientYOf(t) {
    const g = this.layout();
    const i = Math.floor((t - g.first) / this.lineMs);
    if (i < 0 || i >= g.count) return null;
    return this.canvas.getBoundingClientRect().top + g.y + (i + 0.5) * g.pitch;
  }

  /// The time under a pointer event, or null outside the lines; when
  /// `clamp`, the nearest time on the lines instead
  timeAt(e, clamp = false) {
    const r = this.canvas.getBoundingClientRect();
    const g = this.layout();
    let px = e.clientX - r.left - g.x;
    let line = Math.floor((e.clientY - r.top - g.y) / g.pitch);
    if (clamp) {
      px = Math.max(0, Math.min(g.w, px));
      line = Math.max(0, Math.min(g.count - 1, line));
    }
    if (px < 0 || px > g.w || line < 0 || line >= g.count) return null;
    return g.first + line * this.lineMs + (px / g.w) * this.lineMs;
  }

  draw() {
    this.lastDraw = performance.now();
    if (!this.canvas.isConnected || !this.canvas.clientWidth) return;
    if (!this.colorsRead) this.readColors();
    const dpr = window.devicePixelRatio || 1;
    const zone = localLabel(Date.now());
    const mctx = this.canvas.getContext("2d");
    mctx.font = FONT;
    this.marginL = Math.max(MARGIN_L, Math.ceil(mctx.measureText(zone).width) + 10);
    const g = this.layout();
    const bw = Math.round(g.W * dpr);
    const bh = Math.round(g.H * dpr);
    const key = `${bw} ${bh} ${g.first} ${this.data?.version} ${this.gain} ${zone} ${this.selection} ${this.markVersion}`;
    if (key === this.drawn && this.data) return;
    this.drawn = key;
    const c = this.canvas;
    if (c.width !== bw || c.height !== bh) {
      c.width = bw;
      c.height = bh;
    }
    const ctx = c.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.scale(dpr, dpr);
    this.drawGrid(ctx, g, zone);
    if (this.selection) this.drawSelection(ctx, g);
    if (this.data) this.drawLines(ctx, g, dpr);
    if (this.marks.length) this.drawMarks(ctx, g);
  }

  /// Each phase mark as a tick across its line's band, labeled P or S at
  /// its top where the lines are far enough apart
  drawMarks(ctx, g) {
    const lineMs = this.lineMs;
    const label = g.pitch >= MARK_LABEL_PITCH;
    ctx.font = FONT;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    for (const m of this.marks) {
      const i = Math.floor((m.ms - g.first) / lineMs);
      if (i < 0 || i >= g.count) continue;
      const x = g.x + ((m.ms - g.first - i * lineMs) / lineMs) * g.w;
      const top = g.y + i * g.pitch;
      ctx.fillStyle = markColor(this.colors, m);
      ctx.fillRect(x - 0.75, top, 1.5, g.pitch);
      if (label) ctx.fillText(m.phase, x + 2, top);
    }
  }

  /// The selection, a band across each line it covers
  drawSelection(ctx, g) {
    const [t0, t1] = this.selection;
    const lineMs = this.lineMs;
    ctx.fillStyle = this.colors.select;
    for (let i = 0; i < g.count; i++) {
      const a = Math.max(t0, g.first + i * lineMs);
      const b = Math.min(t1, g.first + (i + 1) * lineMs);
      if (b <= a) continue;
      const xa = g.x + ((a - g.first - i * lineMs) / lineMs) * g.w;
      const xb = g.x + ((b - g.first - i * lineMs) / lineMs) * g.w;
      ctx.fillRect(xa, g.y + i * g.pitch, Math.max(1, xb - xa), g.pitch);
    }
  }

  /// Minute ticks along the top and down the plot, and each line's start
  /// time: local on the left (headed `zone`), UTC on the right
  drawGrid(ctx, g, zone) {
    const lineMs = this.lineMs;
    const step = TICKS.find((s) => (g.w * s) / lineMs >= 50) || lineMs;
    ctx.font = FONT;
    ctx.lineWidth = 1;
    ctx.strokeStyle = this.colors.grid;
    ctx.fillStyle = this.colors.muted;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.beginPath();
    for (let t = 0; t <= lineMs + 1; t += step) {
      const x = Math.round(g.x + (t / lineMs) * g.w) + 0.5;
      ctx.moveTo(x, g.y);
      ctx.lineTo(x, g.y + g.h);
      ctx.textAlign = t === 0 ? "left" : t + step > lineMs + 1 ? "right" : "center";
      ctx.fillText(t === 0 ? "0 min" : `${Math.round(t / 6e4)}`, x, g.y - 3);
    }
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(zone, g.x - 6, g.y - 3);
    ctx.textAlign = "left";
    ctx.fillText("UTC", g.x + g.w + 6, g.y - 3);
    // line start times, as many as fit
    ctx.textBaseline = "middle";
    const every = Math.max(1, Math.ceil(14 / g.pitch));
    for (let i = 0; i < g.count; i++) {
      const t = g.first + i * lineMs;
      if (Math.round(t / lineMs) % every) continue;
      ctx.fillStyle = this.colors.lines[Math.round(t / lineMs) % this.colors.lines.length];
      const y = g.y + (i + 0.5) * g.pitch;
      ctx.textAlign = "right";
      ctx.fillText(hhmm(t, true), g.x - 6, y);
      ctx.textAlign = "left";
      ctx.fillText(hhmm(t, false), g.x + g.w + 6, y);
    }
    ctx.strokeStyle = this.colors.frame;
    ctx.strokeRect(g.x + 0.5, g.y + 0.5, g.w - 1, g.h - 1);
  }

  /// Each line demeaned, all at one scale: the median line's half range
  /// fills FILL of the line spacing (times the gain)
  drawLines(ctx, g, dpr) {
    const d = this.data;
    const lineMs = this.lineMs;
    const lines = [];
    for (let i = 0; i < g.count; i++) {
      const t0 = g.first + i * lineMs;
      lines.push({ t0, stats: d.stats(t0, t0 + lineMs) });
    }
    const halves = lines.filter((l) => l.stats && l.stats.half > 0).map((l) => l.stats.half).sort((a, b) => a - b);
    if (!halves.length) return;
    const median = halves[halves.length >> 1];
    const perUnit = (this.gain * FILL * g.pitch) / median; // CSS px per count
    const clip = CLIP * g.pitch;
    const w = d.colMs;
    // a gap breaks the line: more than two empty columns, or a sample interval
    const gapMs = Math.max(2 * w, d.rate > 0 ? 1500 / d.rate : 0) + 1e-6;
    ctx.save();
    ctx.beginPath();
    ctx.rect(g.x, g.y - g.pitch, g.w, g.h + 2 * g.pitch);
    ctx.clip();
    ctx.lineWidth = 1;
    ctx.lineJoin = "bevel";
    const pxPerMs = (g.w * dpr) / lineMs; // device px
    for (let i = 0; i < g.count; i++) {
      const { t0, stats } = lines[i];
      if (!stats) continue;
      const cy = g.y + (i + 0.5) * g.pitch;
      const y = (v) => cy - Math.max(-clip, Math.min(clip, (v - stats.mean) * perUnit));
      ctx.strokeStyle = this.colors.lines[Math.round(t0 / lineMs) % this.colors.lines.length];
      ctx.beginPath();
      // columns merged per device pixel into one vertical stroke, drawn in
      // the direction the line moves from the previous pixel, joined; a
      // pixel holding a single sample is drawn at that sample's own time
      let px = NaN;
      let lo = 0;
      let hi = 0;
      let n = 0; // samples in the pixel
      let tFirst = 0; // time of the pixel's first column
      let lastT = -Infinity;
      let prevMid = NaN; // the previous pixel's middle value, NaN after a gap
      let open = false;
      const emit = () => {
        const x = g.x + (n === 1 ? (tFirst + w / 2 - t0) * pxPerMs : px + 0.5) / dpr;
        const mid = (lo + hi) / 2;
        const down = prevMid > mid;
        if (open) ctx.lineTo(x, y(down ? hi : lo));
        else ctx.moveTo(x, y(down ? hi : lo));
        if (lo !== hi) ctx.lineTo(x, y(down ? lo : hi));
        open = true;
        prevMid = mid;
      };
      for (let k = Math.ceil(t0 / w), kB = Math.ceil((t0 + lineMs) / w) - 1; k <= kB; k++) {
        const s = d.find(k);
        if (s < 0) continue;
        const t = k * w;
        if (t - lastT > gapMs && !Number.isNaN(px)) {
          emit();
          open = false;
          px = NaN;
          prevMid = NaN;
        }
        lastT = t;
        const p = Math.floor((t - t0) * pxPerMs);
        if (p !== px) {
          if (!Number.isNaN(px)) emit();
          px = p;
          lo = d.min[s];
          hi = d.max[s];
          n = d.n[s];
          tFirst = t;
        } else {
          if (d.min[s] < lo) lo = d.min[s];
          if (d.max[s] > hi) hi = d.max[s];
          n += d.n[s];
        }
      }
      if (!Number.isNaN(px)) emit();
      ctx.stroke();
    }
    ctx.restore();
  }

  destroy() {
    clearInterval(this.clock);
    clearTimeout(this.timer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.resizer.disconnect();
    this.canvas.remove();
  }
}

/// The samples of one stream over [t0, t1], for a closer look at a
/// selection on a helicorder or a trace.  As HeliData, time splits at splitMs: append
/// (live records and the traces' samples) takes samples from it on, and
/// appendHistory (asked of the server) samples before it, so the two never
/// hold a sample twice.  Samples are kept from a sample before t0 to one
/// after t1, so lines reach the edges.  Samples skipped as covering times
/// already held are kept apart, in `overlaps`, as TraceData's layers are.
export class SnippetData {
  constructor(t0, t1, splitMs) {
    this.t0 = t0;
    this.t1 = t1;
    this.splitMs = splitMs;
    this.chunks = []; // {startMs, rate, samples}, in time order
    this.overlaps = []; // layers of overlapping samples, each a list as chunks
    this.latestMs = -Infinity; // the latest sample appended
    this.historyFrom = -Infinity; // history is taken within these times
    this.historyTo = splitMs;
    this.historyMs = -Infinity; // the latest history sample taken
    this.version = 0; // bumped with every change, for redrawing
    this.cache = null; // {version, id, chunks, overlaps}: the latest view
  }

  /// {chunks, overlaps} filtered (null: as recorded): each stretch without a
  /// gap by one run, started in the steady state for its first sample, or for
  /// overlapping samples going on from those underneath
  view(filter) {
    if (!filter) return this;
    const c = this.cache;
    if (c && c.version === this.version && c.id === filter.id) return c;
    const run = new FilterRun(filter);
    const held = []; // the samples as recorded, with the filter's states
    const chunks = this.chunks.map((ch) => {
      const from = run.state();
      const samples = run.run(ch.startMs, ch.rate, ch.samples);
      held.push({ ...ch, from, z: run.state() });
      return { startMs: ch.startMs, rate: ch.rate, samples };
    });
    const overlaps = this.overlaps.map((layer) => {
      const over = new FilterRun(filter);
      return layer.map((ch) => {
        const joins = sameRate(ch.rate, over.rate) && Math.abs(ch.startMs - over.nextMs) <= 500 / ch.rate;
        const st = joins ? null : stateBefore(held, filter, ch.startMs, ch.rate);
        if (st) over.setState(st);
        return { startMs: ch.startMs, rate: ch.rate, samples: over.run(ch.startMs, ch.rate, ch.samples) };
      });
    });
    this.cache = { version: this.version, id: filter.id, chunks, overlaps };
    return this.cache;
  }

  /// Add a record's samples from splitMs on: those after the latest taken,
  /// and of the others those that overlap samples held (`again`: but for the
  /// very samples held, as TraceData.append)
  append(startMs, rate, samples, again = false) {
    if (!(rate > 0) || !samples.length) return;
    const dt = 1000 / rate;
    const own = startMs < this.splitMs ? Math.ceil((this.splitMs - startMs) / dt - 1e-9) : 0;
    const i = Math.max(own, firstAfter(this.latestMs, startMs, dt));
    this.putOverlap(startMs, rate, samples, own, Math.min(i, samples.length), again);
    if (i >= samples.length) return;
    this.latestMs = startMs + (samples.length - 1) * dt;
    this.put(startMs, rate, samples, i, samples.length);
  }

  /// Add samples from splitMs on that overlap those held, from the traces' layers
  appendOverlap(startMs, rate, samples) {
    const own = startMs < this.splitMs ? Math.ceil(((this.splitMs - startMs) * rate) / 1000 - 1e-9) : 0;
    this.putOverlap(startMs, rate, samples, own, samples.length);
  }

  /// Take over the samples of `old`, all of whose range is loaded, from
  /// before splitMs (append brings the later ones).  Returns the stretches
  /// before splitMs still to be asked for: [[from, to]]
  absorb(old) {
    const from = Math.max(this.t0, old.t0);
    const to = Math.min(this.splitMs, old.t1);
    if (from >= to) return this.t0 < this.splitMs ? [[this.t0, this.splitMs]] : [];
    for (const c of old.chunks) {
      const dt = 1000 / c.rate;
      // cut exactly where a stretch asked for ends or begins
      const a = this.t0 < from ? Math.max(0, Math.ceil((from - c.startMs) / dt - 1e-9)) : 0;
      const b = Math.min(c.samples.length, Math.ceil((to - c.startMs) / dt - 1e-9));
      if (a < b) this.put(c.startMs, c.rate, c.samples, a, b);
    }
    for (const c of old.overlaps.flat()) {
      const dt = 1000 / c.rate;
      const a = this.t0 < from ? Math.max(0, Math.ceil((from - c.startMs) / dt - 1e-9)) : 0;
      this.putOverlap(c.startMs, c.rate, c.samples, a, Math.min(c.samples.length, Math.ceil((to - c.startMs) / dt - 1e-9)));
    }
    const missing = [];
    if (this.t0 < from) missing.push([this.t0, from]);
    if (to < this.splitMs) missing.push([to, this.splitMs]);
    return missing;
  }

  /// Take history for [from, to) from here on
  beginHistory(from, to) {
    this.historyFrom = from > this.t0 ? from : -Infinity; // else a sample before t0 too
    this.historyTo = to;
    this.historyMs = -Infinity;
  }

  /// Add a record of history: its samples within the times being taken, those
  /// after the latest history sample taken and those that overlap samples held
  appendHistory(startMs, rate, samples) {
    if (!(rate > 0) || !samples.length) return;
    const dt = 1000 / rate;
    const own = startMs < this.historyFrom ? Math.ceil((this.historyFrom - startMs) / dt - 1e-9) : 0;
    const i = Math.max(own, firstAfter(this.historyMs, startMs, dt));
    const end = Math.min(samples.length, Math.ceil((this.historyTo - startMs) / dt - 1e-9));
    this.putOverlap(startMs, rate, samples, own, Math.min(i, end));
    if (i >= end) return;
    this.historyMs = startMs + (end - 1) * dt;
    this.put(startMs, rate, samples, i, end);
  }

  /// Keep samples [from, to) of a record, those within a sample of the range,
  /// in `chunks`
  put(startMs, rate, samples, from, to, chunks = this.chunks) {
    const dt = 1000 / rate;
    const a = Math.max(from, Math.ceil((this.t0 - dt - startMs) / dt - 1e-9));
    const b = Math.min(to, Math.floor((this.t1 + dt - startMs) / dt + 1e-9) + 1);
    if (a >= b) return;
    const chunk = { startMs: startMs + a * dt, rate, samples: samples.slice(a, b) };
    let k = chunks.length;
    while (k > 0 && chunks[k - 1].startMs > chunk.startMs) k--;
    chunks.splice(k, 0, chunk);
    this.version += 1;
  }

  /// Keep those of samples [from, to) of a record at times already held, in the
  /// first layer without other samples there; not when one has the same ones
  /// (with `again`, nor when `chunks` has)
  putOverlap(startMs, rate, samples, from, to, again = false, chunks = this.chunks, depth = 0) {
    if (from >= to || depth >= MAX_OVERLAPS) return;
    const dt = 1000 / rate;
    const layer = this.overlaps[depth] || [];
    const t = startMs + from * dt;
    for (const p of coveredPieces(chunks, t, rate, samples.subarray(from, to))) {
      if (!p.covered) continue; // late samples filling a gap: skipped
      const y = samples.subarray(from + p.from, from + p.to);
      const ty = t + p.from * dt;
      if (again && holdsSame(chunks, ty, rate, y)) continue;
      for (const q of coveredPieces(layer, ty, rate, y)) {
        const yq = y.subarray(q.from, q.to);
        const tq = ty + q.from * dt;
        if (!q.covered) {
          this.put(tq, rate, yq, 0, yq.length, layer);
          if (layer.length) this.overlaps[depth] = layer;
        } else if (!holdsSame(layer, tq, rate, yq)) {
          this.putOverlap(tq, rate, yq, 0, yq.length, false, layer, depth + 1);
        }
      }
    }
  }

  /// Whether any sample falls within [t0, t1]
  get empty() {
    return this.emptyIn(this.t0, this.t1);
  }

  /// Whether no sample falls within [t0, t1]
  emptyIn(t0, t1) {
    return !this.chunks.some((c) => c.startMs <= t1 && c.startMs + (c.samples.length - 1) * (1000 / c.rate) >= t0);
  }

  /// The sample nearest t, or null when none is within a sample interval:
  /// {t, value}; filtered by `filter` (view)
  valueAt(t, filter = null) {
    return this.nearest(this.view(filter).chunks, t);
  }

  /// As valueAt, of each layer of overlapping samples with one there
  overlapsAt(t, filter = null) {
    return this.view(filter).overlaps.map((layer) => this.nearest(layer, t)).filter(Boolean);
  }

  nearest(chunks, t) {
    let best = null;
    for (const c of chunks) {
      const dt = 1000 / c.rate;
      if (t < c.startMs - dt || t > c.startMs + c.samples.length * dt) continue;
      const m = Math.min(c.samples.length - 1, Math.max(0, Math.round((t - c.startMs) / dt)));
      const ts = c.startMs + m * dt;
      if (Math.abs(ts - t) <= dt && (!best || Math.abs(ts - t) < Math.abs(best.t - t))) best = { t: ts, value: c.samples[m] };
    }
    return best;
  }
}

const SNIP_L = 64; // CSS px, amplitude labels
const SNIP_R = 12;
const SNIP_T = 8;
const SNIP_B = 32; // the time axis: local over UTC
const SNIP_STEP = 1 / 8; // of the FFT between columns: more than a strip's, as a slow stream has few in a short range
const TAPE_MS = 120; // a spectrogram is made again this long after the view changes
const SNIP_GAP = 8; // between the samples and their spectrogram

/// [t0, t1] made at least minSpan and at most SELECT_MAX_MS long, about its
/// middle, and moved to lie within [lo, hi]
export function fitRange(t0, t1, lo, hi, minSpan = MIN_SPAN_MS) {
  const span = Math.min(Math.max(t1 - t0, minSpan), SELECT_MAX_MS, hi - lo);
  const a = Math.max(lo, Math.min(hi - span, (t0 + t1 - span) / 2));
  return [a, a + span];
}

/// [t0, t1] with its length multiplied by factor, t staying in place, within
/// [lo, hi] as fitRange
export function zoomRange(t0, t1, t, factor, lo, hi, minSpan = MIN_SPAN_MS) {
  const span = Math.min(Math.max((t1 - t0) * factor, minSpan), SELECT_MAX_MS, hi - lo);
  const a = t - ((t - t0) / (t1 - t0)) * span;
  return fitRange(a, a + span, lo, hi, minSpan);
}

/// Draws a SnippetData: its samples over the time viewed, scaled to fit, with an
/// amplitude axis, their spectrogram below when asked, a time axis and, under
/// the pointer, a crosshair
///
/// The time viewed starts as the one selected.  A drag zooms to the time it
/// covers, the wheel or a pinch zooms about the pointer, the middle button,
/// Shift or two fingers pan, and a double-click goes back to the time selected.
///
/// options: {onHover({t, value, overlaps, marks, x, y, range}|null)}: the time and sample
/// under the pointer, the values of any overlapping samples there, the phase
/// marks near it, its place on the canvas, CSS px,
/// and the range being dragged or null; onView(t0, t1): the user zoomed or
/// panned; limits(): the times [lo, hi] the view is kept within
export class Snippet {
  constructor(container, options = {}) {
    this.el = container;
    this.onHover = options.onHover || (() => {});
    this.onView = options.onView || (() => {});
    this.limits = options.limits || (() => this.home);
    this.data = null;
    this.home = [0, 1]; // the time selected
    this.t0 = 0; // the time viewed
    this.t1 = 1;
    this.drag = null; // a stretch being dragged: {id, x, t, to, moved}
    this.pointers = new Map(); // those panning, or two pinching: id -> {x, y}
    this.pinch = null;
    this.lastTap = null; // a touch let go without moving: {at, x, y}
    this.hoverT = null;
    this.hoverY = null;
    this.hoverPoint = null; // where the pointer was then: {clientX, clientY}
    this.filter = null; // from parseFilter
    this.spectro = false; // the spectrogram shown
    this.tape = null; // {data, version, t0, t1, tape}: the latest spectrogram
    this.tapeTimer = null;
    this.marks = []; // phase marks, by time: [{ms, phase, text}]
    this.markVersion = 0;
    this.canvas = document.createElement("canvas");
    Object.assign(this.canvas.style, { display: "block", width: "100%", height: "100%", cursor: "crosshair", touchAction: "none" });
    this.el.append(this.canvas);
    this.colors = { ...COLORS };
    this.readColors();
    this.drawn = "";
    this.raf = 0;
    this.resizer = new ResizeObserver(() => this.request(true));
    this.resizer.observe(this.canvas);
    const on = (name, fn) => this.canvas.addEventListener(name, fn, name === "wheel" ? { passive: false } : undefined);
    on("pointerdown", (e) => this.onDown(e));
    on("pointermove", (e) => this.onMove(e));
    on("pointerup", (e) => this.onUp(e));
    on("pointercancel", (e) => this.onUp(e, true));
    on("pointerleave", (e) => {
      if (e.pointerType === "mouse" && !this.drag && !this.pointers.size) this.hoverAt(null);
    });
    on("wheel", (e) => this.onWheel(e));
    on("dblclick", () => this.reset());
    // the middle button pans: no autoscroll, and no paste on Linux
    for (const name of ["mousedown", "auxclick"]) on(name, (e) => e.button === 1 && e.preventDefault());
  }

  /// Show `data` (a SnippetData, or null), the time selected [t0, t1]
  setData(data, t0 = data?.t0, t1 = data?.t1) {
    this.data = data;
    this.tape = null;
    this.drag = null;
    this.pointers.clear();
    this.pinch = null;
    this.canvas.style.cursor = "crosshair";
    if (data) {
      this.home = [t0, t1];
      this.t0 = t0;
      this.t1 = t1;
    }
    if (this.hoverT !== null) {
      this.hoverT = null;
      this.onHover(null);
    }
    this.request(true);
  }

  /// Show `data`, the same stream's over another range, with the view as it is
  replaceData(data) {
    this.data = data;
    this.request(true);
  }

  /// Whether the view is not the time selected
  get zoomed() {
    return this.t0 !== this.home[0] || this.t1 !== this.home[1];
  }

  /// View [t0, t1]
  setView(t0, t1) {
    if (!this.data || (t0 === this.t0 && t1 === this.t1)) return;
    this.t0 = t0;
    this.t1 = t1;
    this.request();
    this.onView(t0, t1);
    if (this.hoverT !== null) this.hoverAt(this.hoverPoint); // another time is under the pointer
  }

  /// Back to the time selected
  reset() {
    this.cancelDrag();
    this.setView(...this.home);
  }

  /// Move the view by ms, within the limits
  panBy(ms) {
    this.setView(...fitRange(this.t0 + ms, this.t1 + ms, ...this.limits(), this.minSpan()));
  }

  /// Zoom about time t; a factor below 1 zooms in
  zoomAbout(t, factor) {
    this.setView(...zoomRange(this.t0, this.t1, t, factor, ...this.limits(), this.minSpan()));
  }

  minSpan() {
    return Math.min(MIN_SPAN_MS, this.home[1] - this.home[0]);
  }

  /// Give up a zoom being dragged, as Esc does; true when there was one
  cancelDrag() {
    if (!this.drag) return false;
    this.drag = null;
    this.hoverAt(null);
    this.request(true);
    return true;
  }

  /// The time at event e, or null outside the plot; `clamp`: the nearest in it
  timeAt(e, clamp = false) {
    const g = this.layout();
    let px = e.clientX - this.canvas.getBoundingClientRect().left - g.x;
    if (clamp) px = Math.max(0, Math.min(g.w, px));
    return px >= 0 && px <= g.w ? this.t0 + (px / g.w) * (this.t1 - this.t0) : null;
  }

  msPerPx() {
    return (this.t1 - this.t0) / this.layout().w;
  }

  onDown(e) {
    if (!this.data) return;
    const touch = e.pointerType === "touch";
    const pan = !touch && (e.button === 1 || (e.button === 0 && e.shiftKey));
    if (!touch && e.button !== 0 && !pan) return;
    const t = this.timeAt(e);
    if (t === null) {
      if (touch) this.hoverAt(null);
      return;
    }
    e.preventDefault();
    if (this.pointers.size >= 2 || (!touch && (this.drag || this.pointers.size))) return;
    capturePointer(this.canvas, e);
    if (pan || this.drag || this.pointers.size) {
      // a second finger turns the first one's drag into a pinch
      const d = this.drag;
      if (d) {
        this.cancelDrag();
        this.pointers.set(d.id, { x: d.toX });
      }
      this.pointers.set(e.pointerId, { x: e.clientX });
      this.lastTap = null;
      this.hoverAt(null);
      if (pan) this.canvas.style.cursor = "grabbing";
      return;
    }
    this.drag = { id: e.pointerId, x: e.clientX, toX: e.clientX, t, to: t, moved: false };
    this.hoverAt(e);
  }

  onMove(e) {
    const p = this.pointers.get(e.pointerId);
    if (p) {
      this.panTo(e, p);
      return;
    }
    const d = this.drag;
    if (d?.id === e.pointerId) {
      d.toX = e.clientX;
      if (Math.abs(e.clientX - d.x) >= DRAG_PX) d.moved = true;
      if (d.moved) {
        d.to = this.timeAt(e, true);
        this.request(true);
      }
      this.hoverAt(e);
    } else if (e.pointerType === "mouse" && !this.pointers.size) this.hoverAt(e);
  }

  onUp(e, cancelled = false) {
    if (this.pointers.delete(e.pointerId)) {
      this.pinch = null;
      if (!this.pointers.size) this.canvas.style.cursor = "crosshair";
      return;
    }
    const d = this.drag;
    if (d?.id !== e.pointerId) return;
    if (cancelled) {
      this.cancelDrag();
      return;
    }
    this.drag = null;
    this.request(true);
    if (d.moved) {
      this.lastTap = null;
      const [a, b] = [Math.min(d.t, d.to), Math.max(d.t, d.to)];
      if (b > a) this.setView(...fitRange(a, b, ...this.limits(), this.minSpan()));
      this.hoverAt(e.pointerType === "mouse" ? e : null);
    } else if (e.pointerType === "touch") {
      // not every browser sends dblclick for two taps
      const tap = this.lastTap;
      this.lastTap = { at: e.timeStamp, x: e.clientX, y: e.clientY };
      if (tap && e.timeStamp - tap.at < DOUBLE_MS && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 30) {
        this.lastTap = null;
        this.reset();
      }
    }
  }

  /// One pointer pans; two pinch to zoom about their midpoint
  panTo(e, p) {
    const dx = e.clientX - p.x;
    p.x = e.clientX;
    if (this.pointers.size === 1) {
      this.panBy(-dx * this.msPerPx());
      return;
    }
    const [a, b] = [...this.pointers.values()];
    const dist = Math.max(10, Math.abs(a.x - b.x));
    const mid = (a.x + b.x) / 2;
    if (this.pinch) {
      this.zoomAbout(this.timeAt({ clientX: this.pinch.mid }, true), this.pinch.dist / dist);
      this.panBy((this.pinch.mid - mid) * this.msPerPx());
    }
    this.pinch = { dist, mid };
  }

  onWheel(e) {
    if (!this.data) return;
    const t = this.timeAt(e);
    if (t === null) return;
    e.preventDefault();
    if (this.drag || this.pointers.size) return;
    if (e.deltaY) this.zoomAbout(t, wheelFactor(e));
  }

  /// Mark predicted phase arrivals: [{ms, phase ("P" or "S"), text}], the
  /// text for the hover; replaces those marked
  setMarkers(marks) {
    const next = newMarks(this.marks, marks);
    if (!next) return;
    this.marks = next;
    this.markVersion++;
    this.request(true);
  }

  /// Draw the samples filtered (null: as recorded)
  setFilter(filter) {
    if ((filter?.id || "") === (this.filter?.id || "")) return;
    this.filter = filter;
    if (this.hoverT !== null) {
      this.hoverT = null;
      this.onHover(null);
    }
    this.request(true);
  }

  /// Show a spectrogram below the samples, or not
  setSpectrogram(on) {
    this.spectro = on;
    if (!on) this.tape = null;
    this.request(true);
  }

  /// The spectrogram of the samples as recorded, whatever the filter, over
  /// the time viewed.  When that or the samples change (history can come in
  /// under live records) it is made again shortly after, not at every step of
  /// a zoom or pan; the latest is drawn meanwhile.
  spectrogram() {
    const d = this.data;
    const p = this.tape;
    if (!p) this.makeTape();
    else if ((p.data !== d || p.version !== d.version || p.t0 !== this.t0 || p.t1 !== this.t1) && !this.tapeTimer) {
      this.tapeTimer = setTimeout(() => {
        this.tapeTimer = null;
        if (!this.data || !this.spectro) return;
        this.makeTape();
        this.request(true);
      }, TAPE_MS);
    }
    return this.tape.tape;
  }

  makeTape() {
    const { data, t0, t1 } = this;
    const tape = new SpectrogramTape(t1 - t0, SNIP_STEP);
    for (const c of data.chunks) {
      if (!sameRate(c.rate, tape.sr)) tape.init(c.rate);
      // half an FFT more at each end, for columns up to the edges
      const pad = tape.n / 2;
      const dt = 1000 / c.rate;
      const a = Math.max(0, Math.floor((t0 - c.startMs) / dt - pad));
      const b = Math.min(c.samples.length, Math.ceil((t1 - c.startMs) / dt + pad) + 1);
      if (a < b) tape.feed({ startMs: c.startMs + a * dt, rate: c.rate, samples: c.samples.subarray(a, b) });
    }
    this.tape = { data, version: data.version, t0, t1, tape };
  }

  readColors() {
    this.colorsRead = this.el.isConnected;
    const css = getComputedStyle(this.el);
    for (const name of Object.keys(COLORS)) {
      this.colors[name] = css.getPropertyValue(`--plot-${name}`).trim() || COLORS[name];
    }
    // the trace in the palette's first colour
    this.colors.trace = colorList(css.getPropertyValue("--trace-colors"))[0] || this.colors.trace;
  }

  /// Redraw in the page's current colours (after a theme change)
  setColors() {
    this.readColors();
    this.request(true);
  }

  /// Draw again at the next frame; `full` even when nothing seems changed
  request(full = false) {
    if (full) this.drawn = "";
    if (!this.raf) {
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.draw();
      });
    }
  }

  /// Geometry in CSS px: the samples' plot {x, y, w, h}, the spectrogram's
  /// top and height {specY, specH} (0 high without one) and the foot of both
  layout() {
    const W = this.canvas.clientWidth;
    const H = this.canvas.clientHeight;
    const all = Math.max(1, H - SNIP_T - SNIP_B);
    const h = this.spectro ? Math.max(1, Math.floor((all - SNIP_GAP) / 2)) : all;
    const specY = SNIP_T + h + SNIP_GAP;
    const foot = SNIP_T + all;
    const specH = this.spectro ? Math.max(1, foot - specY) : 0;
    return { x: SNIP_L, y: SNIP_T, w: Math.max(1, W - SNIP_L - SNIP_R), h, specY, specH, foot, W, H };
  }

  /// The pointer at event e (null: gone): a crosshair and the sample under it
  hoverAt(e) {
    let t = null;
    let x = 0;
    let y = null;
    if (e && this.data) {
      const box = this.canvas.getBoundingClientRect();
      this.hoverPoint = { clientX: e.clientX, clientY: e.clientY };
      x = e.clientX - box.left;
      y = e.clientY - box.top;
      t = this.timeAt(e, !!this.drag?.moved);
    }
    if (t === this.hoverT && (t === null || y === this.hoverY)) return;
    this.hoverT = t;
    this.hoverY = y;
    this.request();
    if (t === null) {
      this.onHover(null);
      return;
    }
    const s = this.data.valueAt(t, this.filter);
    const near = MARKER_HIT * this.msPerPx();
    const value = s && Math.abs(s.t - t) <= near ? s.value : null;
    const overlaps = this.data.overlapsAt(t, this.filter).filter((o) => Math.abs(o.t - t) <= near).map((o) => o.value);
    const d = this.drag;
    const range = d?.moved ? [Math.min(d.t, d.to), Math.max(d.t, d.to)] : null;
    this.onHover({ t, value, overlaps, marks: marksNear(this.marks, t, near), x, y, range });
  }

  draw() {
    const c = this.canvas;
    const d = this.data;
    if (!c.isConnected || !c.clientWidth || !d) return;
    if (!this.colorsRead) this.readColors();
    const dpr = window.devicePixelRatio || 1;
    const g = this.layout();
    const bw = Math.round(g.W * dpr);
    const bh = Math.round(g.H * dpr);
    const key = `${bw} ${bh} ${this.t0} ${this.t1} ${d.version} ${this.hoverT} ${this.markVersion} ${this.filter?.id} ${this.spectro}`;
    if (key === this.drawn) return;
    this.drawn = key;
    if (c.width !== bw || c.height !== bh) {
      c.width = bw;
      c.height = bh;
    }
    const ctx = c.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.scale(dpr, dpr);
    ctx.font = FONT;
    ctx.lineWidth = 1;
    const { t0, t1 } = this;
    const { chunks, overlaps } = d.view(this.filter);
    // the range of the samples shown
    let lo = Infinity;
    let hi = -Infinity;
    for (const ch of [chunks, ...overlaps].flat()) {
      const dt = 1000 / ch.rate;
      const a = Math.max(0, Math.ceil((t0 - ch.startMs) / dt));
      const b = Math.min(ch.samples.length - 1, Math.floor((t1 - ch.startMs) / dt));
      for (let i = a; i <= b; i++) {
        const v = ch.samples[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (lo > hi) {
      lo = -1;
      hi = 1;
    } else if (lo === hi) {
      lo -= 1;
      hi += 1;
    } else {
      const pad = (hi - lo) * 0.05;
      lo -= pad;
      hi += pad;
    }
    const y = (v) => g.y + g.h - ((v - lo) / (hi - lo)) * g.h;
    const x = (t) => g.x + ((t - t0) / (t1 - t0)) * g.w;
    // amplitude grid and labels
    const { step, ticks } = niceTicks(lo, hi, Math.max(2, Math.floor(g.h / 40)));
    ctx.strokeStyle = this.colors.grid;
    ctx.fillStyle = this.colors.muted;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.beginPath();
    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      ctx.moveTo(g.x, yy);
      ctx.lineTo(g.x + g.w, yy);
      ctx.fillText(formatValue(v, step), g.x - 6, yy, g.x - 8); // a long one condensed to fit
    }
    // time grid, and the axis: local over UTC, a date at a new day
    const tStep = timeStep(t1 - t0, g.w);
    const rows = [
      { local: true, y: g.foot + 6, day: dayOf(t0, true) },
      { local: false, y: g.foot + 18, day: dayOf(t0, false) },
    ];
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let t = Math.ceil(t0 / tStep) * tStep; t <= t1; t += tStep) {
      const xx = Math.round(x(t)) + 0.5;
      ctx.moveTo(xx, g.y);
      ctx.lineTo(xx, g.y + g.h);
      for (const r of rows) {
        const day = dayOf(t, r.local);
        const text = day !== r.day ? day : tickLabel(t, tStep, r.local);
        const half = ctx.measureText(text).width / 2;
        // kept off the margin's labels and within the canvas
        ctx.fillText(text, Math.max(g.x + half, Math.min(g.W - half, xx)), r.y);
        r.day = day;
      }
    }
    ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(zoneName(t0) || "Local", g.x - 6, rows[0].y);
    ctx.fillText("UTC", g.x - 6, rows[1].y);
    ctx.strokeStyle = this.colors.frame;
    ctx.strokeRect(g.x + 0.5, g.y + 0.5, g.w - 1, g.h - 1);
    if (g.specH) this.drawSpectrogram(ctx, g);
    // phase marks: a line across the plots, labeled at the samples' foot
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";
    for (const m of this.marks) {
      if (m.ms < t0 || m.ms > t1) continue;
      const xx = Math.round(x(m.ms));
      ctx.fillStyle = markColor(this.colors, m);
      ctx.fillRect(xx, g.y, 1, g.foot - g.y);
      ctx.fillText(m.phase, xx + 3, g.y + g.h - 2);
    }
    // the samples, then those overlapping them
    ctx.save();
    ctx.beginPath();
    ctx.rect(g.x, g.y, g.w, g.h);
    ctx.clip();
    ctx.lineJoin = "bevel";
    ctx.strokeStyle = this.colors.trace;
    this.strokeSamples(ctx, chunks, g, x, y, dpr);
    ctx.strokeStyle = this.colors.overlap;
    ctx.globalAlpha = OVERLAP_ALPHA;
    for (const layer of overlaps) this.strokeSamples(ctx, layer, g, x, y, dpr, true);
    ctx.restore();
    // the stretch being dragged, to zoom to
    if (this.drag?.moved) {
      const a = x(Math.min(this.drag.t, this.drag.to));
      ctx.fillStyle = SELECT_COLOR;
      ctx.fillRect(a, g.y, x(Math.max(this.drag.t, this.drag.to)) - a, g.foot - g.y);
    }
    // the crosshair, and the sample under it
    if (this.hoverT !== null) {
      const xx = Math.round(x(this.hoverT)) + 0.5;
      ctx.strokeStyle = "rgba(207, 34, 46, .55)";
      ctx.beginPath();
      ctx.moveTo(xx, g.y);
      ctx.lineTo(xx, g.foot);
      ctx.stroke();
      const s = d.valueAt(this.hoverT, this.filter);
      if (s && Math.abs(x(s.t) - x(this.hoverT)) <= 4) {
        ctx.fillStyle = this.colors.text;
        ctx.beginPath();
        ctx.arc(x(s.t), y(s.value), 2.5, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  }

  /// Stroke the samples of `chunks` in the plot g, x and y placing a time and
  /// a value in it: one vertical min-max stroke per device pixel, joined, or
  /// each sample where there are fewer than pixels; gaps break the line.  With
  /// `dots`, a sample alone between gaps is marked by a short stroke.
  strokeSamples(ctx, chunks, g, x, y, dpr, dots = false) {
    const { t0, t1 } = this;
    ctx.beginPath();
    const pxPerMs = (g.w * dpr) / (t1 - t0); // device px
    let px = NaN;
    let lo2 = 0;
    let hi2 = 0;
    let n = 0;
    let tFirst = 0;
    let open = false;
    let prevMid = NaN;
    let lastT = -Infinity; // the previous chunk's last sample drawn
    let alone = null; // a sample begun after a gap, while nothing joins it: [x, y]
    const dot = () => {
      if (!dots || !alone) return;
      ctx.moveTo(alone[0], alone[1] - OVERLAP_DOT);
      ctx.lineTo(alone[0], alone[1] + OVERLAP_DOT);
    };
    const emit = () => {
      const xx = n === 1 ? x(tFirst) : g.x + (px + 0.5) / dpr;
      const mid = (lo2 + hi2) / 2;
      const down = prevMid > mid;
      if (open) ctx.lineTo(xx, y(down ? hi2 : lo2));
      else ctx.moveTo(xx, y(down ? hi2 : lo2));
      if (lo2 !== hi2) ctx.lineTo(xx, y(down ? lo2 : hi2));
      alone = !open && lo2 === hi2 ? [xx, y(lo2)] : null;
      open = true;
      prevMid = mid;
    };
    for (const ch of chunks) {
      const dt = 1000 / ch.rate;
      const a = Math.max(0, Math.floor((t0 - ch.startMs) / dt));
      const b = Math.min(ch.samples.length - 1, Math.ceil((t1 - ch.startMs) / dt));
      if (a > b) continue;
      if (ch.startMs + a * dt - lastT > 1.5 * dt && !Number.isNaN(px)) {
        emit(); // a gap: the line breaks
        dot();
        alone = null;
        open = false;
        px = NaN;
        prevMid = NaN;
      }
      lastT = ch.startMs + b * dt;
      for (let i = a; i <= b; i++) {
        const t = ch.startMs + i * dt;
        const v = ch.samples[i];
        const p = Math.floor((t - t0) * pxPerMs);
        if (p !== px) {
          if (!Number.isNaN(px)) emit();
          px = p;
          lo2 = v;
          hi2 = v;
          n = 1;
          tFirst = t;
        } else {
          if (v < lo2) lo2 = v;
          if (v > hi2) hi2 = v;
          n += 1;
        }
      }
    }
    if (!Number.isNaN(px)) emit();
    dot();
    ctx.stroke();
  }

  drawSpectrogram(ctx, g) {
    const d = this.data;
    const tape = this.spectrogram();
    const box = { x: g.x, y: g.specY, w: g.w, h: g.specH };
    drawSpectrogram(ctx, tape, this.colors, box, this.t0, this.t1);
    if (tape.lo !== undefined && tape.lo !== null) return;
    if (d.emptyIn(this.t0, this.t1)) return; // the page says so
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = this.colors.muted;
    ctx.fillText("Too few samples for a spectrogram", g.x + g.w / 2, g.specY + g.specH / 2);
  }

  destroy() {
    clearTimeout(this.tapeTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.resizer.disconnect();
    this.canvas.remove();
  }
}
