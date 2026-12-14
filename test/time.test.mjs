// Local and UTC time labels
process.env.TZ = "America/Denver";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dayOf, formatLocalTime, formatTime, localLabel, tickLabel } from "../www/lib/plot.js";

const T = Date.UTC(2026, 11, 14, 3, 4, 5, 678); // 2026-12-13 20:04:05.678 MST

test("local and UTC times and days", () => {
  assert.equal(formatTime(T), "2026-12-14 03:04:05.678");
  assert.equal(formatLocalTime(T), "2026-12-13 20:04:05.678");
  assert.equal(dayOf(T, false), "2026-12-14");
  assert.equal(dayOf(T, true), "2026-12-13");
});

test("tick labels, local or UTC", () => {
  assert.equal(tickLabel(T, 6e4), "03:04");
  assert.equal(tickLabel(T, 6e4, true), "20:04");
  assert.equal(tickLabel(T, 1000, true), "20:04:05");
  assert.equal(tickLabel(T, 100, true), "20:04:05.678");
});

test("the local label names the zone, following daylight time", () => {
  assert.match(localLabel(T), /^Local \((MST|GMT-7)\)$/);
  assert.match(localLabel(Date.UTC(2026, 6, 1)), /^Local \((MDT|GMT-6)\)$/);
});
