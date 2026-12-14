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
