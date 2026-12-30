// Decoding checked against libmseed: test/data holds records from libmseed's
// test suite, and reference.jsonl what libmseed reads from each record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeRecord, finiteRuns, recordLength } from "../www/lib/mseed.js";

const dir = new URL("./data/", import.meta.url);
const refs = readFileSync(new URL("reference.jsonl", dir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const files = [...new Set(refs.map((r) => r.file))];

/// Split a file into records with recordLength
function records(bytes) {
  const out = [];
  for (let off = 0; off < bytes.length; ) {
    const len = recordLength(bytes.subarray(off));
    assert.ok(len > 0, `record length at ${off}`);
    out.push(bytes.subarray(off, off + len));
    off += len;
  }
  return out;
}

for (const file of files) {
  test(file, () => {
    const recs = records(new Uint8Array(readFileSync(new URL(file, dir))));
    const expect = refs.filter((r) => r.file === file);
    assert.equal(recs.length, expect.length, "record count");
    expect.forEach((ref, i) => {
      assert.equal(recs[i].length, ref.reclen, `record ${i} length`);
      const r = decodeRecord(recs[i]);
      if (ref.type === "t") {
        assert.equal(r, null, "text records carry no samples");
        return;
      }
      assert.equal(r.key, ref.sid.replace(/^FDSN:/, ""));
      // libmseed's start time in ns, to the sub-millisecond
      assert.ok(Math.abs(r.startMs - Number(BigInt(ref.startNs) / 1000n) / 1000) < 1e-3, `record ${i} start ${r.startMs}`);
      assert.ok(Math.abs(r.rate - ref.rate) < 1e-9 * ref.rate, `record ${i} rate`);
      assert.equal(r.samples.length, ref.count);
      assert.ok(Math.abs(r.samples[0] - ref.first) <= 1e-6 * Math.max(1, Math.abs(ref.first)), `record ${i} first`);
      assert.ok(Math.abs(r.samples.at(-1) - ref.last) <= 1e-6 * Math.max(1, Math.abs(ref.last)), `record ${i} last`);
      const sum = r.samples.reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(sum - ref.sum) <= 1e-4 * Math.max(1, Math.abs(ref.sum)), `record ${i} sum ${sum} vs ${ref.sum}`);
    });
  });
}

test("partial headers need more bytes", () => {
  const bytes = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed2", dir)));
  assert.equal(recordLength(bytes.subarray(0, 40)), null);
  const v3 = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed3", dir)));
  assert.equal(recordLength(v3.subarray(0, 39)), null);
  assert.equal(recordLength(v3.subarray(0, 40)), 507);
});

for (const file of ["reference-testdata-steim1.mseed2", "reference-testdata-steim2.mseed2"]) {
  test(`${file}: a wrong Xn does not lose the record, as in libmseed`, () => {
    const bytes = new Uint8Array(readFileSync(new URL(file, dir))).slice(0, 512);
    const good = decodeRecord(bytes);
    bytes[64 + 8] ^= 0x7f; // the first frame's Xn
    assert.deepEqual(decodeRecord(bytes).samples, good.samples);
  });
}

test("a corrupt Steim record is refused", () => {
  const bytes = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed2", dir))).slice(0, 512);
  bytes.fill(0, 64, 68); // the first frame's control word: none of its differences
  assert.throws(() => decodeRecord(bytes), /samples decoded/);
});

test("a miniSEED 2 data offset outside the record is refused", () => {
  const bytes = new Uint8Array(readFileSync(new URL("reference-testdata-steim2.mseed2", dir))).slice(0, 512);
  bytes[44] = 0;
  bytes[45] = 0;
  assert.throws(() => decodeRecord(bytes), /data offset/);
});

/// A miniSEED 2 record header, big-endian, with blockettes [type, fill(DataView, offset)]
function v2Header(length, blockettes) {
  const bytes = new Uint8Array(length);
  const dv = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("000001D ANMO 00BHZIU"));
  dv.setUint16(20, 2026);
  dv.setUint16(22, 5);
  bytes[39] = blockettes.length;
  dv.setUint16(46, 48);
  blockettes.forEach(([type, fill], i) => {
    const off = 48 + 12 * i;
    dv.setUint16(off, type);
    dv.setUint16(off + 2, i + 1 < blockettes.length ? off + 12 : 0);
    fill(dv, off);
  });
  return bytes;
}

const b1000 = (power) => [1000, (dv, off) => {
  dv.setUint8(off + 4, 3); // INT32
  dv.setUint8(off + 5, 1);
  dv.setUint8(off + 6, power);
}];

test("a record's length waits for blockette 1000 wherever it is", () => {
  const bytes = v2Header(4096, [[100, (dv, off) => dv.setFloat32(off + 4, 100)], b1000(12)]);
  for (let n = 0; n < 68; n++) assert.equal(recordLength(bytes.subarray(0, n)), null, `${n} bytes`);
  assert.equal(recordLength(bytes.subarray(0, 68)), 4096);
  assert.equal(recordLength(bytes), 4096);
  assert.equal(recordLength(v2Header(512, []).subarray(0, 48)), 512, "none to wait for");
});

test("a miniSEED 2 rate multiplier of 0 leaves the factor's rate", () => {
  const rate = (factor, mult) => {
    const bytes = v2Header(512, [b1000(9)]);
    const dv = new DataView(bytes.buffer);
    dv.setUint16(30, 2); // samples
    dv.setInt16(32, factor);
    dv.setInt16(34, mult);
    dv.setUint16(44, 64);
    return decodeRecord(bytes)?.rate;
  };
  assert.equal(rate(100, 0), 100);
  assert.equal(rate(-10, 0), 0.1);
  assert.equal(rate(100, 1), 100);
  assert.equal(rate(0, 1), undefined);
  assert.equal(rate(0, 0), undefined);
});

test("samples that are not finite cut a record", () => {
  const rec = (samples) => ({ key: "XX_A__B_H_Z", startMs: 1000, rate: 10, samples, endMs: 1000 + (samples.length - 1) * 100, recordLength: 512 });
  const cut = (...y) => finiteRuns(rec(Float32Array.from(y))).map((r) => [r.startMs, r.endMs, ...r.samples]);
  assert.deepEqual(cut(NaN, 1, 2, Infinity, NaN, 3, -Infinity), [[1100, 1200, 1, 2], [1500, 1500, 3]]);
  assert.deepEqual(cut(NaN, NaN), []);
  const parts = finiteRuns(rec(Float64Array.of(1, NaN, 2)));
  assert.notEqual(parts[0].samples.buffer, parts[1].samples.buffer, "each can be transferred");
  for (const y of [Int32Array.of(1, 2), Float32Array.of(1, 2)]) {
    const r = rec(y);
    assert.equal(finiteRuns(r)[0], r, "whole as it is");
  }
});
