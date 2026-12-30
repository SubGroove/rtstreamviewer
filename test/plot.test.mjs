// Amplitude labels
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatValue, niceTicks } from "../www/lib/plot.js";

const labels = (lo, hi, count = 4) => {
  const { step, ticks } = niceTicks(lo, hi, count);
  return ticks.map((v) => formatValue(v, step));
};

test("ticks far from zero are labeled apart", () => {
  assert.deepEqual(labels(1234500, 1234600, 3), ["1234500", "1234550", "1234600"]);
  assert.deepEqual(labels(123456730, 123456830, 2), ["123456750", "123456800"]);
  const ranges = [
    [-250040, -249960],
    [99990, 100030],
    [101325.1, 101325.9],
    [123456700, 123461000],
    [123456730, 123456830],
    [-123456830, -123456730],
    [2.1e9 - 300, 2.1e9 + 300],
    [1.23456789e12 - 50, 1.23456789e12 + 50],
    [0.00051, 0.000511],
  ];
  for (const [lo, hi] of ranges) {
    const all = labels(lo, hi);
    assert.ok(all.length > 1);
    assert.equal(new Set(all).size, all.length, all.join(" "));
  }
});

test("other labels are short", () => {
  assert.deepEqual(labels(-1000000, 1000000), ["-1.0e+6", "-5.0e+5", "0", "5.0e+5", "1.0e+6"]);
  assert.equal(formatValue(1250000, 10000), "1.25e+6");
  assert.equal(formatValue(0.0002, 0.0001), "2.0e-4");
  assert.equal(formatValue(12.5, 0.5), "12.5");
  assert.equal(formatValue(0, 100), "0");
});
