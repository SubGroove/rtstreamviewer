// defaults.toml: the flat TOML the page reads, and the URL parameters it gives
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultParams, parseToml } from "../www/lib/defaults.js";

test("keys, values, comments and arrays", () => {
  const t = parseToml(`# Real time stream viewer defaults
streams = [
  "IU_*_00_B_H_Z",   # a pattern
  'II_PFO_00_B_H_Z', # a literal string
]
depth = "PT10M"
phases = true
smooth=false
proto = 3
eventrefresh = 1_200
"quoted key" = "tab\\there \\u00e9"
spectro = "all"
`);
  assert.deepEqual(t, {
    streams: ["IU_*_00_B_H_Z", "II_PFO_00_B_H_Z"],
    depth: "PT10M",
    phases: true,
    smooth: false,
    proto: 3,
    eventrefresh: 1200,
    "quoted key": "tab\there é",
    spectro: "all",
  });
  assert.deepEqual(parseToml(""), {});
  assert.deepEqual(parseToml("\r\n# only a comment\r\nphases = true\r\n"), { phases: true });
});

test("a defaults file with a pattern and a flag", () => {
  const p = defaultParams(parseToml('phases = true\nstreams = ["*_*_*_*_*_*"]\n'));
  assert.equal(p.get("streams"), "*_*_*_*_*_*");
  assert.equal(p.get("phases"), "1");
});

test("the event rule's lists", () => {
  const p = defaultParams(parseToml("eventdist = [1, 10.5]\neventmag = [2, 3.5, 5]\n"));
  assert.equal(p.get("eventdist"), "1,10.5");
  assert.equal(p.get("eventmag"), "2,3.5,5");
});

test("URL parameter values", () => {
  const p = defaultParams({ streams: ["A_B", "C_D"], phases: false, proto: 3, heli: [], depth: "PT1H" });
  assert.equal(p.get("streams"), "A_B,C_D");
  assert.equal(p.get("phases"), "0");
  assert.equal(p.get("proto"), "3");
  assert.equal(p.get("heli"), "");
  assert.equal(p.get("depth"), "PT1H");
});

test("mistakes name their line", () => {
  const bad = (text, re) => assert.throws(() => parseToml(text), re);
  bad("[http.stream_viewer_defaults]\nphases = true", /line 1: tables are not supported/);
  bad("phases = true\nstreams = IU_*", /line 2: expected a value/);
  bad("phases = yes", /line 1: expected a value/);
  bad('depth = "PT10M', /unterminated string/);
  bad("a = 1\na = 2", /line 2: a is set twice/);
  bad("a = 1 2", /unexpected text after the value of a/);
  bad('streams = ["A" "B"]', /expected , or \]/);
  bad("x = {a = 1}", /inline tables are not supported/);
  bad("http.x = 1", /dotted keys/);
  bad('s = """long"""', /multi-line strings/);
  bad("phases true", /expected = after phases/);
});
