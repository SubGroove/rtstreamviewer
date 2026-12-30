// SeedLink v3 and v4 over WebSocket for the real time stream viewer: framing,
// stream discovery and data sessions that reconnect and resume.
//
// The WebSocket is read as a byte stream: a server may split a frame over
// messages or put several frames in one (ringserver-nt sends each write as
// a message).  Nothing here touches the DOM, so it runs in a worker and
// under Node.  The miniSEED decoder is passed in ({decodeRecord,
// recordLength}, from mseed.js) instead of imported, so that a worker can
// load both with the same cache-busting query.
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

const REPLY_TIMEOUT_MS = 15000; // without a reply, or more of it
const LIST_TIMEOUT_MS = 60000; // for the stream list: a long one, sent as one message, shows no progress
const PIPELINE = 32; // commands sent ahead of their replies, when allowed
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;
const TALLY_MS = 10000; // the packets received are counted in the log this often
const MAX_LINE = 4096;
const MAX_FRAME = 16 << 20; // a longer frame or record is a corrupt header
const FUTURE_MS = 60000; // a record ending further ahead of the clock gives no resume point

// ---------------------------------------------------------------- stream ids

/// A stream key is "NET_STA_LOC_B_S_SS", or "NET_STA_LOC_B_S_SS:LABEL" for a
/// labeled copy (selected in SeedLink v4 with "SELECT LOC_B_S_SS:LABEL")
export function baseId(id) {
  const i = id.indexOf(":");
  return i < 0 ? id : id.slice(0, i);
}

export function labelOf(id) {
  const i = id.indexOf(":");
  return i < 0 ? "" : id.slice(i + 1);
}

/// The RegExp source for a glob: * any run of characters, ? one, and
/// [abc], [a-z] or [!abc] (also [^abc]) one of a set; `any` is what a
/// wildcard may stand for.  A [ without its ] is literal, and a range the
/// wrong way round ([Z-A]) holds no characters.
function globSource(glob, any = ".") {
  const esc = (c) => c.replace(/[.+^${}()|[\]\\*?\-]/g, "\\$&");
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") out += `${any}*`;
    else if (c === "?") out += any;
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end < 0) {
        out += "\\[";
        continue;
      }
      let set = glob.slice(i + 1, end);
      const negate = set[0] === "!" || set[0] === "^";
      if (negate) set = set.slice(1);
      // ranges kept, everything else literal; [] matches nothing in a RegExp, [^] anything
      let body = "";
      for (let k = 0; k < set.length; k++) {
        if (set[k + 1] === "-" && k + 2 < set.length) {
          if (set[k] <= set[k + 2]) body += `${esc(set[k])}-${esc(set[k + 2])}`;
          k += 2;
        } else body += esc(set[k]);
      }
      // a set stands for one character a wildcard could: never ":" in a stream pattern
      const exclude = any === "." ? "" : any.slice(2, -1);
      out += negate ? `[^${body}${exclude}]` : exclude ? `(?:(?![${exclude}])[${body}])` : `[${body}]`;
      i = end;
    } else out += esc(c);
  }
  return out;
}

/// A whole-key, case-insensitive RegExp for a stream pattern with *, ? and
/// [...] wildcards.  The wildcards do not match ":", so a pattern selects
/// labeled copies only where it names the label: IU_* selects no labeled
/// copies, *:LL selects the LL ones.
export function streamPattern(glob) {
  return new RegExp(`^${globSource(glob, "[^:]")}$`, "i");
}

/// The characters of a channel code, a [set] counting as one
function chanUnits(chan) {
  const units = [];
  for (let i = 0; i < chan.length; i++) {
    const end = chan[i] === "[" ? chan.indexOf("]", i + 2) : -1;
    if (end > 0) {
      units.push(chan.slice(i, end + 1));
      i = end;
    } else units.push(chan[i]);
  }
  return units;
}

/// The stream pattern for network, station, location and channel codes,
/// each of which may hold wildcards: NET_STA_LOC_B_S_SS.  An empty code
/// stands for any; a location of "--" for the empty one.  A channel of
/// exactly three characters, such as BHZ, BH? or BH[ZNE], has its band,
/// source and subsource split (B_H_Z); any other is taken as written (B_H_Z,
/// B*, *).  A label, a code or *, selects those labeled copies (":LABEL"
/// after the channel), as does a ":LABEL" typed after the channel itself;
/// with neither, only streams without a label match.
export function codesPattern({ net = "", sta = "", loc = "", chan = "", label = "" } = {}) {
  const code = (v) => v.trim().toUpperCase();
  let c = code(chan);
  let lab = code(label) ? `:${code(label)}` : "";
  const colon = c.indexOf(":");
  if (colon >= 0) {
    lab ||= c.slice(colon);
    c = c.slice(0, colon);
  }
  const units = chanUnits(c);
  // a three-character channel, each a character, ? or [set], is band, source
  // and subsource; anything else is taken as written
  if (units.length === 3 && !units.includes("*")) c = units.join("_");
  else if (!c) c = "*";
  const l = code(loc);
  return `${code(net) || "*"}_${code(sta) || "*"}_${l === "--" ? "" : l || "*"}_${c}${lab}`;
}

/// Stream patterns and IDs that select `ids`, as few as the streams' codes
/// allow.  Every pattern matches, of `streams` (stream IDs, the server's
/// list), only streams in `ids` or in `selected` (a Set, those selected
/// already), and between them the entries match all of `ids`.  A code that
/// is the same throughout stays as it is, so one stream gives its own ID.
/// Labels are never put under a wildcard, and an ID that does not have six
/// plain codes is given as it is.
export function compactPatterns(ids, streams, selected = new Set()) {
  const picked = new Set(ids);
  const out = [];
  const byLabel = new Map(); // label -> the picked IDs' codes
  for (const id of picked) {
    const globs = baseId(id).split("_");
    if (globs.length !== 6 || !globs.every((g) => /^[A-Z0-9-]*$/i.test(g))) {
      out.push(id);
      continue;
    }
    const label = labelOf(id);
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(globs);
  }

  // the streams a pattern may match: all with its label, or those of its
  // network or station when it names them
  const index = new Map();
  const put = (key, id) => (index.has(key) ? index.get(key).push(id) : index.set(key, [id]));
  for (const id of streams) {
    const label = labelOf(id).toUpperCase();
    const [net, sta] = baseId(id).toUpperCase().split("_");
    put(`${label}:`, id);
    put(`${label}:${net}`, id);
    put(`${label}:${net}_${sta}`, id);
  }
  const plain = (g) => !/[*?[]/.test(g);
  const allowed = (globs, label) => {
    const [net, sta] = globs;
    const scope = !plain(net) ? "" : !plain(sta) ? net : `${net}_${sta}`;
    const re = streamPattern(globs.join("_") + (label && `:${label}`));
    return (index.get(`${label}:${scope}`.toUpperCase()) || []).every((id) => picked.has(id) || selected.has(id) || !re.test(id));
  };
  const grouped = (entries, keyOf) => {
    const groups = new Map();
    for (const e of entries) {
      const key = keyOf(e);
      if (groups.has(key)) groups.get(key).push(e);
      else groups.set(key, [e]);
    }
    return [...groups.values()];
  };

  for (const [label, list] of byLabel) {
    let entries = list;
    // subsource, source, band, location, station, network: entries alike but
    // for one code become one, under a wildcard or a [set]
    for (let f = 5; f >= 0; f--) {
      entries = grouped(entries, (e) => e.with(f, "").join("_")).flatMap((group) => {
        if (group.length < 2) return group;
        const codes = group.map((e) => e[f]).sort();
        const single = codes.every((c) => /^[A-Z0-9]$/i.test(c));
        const tries = [f > 2 && single ? "?" : "*"];
        if (single) tries.push(`[${codes.join("")}]`);
        for (const glob of tries) {
          const e = group[0].with(f, glob);
          if (allowed(e, label)) return [e];
        }
        return group;
      });
    }
    // several entries for all of a location, station or network, or for
    // every stream, become one
    for (const n of [3, 2, 1, 0]) {
      entries = grouped(entries, (e) => e.slice(0, n).join("_")).flatMap((group) => {
        const head = group[0].slice(0, n);
        if (group.length < 2 || !head.every(plain)) return group;
        const e = [...head, ...["*", "*", "*", "*"].slice(n)]; // as codesPattern has them
        return allowed(e, label) ? [e] : group;
      });
    }
    for (const e of entries) out.push(e.join("_") + (label && `:${label}`));
  }
  return out.sort();
}

/// Split "NET_STA_LOC_B_S_SS" into station "NET_STA" and the rest
export function splitId(id) {
  const parts = baseId(id).split("_");
  if (parts.length < 6) return null;
  return { station: `${parts[0]}_${parts[1]}`, rest: parts.slice(2).join("_"), parts };
}

/// The v3 selector "LLCCC" for a stream, or null when the codes do not fit
export function v3Selector(id) {
  if (labelOf(id)) return null; // v3 cannot select labels
  const s = splitId(id);
  if (!s) return null;
  const [, , loc, b, src, sub] = s.parts;
  if (b.length !== 1 || src.length !== 1 || sub.length !== 1 || loc.length > 2) return null;
  return `${loc === "" ? "--" : loc.padStart(2, "-")}${b}${src}${sub}`;
}

/// A SeedLink v4 time: ISO 8601 UTC without offset or milliseconds
export function v4Time(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19);
}

/// A SeedLink v3 time: "YYYY,MM,DD,hh,mm,ss" UTC
export function v3Time(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return [d.getUTCFullYear(), p(d.getUTCMonth() + 1), p(d.getUTCDate()), p(d.getUTCHours()), p(d.getUTCMinutes()), p(d.getUTCSeconds())].join(",");
}

// ---------------------------------------------------------------- framing

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEX6 = /^[0-9A-Fa-f]{6}$/;

/// Bytes received, cut into reply lines and frames.  A frame's payload is a
/// view into the reader's buffer, valid until the next push.
export class FrameReader {
  /// `recordLength` (from mseed.js) is needed only for v3 data frames
  constructor(recordLength = null) {
    this.recordLength = recordLength;
    this.buf = new Uint8Array(1 << 16);
    this.start = 0;
    this.end = 0;
  }

  get length() {
    return this.end - this.start;
  }

  /// Add a WebSocket message (ArrayBuffer, typed array or string)
  push(data) {
    const bytes =
      typeof data === "string" ? encoder.encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    if (this.start === this.end) this.start = this.end = 0;
    if (this.end + bytes.length > this.buf.length) {
      const live = this.length;
      if (live + bytes.length <= this.buf.length && this.start > 0) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        const bigger = new Uint8Array(Math.max(this.buf.length * 2, live + bytes.length));
        bigger.set(this.buf.subarray(this.start, this.end));
        this.buf = bigger;
      }
      this.start = 0;
      this.end = live;
    }
    this.buf.set(bytes, this.end);
    this.end += bytes.length;
  }

  /// The next line without its CR LF, or null until one is complete
  takeLine() {
    const nl = this.buf.subarray(this.start, this.end).indexOf(0x0a);
    if (nl < 0) {
      if (this.length > MAX_LINE) throw new Error("Unexpected data from server");
      return null;
    }
    let to = this.start + nl;
    const next = to + 1;
    if (to > this.start && this.buf[to - 1] === 0x0d) to -= 1;
    const line = decoder.decode(this.buf.subarray(this.start, to));
    this.start = next;
    return line;
  }

  /// The next frame, or {line} for a text line where a frame was expected,
  /// or null until one is complete.  Frames:
  ///   v4 {format, subformat, seq (BigInt), station, payload}
  ///   v3 {seq (number), info (bool), payload}
  takeFrame(version) {
    const b = this.buf;
    const s = this.start;
    const avail = this.length;
    if (avail < 2) return null;
    if (version === 4 && b[s] === 0x53 && b[s + 1] === 0x45) {
      if (avail < 17) return null;
      const dv = new DataView(b.buffer, b.byteOffset + s, 17);
      const len = dv.getUint32(4, true);
      const idLen = b[s + 16];
      if (len > MAX_FRAME) throw new Error("Bad SeedLink v4 frame length");
      const total = 17 + idLen + len;
      if (avail < total) return null;
      const frame = {
        format: String.fromCharCode(b[s + 2]),
        subformat: String.fromCharCode(b[s + 3]),
        seq: dv.getBigUint64(8, true),
        station: decoder.decode(b.subarray(s + 17, s + 17 + idLen)),
        payload: b.subarray(s + 17 + idLen, s + total),
      };
      this.start += total;
      return frame;
    }
    if (version === 3 && b[s] === 0x53 && b[s + 1] === 0x4c) {
      if (avail < 8) return null;
      const head = String.fromCharCode(...b.subarray(s + 2, s + 8));
      const info = head.startsWith("INFO");
      if (!info && !HEX6.test(head)) throw new Error("Bad SeedLink v3 frame header");
      const len = this.recordLength(b.subarray(s + 8, this.end));
      if (len !== null && (len < 40 || len > MAX_FRAME)) throw new Error("Bad miniSEED record length");
      if (len === null || avail < 8 + len) return null;
      const frame = {
        seq: info ? -1 : parseInt(head, 16),
        info,
        payload: b.subarray(s + 8, s + 8 + len),
      };
      this.start += 8 + len;
      return frame;
    }
    const line = this.takeLine();
    return line === null ? null : { line };
  }
}

// ---------------------------------------------------------------- the socket

/// `log`, a function taking a line of text, with credentials masked: those of
/// an AUTH command sent ("> AUTH ..."), or repeated in a reply or an error
function maskedLog(log) {
  return (text) => log(text.replace(/((?:^> AUTH\s+\S+|\bAUTH\s+(?:USERPASS|JWT))\s).*/is, "$1***"));
}

const noLog = () => {};

/// A WebSocket carrying SeedLink: commands and replies, then frames.
/// `log` is told of the connection, every command and reply, and the text
/// lines among the data, but not of the data (see maskedLog).
export class Wire {
  constructor(ws, version, recordLength, log = noLog) {
    this.ws = ws;
    this.log = log;
    this.version = version;
    this.reader = new FrameReader(recordLength);
    this.waiters = []; // {kind: "line"|"frame", resolve, reject, timer, arm}
    this.onFrame = null; // set by stream()
    this.onclose = null;
    this.closed = false;
    ws.onmessage = (ev) => {
      for (const w of this.waiters) w.arm(); // a reply still coming is not late
      this.reader.push(ev.data);
      this.drain();
    };
    ws.onclose = (ev) => {
      if (!this.closed) {
        const reason = ev?.reason ? `, ${ev.reason}` : "";
        this.log(`Closed by server or network (code ${ev?.code ?? "unknown"}${reason})`);
      }
      this.closedBy(new Error("Connection closed by server"));
    };
    ws.onerror = () => {};
  }

  /// Open a WebSocket; `protocols` are the subprotocols offered
  static open(url, protocols, version, recordLength = null, log = noLog) {
    return new Promise((resolve, reject) => {
      log(`Connecting to ${url} (${protocols.join(", ")})`);
      let ws;
      try {
        ws = new WebSocket(url, protocols);
      } catch (e) {
        log(`Cannot connect: ${e.message}`);
        reject(e);
        return;
      }
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        ws.onerror = null; // closing it is an error too, already told
        ws.close();
        log(`Cannot connect: no answer in ${REPLY_TIMEOUT_MS / 1000} s`);
        reject(new Error(`Cannot connect to ${url}`));
      }, REPLY_TIMEOUT_MS);
      ws.onopen = () => {
        clearTimeout(timer);
        log(`Connected (${ws.protocol ? `subprotocol ${ws.protocol}` : "no subprotocol"})`);
        resolve(new Wire(ws, version, recordLength, log));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        log("Cannot connect: the connection failed or was refused");
        reject(new Error(`Cannot connect to ${url}`));
      };
    });
  }

  /// The subprotocol the server chose
  get protocol() {
    return this.ws.protocol;
  }

  send(command) {
    this.log(`> ${command}`);
    this.ws.send(`${command}\r\n`);
  }

  /// The next reply line
  line() {
    return this.wait("line");
  }

  /// The next frame (or {line} where the server answered in text)
  frame(timeoutMs) {
    return this.wait("frame", timeoutMs);
  }

  /// Wait for an item, giving up when nothing arrives for timeoutMs
  wait(kind, timeoutMs = REPLY_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new Error("Connection closed"));
    return new Promise((resolve, reject) => {
      const w = { kind, resolve, reject };
      w.arm = () => {
        clearTimeout(w.timer);
        w.timer = setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          reject(new Error("No reply from server"));
        }, timeoutMs);
      };
      w.arm();
      this.waiters.push(w);
      this.drain();
    });
  }

  /// From now on, hand every frame to onFrame
  stream(onFrame) {
    this.onFrame = onFrame;
    this.drain();
  }

  drain() {
    try {
      while (this.waiters.length) {
        const w = this.waiters[0];
        const item = w.kind === "line" ? this.reader.takeLine() : this.reader.takeFrame(this.version);
        if (item === null) return;
        this.waiters.shift();
        clearTimeout(w.timer);
        this.logItem(item);
        w.resolve(item);
      }
      if (!this.onFrame) return;
      for (let f; !this.closed && (f = this.reader.takeFrame(this.version)) !== null; ) {
        if (f.line?.trim()) this.logItem(f);
        this.onFrame(f);
      }
    } catch (e) {
      this.log(`Closing: ${e.message}`);
      this.closedBy(e);
      this.ws.close();
    }
  }

  /// Log a reply: a line (a string or {line}), or a frame by its size
  logItem(item) {
    const line = typeof item === "string" ? item : item.line;
    if (line !== undefined) this.log(`< ${line}`);
    else this.log(`< frame${item.format ? ` ${item.format}${item.subformat}` : ""}, ${item.payload.length} bytes`);
  }

  closedBy(err) {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.onclose?.(err);
  }

  close() {
    if (this.closed) return;
    this.onclose = null;
    this.closedBy(new Error("Connection closed"));
    try {
      this.send("BYE");
    } catch (_) {
      // closing anyway
    }
    this.log("Closed by the viewer");
    this.ws.close();
  }
}

// ---------------------------------------------------------------- discovery

/// Decode a v4 INFO reply: a JSON frame
function infoDocument(frame) {
  if (frame.line !== undefined) throw new Error(`Unexpected INFO reply: ${frame.line}`);
  if (frame.format !== "J") throw new Error(`Unexpected INFO reply format ${frame.format}`);
  const doc = JSON.parse(decoder.decode(frame.payload));
  if (frame.subformat === "E" || doc.error) throw new Error(`INFO: ${doc.error?.message || "error"}`);
  return doc;
}

/// What a server speaks and which streams it has:
///   {version, server, organization, pipeline, filters, streams: [{id, format, endTime}]}
/// with endTime an ISO string or "".  server: the second HELLO line;
/// organization: from v4 INFO ID, else the same as server (a v3 INFO reply
/// is XML in miniSEED, not worth reading).  pipeline: the server
/// (ringserver-nt) reads commands sent before the replies to earlier ones;
/// C ringserver garbles them over WebSocket.  `auth` is an AUTH command or
/// null.  Servers offering only v3 are asked for /streams/json over HTTP.
/// `log(text)`, when given, is told of the exchange, credentials masked.
export async function discover(url, { forceV3 = false, auth = null, log: logTo = noLog } = {}) {
  const log = maskedLog(logTo);
  const wire = await Wire.open(url, ["SeedLink4.0", "SeedLink3.1"], 4, null, log);
  try {
    wire.send("HELLO");
    const first = await wire.line();
    const server = await wire.line();
    const caps = (first.split("::")[1] || "").trim().split(/\s+/);
    const pipeline = /\(ringserver-nt\//.test(first);
    if (!caps.includes("SLPROTO:4.0") || forceV3) {
      wire.close();
      return { version: 3, server, organization: server, pipeline, filters: {}, streams: await streamsFromHttp(url, log) };
    }
    wire.send("SLPROTO 4.0");
    const ok = await wire.line();
    if (ok !== "OK") throw new Error(`SLPROTO 4.0 refused: ${ok}`);
    if (auth) {
      wire.send(auth);
      const r = await wire.line();
      if (r !== "OK") throw new Error(`Authentication failed: ${r}`);
    }
    let organization = server;
    wire.send("INFO ID");
    const idReply = await wire.frame(); // a lost connection or no reply fails discovery
    try {
      organization = infoDocument(idReply).organization || server;
    } catch (_) {
      // an error reply: keep the HELLO line
    }
    wire.send("INFO STREAMS");
    const doc = infoDocument(await wire.frame(LIST_TIMEOUT_MS));
    wire.close();
    const streams = [];
    for (const sta of doc.station || []) {
      for (const s of sta.stream || []) {
        // ringserver-nt marks a labeled copy with a "filter" naming its label
        const label = typeof s.filter === "string" ? s.filter : "";
        streams.push({
          id: `${sta.id}_${s.id}${label ? `:${label}` : ""}`,
          format: s.format || "",
          endTime: s.end_time || "",
        });
      }
    }
    return { version: 4, server, organization, pipeline, filters: doc.filter || {}, streams };
  } catch (e) {
    log(`Failed: ${e.message}`);
    wire.close();
    throw e;
  }
}

/// For v3-only servers: /streams/json from the same host
async function streamsFromHttp(wsUrl, log) {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = "/streams/json";
  u.search = "";
  let doc;
  log(`Requesting ${u}`);
  try {
    const r = await fetch(u);
    log(`HTTP ${r.status} from ${u}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    doc = await r.json();
  } catch (e) {
    throw new Error(
      `Server speaks only SeedLink v3 and its stream list at ${u} could not be read (${e.message}). ` +
        "Serve this page from that server, or allow cross-origin requests there.",
    );
  }
  const streams = [];
  for (const s of doc.stream || []) {
    const m = /^FDSN:(.+)\/MSEED(3?)$/.exec(s.id || "");
    if (m) streams.push({ id: m[1], format: m[2] ? "3" : "2", endTime: s.end_time || "" });
  }
  return streams;
}

// ---------------------------------------------------------------- sessions

/// Station "NET_STA" -> stream IDs, both sorted
function byStation(ids) {
  const groups = new Map();
  for (const id of [...ids].sort()) {
    const s = splitId(id);
    if (!s) continue;
    if (!groups.has(s.station)) groups.set(s.station, []);
    groups.get(s.station).push(id);
  }
  return groups;
}

/// The commands that select `ids` and start each station at its resume
/// point, or at `startMs` for a station not yet read; with `endMs`, a time
/// window ending there
export function commandsV4({ ids, label = "", auth = null, agent = null, endMs = null }, lastSeq, startMs) {
  const cmds = [];
  if (agent) cmds.push(`USERAGENT ${agent}`);
  if (auth) cmds.push(auth);
  const suffix = label ? `:${label}` : "";
  for (const [station, list] of byStation(ids)) {
    cmds.push(`STATION ${station}`);
    for (const id of list) cmds.push(`SELECT ${splitId(id).rest}${suffix}`);
    const seq = lastSeq.get(station);
    if (endMs !== null) {
      cmds.push(`DATA ${seq !== undefined ? seq + 1n : "ALL"} ${v4Time(startMs)} ${v4Time(endMs)}`);
    } else {
      cmds.push(seq !== undefined ? `DATA ${seq + 1n}` : `DATA ALL ${v4Time(startMs)}`);
    }
  }
  return cmds;
}

export function commandsV3({ ids, auth = null, endMs = null }, resumeAt, startMs) {
  const cmds = [];
  if (auth) cmds.push(auth);
  for (const [station, list] of byStation(ids)) {
    const sels = list.map(v3Selector).filter(Boolean);
    if (!sels.length) continue;
    const [net, sta] = station.split("_");
    cmds.push(`STATION ${sta} ${net}`);
    for (const sel of sels) cmds.push(`SELECT ${sel}`);
    const end = endMs !== null ? ` ${v3Time(endMs)}` : "";
    cmds.push(`TIME ${v3Time(resumeAt.get(station) ?? startMs)}${end}`);
  }
  return cmds;
}

/// One SeedLink data connection for a set of streams, all with the same
/// label ("" for unlabeled streams).  It reconnects with backoff after a
/// lost connection and resumes each station after the last packet it read.
/// A live session reaches back no further than its look-back (the window;
/// by default as far as when it started): a station cut off for longer, or
/// not yet read, starts again that far back rather than at its last packet
/// or the session's start, so a reconnect after hours asleep does not bring
/// hours of data.
///
/// options: {url, version (3|4), pipeline, ids, label, auth, agent, mseed,
///           onRecord(record|null, bytes), onStatus({connected, detail, failed}),
///           onError(text, {refused}), endMs, onEnd(), log(text)}
/// `failed`: the credentials were refused, and it does not try again;
/// `refused`: the server refused a command, and the session goes on without.
/// `log`, when given, is told of the connections and the commands and replies
/// on them, credentials masked, and of the data only how many packets came in
/// each TALLY_MS, none included, and since the last count when it closes.
/// With `endMs` it reads a time window: it ends (onEnd) once every stream has
/// a record reaching endMs (one dated ahead of the clock doesn't count), at the server's END, or when a
/// connection closes having brought nothing new.  A server ends a window by
/// closing, which looks the same as a connection lost: after one that
/// brought data it connects again, for what may be left.
/// With `pipeline` (see discover), up to PIPELINE commands are sent ahead
/// of their replies, so selecting many stations takes few round trips.
export class SeedLinkSession {
  constructor(options) {
    this.o = options;
    this.log = maskedLog(options.log ?? noLog);
    this.tally = null; // {packets, bytes, since, timer} while data flows, for the log
    this.wire = null;
    this.timer = null;
    this.running = false;
    this.backoff = RECONNECT_MIN_MS;
    this.lastSeq = new Map(); // v4: station -> last sequence (BigInt)
    this.ends = new Map(); // stream -> end of its latest record, ms
    this.startMs = 0; // where a station not yet read starts
    this.lookbackMs = Infinity; // how far back a live session reaches, set by start
    this.reached = new Set(); // streams read to a window's end
    this.streaming = false; // this connection was asked for its data
    this.progressed = false; // and brought data later than any before
    this.readTo = new Map(); // `ends` when this connection was made
    this.generation = 0; // bumped by reselect: an older connect gives up
  }

  /// Read from startMs.  lookbackMs: how far back a reconnect may reach,
  /// when that is not where it starts (a stream added to a view starts now)
  start(startMs, lookbackMs = Date.now() - startMs) {
    this.startMs = startMs;
    this.lookbackMs = Math.max(0, lookbackMs);
    this.running = true;
    this.connect();
  }

  stop() {
    this.endTally();
    this.running = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.wire?.close();
    this.wire = null;
  }

  /// Read `ids` instead, reconnecting now when running (unless they are
  /// the streams read already).  The stations still selected resume after
  /// their last packet, streams added to them included; a new station
  /// starts at `startMs`.  A server reads its buffer for a connection from
  /// one place, so beside stations resuming, a new stream's earlier data
  /// does not come: ask for it in a time window on another session.
  reselect(ids, startMs) {
    const same = new Set(ids);
    if (same.size === this.o.ids.length && this.o.ids.every((id) => same.has(id))) return;
    const stations = new Set(byStation(ids).keys());
    for (const station of [...this.lastSeq.keys()]) if (!stations.has(station)) this.lastSeq.delete(station);
    const streams = new Set(ids.map(baseId));
    for (const key of [...this.ends.keys()]) if (!streams.has(key)) this.ends.delete(key);
    this.o = { ...this.o, ids: [...ids] };
    this.startMs = startMs;
    this.reconnect();
  }

  /// Connect again at once, resuming as after a lost connection: after the
  /// computer slept or the network changed, a connection can be dead
  /// without the socket saying so
  reconnect() {
    if (!this.running) return;
    this.endTally();
    this.log("Reconnecting now");
    this.generation += 1;
    clearTimeout(this.timer);
    this.timer = null;
    this.backoff = RECONNECT_MIN_MS;
    const wire = this.wire;
    this.wire = null;
    wire?.close();
    this.connect();
  }

  /// Where each station starts on a new connection: {seq (v4: station ->
  /// last sequence), time (v3: station -> ms), startMs (a station not yet
  /// read)}.  A live session reaches back at most lookbackMs: a station
  /// whose latest data is older than that starts there instead of resuming.
  /// A v3 station resumes at the end of its stream read least far, so a
  /// stream lagging the others is not skipped past, and never after now.
  resumePoints(now = Date.now()) {
    const back = this.o.endMs != null ? -Infinity : now - this.lookbackMs;
    const span = new Map(); // station -> [earliest, latest] end of its streams
    for (const [key, end] of this.ends) {
      const station = splitId(key)?.station;
      if (!station) continue;
      const s = span.get(station);
      if (!s) span.set(station, [end, end]);
      else {
        s[0] = Math.min(s[0], end);
        s[1] = Math.max(s[1], end);
      }
    }
    const seq = new Map();
    for (const [station, n] of this.lastSeq) {
      if (!(span.get(station)?.[1] < back)) seq.set(station, n);
    }
    const time = new Map();
    for (const [station, [earliest]] of span) time.set(station, Math.min(now, Math.max(earliest, back)));
    return { seq, time, startMs: Math.max(this.startMs, back) };
  }

  async connect() {
    if (!this.running) return;
    const { url, version, mseed } = this.o;
    const generation = this.generation;
    this.streaming = this.progressed = false;
    this.readTo = new Map(this.ends);
    this.o.onStatus({ connected: false });
    let wire;
    try {
      wire = await Wire.open(url, [version === 4 ? "SeedLink4.0" : "SeedLink3.1"], version, mseed.recordLength, this.log);
    } catch (e) {
      if (generation === this.generation) this.retry(e);
      return;
    }
    if (!this.running || generation !== this.generation) {
      wire.close();
      return;
    }
    this.wire = wire;
    wire.onclose = (e) => {
      if (this.wire !== wire) return;
      if (this.o.endMs == null || !this.streaming) this.retry(e);
      else if (this.progressed) this.retry(null); // the end of the window, or a connection lost
      else this.finish();
    };
    try {
      if (version === 4) {
        wire.send("SLPROTO 4.0");
        const ok = await wire.line();
        if (ok !== "OK") throw new Error(`SLPROTO 4.0 refused: ${ok}`);
      }
      const r = this.resumePoints();
      const cmds = version === 4 ? commandsV4(this.o, r.seq, r.startMs) : commandsV3(this.o, r.time, r.startMs);
      // every command but END is answered with one line, in order.  Without
      // pipelining each waits for its reply: C ringserver garbles commands
      // sent before the reply to the one before over WebSocket.
      const ahead = this.o.pipeline ? PIPELINE : 1;
      let sent = 0;
      for (let i = 0; i < cmds.length; i++) {
        while (sent < cmds.length && sent < i + ahead) wire.send(cmds[sent++]);
        const c = cmds[i];
        const r = await wire.line();
        if (r === "OK") continue;
        if (c.startsWith("AUTH")) {
          const detail = `Authentication failed: ${r}`;
          this.o.onError(detail);
          this.stop();
          this.o.onStatus({ connected: false, detail, failed: true });
          return;
        }
        this.o.onError(`${c}: ${r}`, { refused: true });
      }
      wire.send("END");
      this.streaming = true;
      this.startTally();
      wire.stream((f) => {
        if (this.wire === wire) this.onFrame(f);
      });
      this.o.onStatus({ connected: true });
    } catch (e) {
      if (this.wire === wire) {
        this.wire = null;
        wire.close();
        this.retry(e);
      }
    }
  }

  /// Count the packets received, for the log
  startTally() {
    this.endTally();
    const t = { packets: 0, bytes: 0, since: Date.now(), timer: null };
    t.timer = setInterval(() => {
      this.logTally(TALLY_MS / 1000);
      t.packets = t.bytes = 0;
      t.since = Date.now();
    }, TALLY_MS);
    this.tally = t;
  }

  endTally() {
    const t = this.tally;
    if (!t) return;
    clearInterval(t.timer);
    if (t.packets) this.logTally(((Date.now() - t.since) / 1000).toFixed(1));
    this.tally = null;
  }

  logTally(seconds) {
    const { packets, bytes } = this.tally;
    this.log(`Received ${packets} packet${packets === 1 ? "" : "s"} (${bytes} bytes) in ${seconds} s`);
  }

  /// The time window is read
  finish() {
    if (!this.running) return;
    this.endTally();
    this.log("Time window read");
    this.stop();
    this.o.onEnd?.();
  }

  retry(err) {
    this.endTally();
    this.wire = null;
    if (!this.running) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    if (err) this.o.onError(err.message || String(err));
    this.log(`${err ? `${err.message || err}: r` : "R"}econnecting in ${Math.round(wait / 1000)} s`);
    this.o.onStatus({ connected: false, detail: `Reconnecting in ${Math.round(wait / 1000)} s` });
    this.timer = setTimeout(() => this.connect(), wait);
  }

  onFrame(f) {
    if (f.line !== undefined) {
      const line = f.line.trim();
      if (line === "END" && this.o.endMs != null) this.finish();
      else if (line) this.o.onError(line);
      return;
    }
    let rec = null;
    if (this.o.version === 4) {
      if (f.format !== "2" && f.format !== "3") return;
      this.lastSeq.set(f.station, f.seq);
    } else if (f.info) {
      return;
    }
    if (this.tally) {
      this.tally.packets += 1;
      this.tally.bytes += f.payload.length;
    }
    try {
      rec = this.o.mseed.decodeRecord(f.payload);
    } catch (e) {
      this.o.onError(`Undecodable record: ${e.message}`);
    }
    // the latest end of each stream, for resuming; a record dated ahead of
    // the clock (a station's clock gone wrong) is no place to resume from
    if (rec && rec.endMs <= Date.now() + FUTURE_MS && !(rec.endMs <= this.ends.get(rec.key))) {
      this.ends.set(rec.key, rec.endMs);
      this.progressed = true;
    }
    this.backoff = RECONNECT_MIN_MS;
    // a v3 window resumes by time, so its server sends some records again
    const again = rec && this.o.endMs != null && this.o.version === 3 && rec.endMs <= this.readTo.get(rec.key);
    if (!again) this.o.onRecord(rec, f.payload.length);
    if (rec && this.o.endMs != null && rec.endMs >= this.o.endMs && rec.endMs <= Date.now() + FUTURE_MS) {
      this.reached.add(rec.key);
      if (this.o.ids.every((id) => this.reached.has(baseId(id)))) this.finish();
    }
  }
}

// ---------------------------------------------------------------- progress

const LIST_SLACK_MS = 1000; // a stream this near its listed end is in

/// Where a stream's data is expected to end now, ms: its end when the server
/// listed it (listedAt), and for a stream not idle then as much later as the
/// list is old; null when the list gave none
export function expectedEnd({ end = null, idle = false } = {}, listedAt, now = Date.now()) {
  if (end === null) return null;
  return Math.min(now, idle ? end : end + Math.max(0, now - listedAt));
}

/// How far the history of some streams has loaded, each from `from` to `to`
/// (ms).  History read by the live connection is in when a record nears
/// `to`, the end expected.  That of streams added to a view comes in a time
/// window of its own, `fill` its id: only the window's records count, since
/// live ones arrive before it is in, and it is in at a record reaching `to`
/// or when the window ends (finish).
export class HistoryProgress {
  constructor() {
    this.targets = new Map(); // key -> {from, to, got, fill, done}
    this.done = 0;
    this.lastProgress = Date.now();
  }

  /// Load a stream (anew)
  add(key, from, to, fill = null) {
    this.drop(key);
    this.targets.set(key, { from, to, got: from, fill, done: false });
    this.lastProgress = Date.now();
  }

  /// A stream no longer selected
  drop(key) {
    const t = this.targets.get(key);
    if (!t) return;
    if (t.done) this.done -= 1;
    this.targets.delete(key);
  }

  get empty() {
    return this.targets.size === 0;
  }

  get complete() {
    return this.done === this.targets.size;
  }

  /// Record data for a stream up to endMs, from time window `fill` or live
  /// (null); true when the done count changed.  Only a stream still loading
  /// counts as progress: data from streams already done must not hold off
  /// the stall timeout for ones never sent.
  update(key, endMs, fill = null) {
    const t = this.targets.get(key);
    if (!t || t.done || t.fill !== fill || endMs <= t.got) return false;
    t.got = endMs;
    this.lastProgress = Date.now();
    if (endMs < t.to - (fill === null ? LIST_SLACK_MS : 0)) return false;
    return this.finish(key, fill);
  }

  /// No more is coming for a stream from time window `fill`; true when the
  /// done count changed
  finish(key, fill) {
    const t = this.targets.get(key);
    if (!t || t.done || t.fill !== fill) return false;
    t.done = true;
    this.done += 1;
    return true;
  }

  fraction() {
    let got = 0;
    let total = 0;
    for (const t of this.targets.values()) {
      got += (t.done ? t.to : Math.min(t.got, t.to)) - t.from;
      total += t.to - t.from;
    }
    return total > 0 ? got / total : 1;
  }
}
