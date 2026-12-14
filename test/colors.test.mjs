// Colour lists from CSS values (the trace palettes)
import { test } from "node:test";
import assert from "node:assert/strict";
import { colorList } from "../www/lib/plot.js";

test("colorList splits at commas outside parentheses", () => {
  assert.deepEqual(colorList(" #1f4f8f, #c62828 ,red"), ["#1f4f8f", "#c62828", "red"]);
  assert.deepEqual(colorList("rgb(0, 0, 0), hsl(120 50% 50% / .5), color-mix(in srgb, red 50%, blue)"), [
    "rgb(0, 0, 0)",
    "hsl(120 50% 50% / .5)",
    "color-mix(in srgb, red 50%, blue)",
  ]);
});

test("colorList of nothing is empty", () => {
  assert.deepEqual(colorList(""), []);
  assert.deepEqual(colorList("  "), []);
  assert.deepEqual(colorList(undefined), []);
  assert.deepEqual(colorList("#000,,"), ["#000"]);
});
