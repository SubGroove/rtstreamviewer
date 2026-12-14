// Decoding checked against libmseed: test/data holds records from libmseed's
// test suite, and reference.jsonl what libmseed reads from each record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeRecord, recordLength } from "../www/lib/mseed.js";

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
