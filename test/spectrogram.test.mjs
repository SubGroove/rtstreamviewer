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

const { SpectrogramTape } = await import("../www/lib/spectrogram.js");
const { SnippetData } = await import("../www/lib/helicorder.js");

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
