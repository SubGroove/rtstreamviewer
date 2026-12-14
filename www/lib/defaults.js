// The real time stream viewer's defaults, defaults.toml beside the page: the
// parameters of its URL as TOML keys.  Only the flat part of TOML is read:
// comments, `key = value` lines, basic and literal strings, integers,
// floats, booleans, and arrays of those (over several lines, with a
// trailing comma); a table header or an inline table is an error.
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

/// A TOML document of keys and values, as an object; throws an Error
/// naming the line of the first mistake
export function parseToml(text) {
  const src = text.replace(/^﻿/, "");
  let i = 0;
  const out = {};

  const line = () => src.slice(0, i).split("\n").length;
  const fail = (why) => {
    throw new Error(`line ${line()}: ${why}`);
  };
  const spaces = () => {
    while (src[i] === " " || src[i] === "\t") i++;
  };
  const comment = () => {
    if (src[i] === "#") while (i < src.length && src[i] !== "\n") i++;
  };
  /// Spaces, newlines and comments (inside arrays and between lines)
  const blank = () => {
    for (;;) {
      spaces();
      comment();
      if (src[i] === "\n" || src[i] === "\r") i++;
      else return;
    }
  };

  const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  const string = () => {
    const q = src[i];
    if (src.startsWith(q.repeat(3), i)) fail("multi-line strings are not supported");
    i++;
    let s = "";
    for (;;) {
      const c = src[i];
      if (c === undefined || c === "\n" || c === "\r") fail("unterminated string");
      i++;
      if (c === q) return s;
      if (c === "\\" && q === '"') {
        const e = src[i++];
        if (e in ESCAPES) s += ESCAPES[e];
        else if (e === "u" || e === "U") {
          const n = e === "u" ? 4 : 8;
          const hex = src.slice(i, i + n);
          if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) fail("bad \\u escape");
          s += String.fromCodePoint(parseInt(hex, 16));
          i += n;
        } else fail(`bad escape \\${e ?? ""}`);
      } else s += c;
    }
  };

  const key = () => {
    if (src[i] === '"' || src[i] === "'") return string();
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
    if (!m) fail("expected a key");
    i += m[0].length;
    return m[0];
  };

  const value = () => {
    const c = src[i];
    if (c === '"' || c === "'") return string();
    if (c === "[") {
      i++;
      const list = [];
      for (;;) {
        blank();
        if (src[i] === "]") {
          i++;
          return list;
        }
        list.push(value());
        blank();
        if (src[i] === ",") i++;
        else if (src[i] !== "]") fail("expected , or ] in the array");
      }
    }
    if (c === "{") fail("inline tables are not supported");
    const m = /^(true|false|[+-]?(?:inf|nan)|[+-]?[0-9][0-9_]*(?:\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9][0-9_]*)?)(?=[\s,\]#]|$)/.exec(
      src.slice(i),
    );
    if (!m) fail("expected a value: a \"string\", a number, true, false or an [array]");
    i += m[0].length;
    if (m[1] === "true") return true;
    if (m[1] === "false") return false;
    return Number(m[1].replace(/_/g, "").replace(/inf/, "Infinity").replace(/nan/, "NaN"));
  };

  for (;;) {
    blank();
    if (i >= src.length) return out;
    if (src[i] === "[") fail("tables are not supported: write the keys alone, without a [header]");
    const k = key();
    if (src[i] === ".") fail("dotted keys are not supported");
    spaces();
    if (src[i] !== "=") fail(`expected = after ${k}`);
    i++;
    spaces();
    if (Object.hasOwn(out, k)) fail(`${k} is set twice`);
    out[k] = value();
    spaces();
    comment();
    if (i < src.length && src[i] !== "\n" && src[i] !== "\r") fail(`unexpected text after the value of ${k}`);
  }
}

/// The defaults as URL parameter values (strings): arrays are joined with
/// commas, booleans are 1 or 0, numbers are written out
export function defaultParams(table) {
  const p = new URLSearchParams();
  const put = (v) => (typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  for (const [k, v] of Object.entries(table)) p.set(k, Array.isArray(v) ? v.map(put).join(",") : put(v));
  return p;
}
