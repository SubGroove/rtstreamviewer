// miniSEED 2 and 3 record decoding for the real time stream viewer.
//
// decodeRecord(bytes) turns one record into {key, startMs, rate, samples,
// endMs, recordLength}, where key is "NET_STA_LOC_B_S_SS" (an FDSN source
// ID without its "FDSN:" prefix), times are epoch milliseconds (fractional,
// so sub-millisecond start times survive) and samples is an Int32Array,
// Float32Array or Float64Array.  Records without samples (text, unknown
// encodings, zero samples) decode to null.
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

const DAY_MS = 86400000;
const utf8 = new TextDecoder();

/// Bytes as a DataView over the same memory
function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to)).trim();

/// Epoch milliseconds for a year, day of year and time of day
function epochMs(year, doy, hour, min, sec) {
  return Date.UTC(year, 0, 1) + (doy - 1) * DAY_MS + ((hour * 60 + min) * 60 + sec) * 1000;
}

/// Whether bytes start with a miniSEED 3 header
function isMseed3(bytes) {
  return bytes.length >= 3 && bytes[0] === 0x4d && bytes[1] === 0x53 && bytes[2] === 3;
}

/// miniSEED 2 header byte order: true for little-endian.  Like libmseed,
/// taken from whether the start year and day are sane read big-endian.
function v2LittleEndian(dv) {
  const year = dv.getUint16(20, false);
  const day = dv.getUint16(22, false);
  return !(year >= 1900 && year <= 2100 && day >= 1 && day <= 366);
}

/// The blockettes of a miniSEED 2 record that are within `bytes`:
/// {b1000: {encoding, bigEndian, recordLength}, b1001: {usec}, b100: {rate},
/// partial: the chain goes on past them}
function v2Blockettes(bytes, dv, le) {
  const found = {};
  let off = dv.getUint16(46, le);
  const count = bytes[39];
  for (let i = 0; i < count && off >= 48; i++) {
    if (off + 8 > bytes.length) {
      found.partial = true;
      break;
    }
    const type = dv.getUint16(off, le);
    if (type === 1000) {
      found.b1000 = {
        encoding: bytes[off + 4],
        bigEndian: bytes[off + 5] === 1,
        recordLength: 2 ** bytes[off + 6],
      };
    } else if (type === 1001) {
      found.b1001 = { usec: dv.getInt8(off + 5) };
    } else if (type === 100) {
      found.b100 = { rate: dv.getFloat32(off + 4, le) };
    }
    const next = dv.getUint16(off + 2, le);
    if (next <= off) break;
    off = next;
  }
  return found;
}

/// The length of the record at the start of `bytes`, or null when more
/// bytes are needed to tell.  A miniSEED 2 record without blockette 1000 is
/// taken to be 512 bytes, the SeedLink v3 size.
export function recordLength(bytes) {
  if (isMseed3(bytes)) {
    if (bytes.length < 40) return null;
    const dv = view(bytes);
    return 40 + bytes[33] + dv.getUint16(34, true) + dv.getUint32(36, true);
  }
  if (bytes.length < 48) return null;
  const dv = view(bytes);
  const { b1000, partial } = v2Blockettes(bytes, dv, v2LittleEndian(dv));
  if (b1000) return b1000.recordLength;
  return partial ? null : 512; // blockette 1000 may be still to come
}

/// Nominal miniSEED 2 sample rate from the header's factor and multiplier; a
/// multiplier of 0 is left out, as in libmseed
function v2Rate(factor, mult) {
  if (factor > 0 && mult > 0) return factor * mult;
  if (factor > 0 && mult < 0) return -factor / mult;
  if (factor < 0 && mult > 0) return -mult / factor;
  if (factor < 0 && mult < 0) return 1 / (factor * mult);
  if (mult === 0 && factor !== 0) return factor > 0 ? factor : -1 / factor;
  return 0;
}

/// Decode one miniSEED 2 or 3 record; null when it carries no samples
export function decodeRecord(bytes) {
  return isMseed3(bytes) ? decodeV3(bytes) : decodeV2(bytes);
}

function decodeV2(bytes) {
  if (bytes.length < 48) throw new Error("miniSEED 2 record shorter than its header");
  const dv = view(bytes);
  const le = v2LittleEndian(dv);
  const sta = ascii(bytes, 8, 13);
  const loc = ascii(bytes, 13, 15);
  const chan = ascii(bytes, 15, 18);
  const net = ascii(bytes, 18, 20);
  const count = dv.getUint16(30, le);
  const blk = v2Blockettes(bytes, dv, le);
  if (!blk.b1000) return null; // the encoding is unknown
  const recLen = blk.b1000.recordLength;
  let startMs =
    epochMs(dv.getUint16(20, le), dv.getUint16(22, le), bytes[24], bytes[25], bytes[26]) +
    dv.getUint16(28, le) / 10;
  const correction = dv.getInt32(40, le);
  if (correction && !(bytes[36] & 0x02)) startMs += correction / 10;
  if (blk.b1001) startMs += blk.b1001.usec / 1000;
  const rate = blk.b100?.rate || v2Rate(dv.getInt16(32, le), dv.getInt16(34, le));
  if (count === 0 || !(rate > 0)) return null;
  const dataOffset = dv.getUint16(44, le);
  if (dataOffset < 48 || dataOffset >= recLen) throw new Error(`miniSEED 2 data offset ${dataOffset} is outside the record`);
  const data = bytes.subarray(dataOffset, Math.min(recLen, bytes.length));
  const samples = decodeSamples(blk.b1000.encoding, data, count, !blk.b1000.bigEndian);
  if (!samples) return null;
  const key = `${net}_${sta}_${loc}_${channelParts(chan)}`;
  return record(key, startMs, rate, samples, recLen);
}

/// "BHZ" as "B_H_Z"; a channel code that is not three characters is kept
function channelParts(chan) {
  return chan.length === 3 ? `${chan[0]}_${chan[1]}_${chan[2]}` : chan;
}

function decodeV3(bytes) {
  if (bytes.length < 40) throw new Error("miniSEED 3 record shorter than its header");
  const dv = view(bytes);
  const sidLen = bytes[33];
  const extraLen = dv.getUint16(34, true);
  const dataLen = dv.getUint32(36, true);
  const recLen = 40 + sidLen + extraLen + dataLen;
  if (bytes.length < recLen) throw new Error("miniSEED 3 record shorter than its lengths");
  const sid = utf8.decode(bytes.subarray(40, 40 + sidLen));
  const key = sid.startsWith("FDSN:") ? sid.slice(5) : sid;
  const startMs =
    epochMs(dv.getUint16(8, true), dv.getUint16(10, true), bytes[12], bytes[13], bytes[14]) +
    dv.getUint32(4, true) / 1e6;
  const r = dv.getFloat64(16, true);
  const rate = r < 0 ? -1 / r : r;
  const count = dv.getUint32(24, true);
  if (count === 0 || !(rate > 0)) return null;
  const from = 40 + sidLen + extraLen;
  const enc = bytes[15];
  const samples = decodeSamples(enc, bytes.subarray(from, from + dataLen), count, enc !== 10 && enc !== 11);
  if (!samples) return null;
  return record(key, startMs, rate, samples, recLen);
}

function record(key, startMs, rate, samples, recordLength) {
  return {
    key,
    startMs,
    rate,
    samples,
    endMs: startMs + ((samples.length - 1) * 1000) / rate,
    recordLength,
  };
}

/// A decoded record as records of finite samples only: itself when all are,
/// else one for each run between those that are NaN or infinite (a gap to
/// what draws them; one would spoil every filtered value, mean and spectrum
/// after it), each with samples of its own.  None when no sample is finite.
export function finiteRuns(rec) {
  const y = rec.samples;
  if (y instanceof Int32Array || y.every(Number.isFinite)) return [rec];
  const out = [];
  for (let i = 0; i < y.length; ) {
    if (!Number.isFinite(y[i])) {
      i++;
      continue;
    }
    const from = i;
    while (i < y.length && Number.isFinite(y[i])) i++;
    out.push(record(rec.key, rec.startMs + (from * 1000) / rec.rate, rec.rate, y.slice(from, i), rec.recordLength));
  }
  return out;
}

/// Samples for an encoding, or null when it is not one we decode.  `le` is
/// the byte order of the data: from blockette 1000 in miniSEED 2; in
/// miniSEED 3 little-endian, except Steim, which is always big-endian.
function decodeSamples(encoding, data, count, le) {
  const dv = view(data);
  const need = (bytesPer) => {
    if (data.length < count * bytesPer) throw new Error(`Data shorter than ${count} samples`);
  };
  switch (encoding) {
    case 1: {
      need(2);
      const out = new Int32Array(count);
      for (let i = 0; i < count; i++) out[i] = dv.getInt16(i * 2, le);
      return out;
    }
    case 3: {
      need(4);
      const out = new Int32Array(count);
      for (let i = 0; i < count; i++) out[i] = dv.getInt32(i * 4, le);
      return out;
    }
    case 4: {
      need(4);
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = dv.getFloat32(i * 4, le);
      return out;
    }
    case 5: {
      need(8);
      const out = new Float64Array(count);
      for (let i = 0; i < count; i++) out[i] = dv.getFloat64(i * 8, le);
      return out;
    }
    case 10:
    case 11:
      return decodeSteim(encoding === 10 ? 1 : 2, data, count, le);
    default:
      return null;
  }
}

/// Sign-extend the low `bits` of v
const signed = (v, bits) => (v << (32 - bits)) >> (32 - bits);

/// Steim 1 or 2 frames: differences, integrated from the first frame's X0.
/// The last sample is not checked against Xn: libmseed only warns when
/// they differ, and some dataloggers write Xn wrong.  Steim is defined
/// big-endian; for
/// little-endian miniSEED 2 (`le`) libmseed swaps each 32-bit word, and each
/// 16-bit Steim 1 difference, but leaves 8-bit differences in byte order.
function decodeSteim(level, data, count, le) {
  const dv = view(data);
  const frames = Math.floor(data.length / 64);
  const out = new Int32Array(count);
  let n = 0; // samples written
  let x0 = 0;
  let last = 0;
  const put = (d) => {
    if (n >= count) return;
    // the first difference is to the previous record's last sample: X0 stands in
    last = n === 0 ? x0 : last + d;
    out[n++] = last;
  };
  for (let f = 0; f < frames && n < count; f++) {
    const base = f * 64;
    const ctrl = dv.getUint32(base, le);
    let w = 1;
    if (f === 0) {
      x0 = dv.getInt32(base + 4, le);
      w = 3; // X0, then Xn
    }
    for (; w < 16 && n < count; w++) {
      const nib = (ctrl >>> (30 - 2 * w)) & 3;
      if (nib === 0) continue;
      const at = base + w * 4;
      const word = dv.getUint32(at, le) | 0;
      if (nib === 1) {
        for (let b = 0; b < 4; b++) put(dv.getInt8(at + b));
      } else if (level === 1) {
        if (nib === 2) {
          put(dv.getInt16(at, le));
          put(dv.getInt16(at + 2, le));
        } else {
          put(word);
        }
      } else {
        const dnib = word >>> 30;
        if (nib === 2) {
          if (dnib === 1) put(signed(word, 30));
          else if (dnib === 2) {
            put(signed(word >> 15, 15));
            put(signed(word, 15));
          } else if (dnib === 3) {
            put(signed(word >> 20, 10));
            put(signed(word >> 10, 10));
            put(signed(word, 10));
          } else throw new Error("Steim 2: bad difference nibble");
        } else if (dnib === 0) {
          for (let s = 24; s >= 0; s -= 6) put(signed(word >> s, 6));
        } else if (dnib === 1) {
          for (let s = 25; s >= 0; s -= 5) put(signed(word >> s, 5));
        } else if (dnib === 2) {
          for (let s = 24; s >= 0; s -= 4) put(signed(word >> s, 4));
        } else throw new Error("Steim 2: bad difference nibble");
      }
    }
  }
  if (n !== count) throw new Error(`Steim ${level}: ${n} samples decoded, header says ${count}`);
  return out;
}
