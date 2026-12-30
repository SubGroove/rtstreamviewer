// The real time stream viewer's data worker: SeedLink connections and miniSEED
// decoding off the page's thread, so that loading hours of history never
// stalls drawing.
//
// Page -> worker:
//   {type: "start", url, version, pipeline, links: [{label, ids}], startMs, auth, agent}
//     (live data; replaces the live connections)
//   {type: "select", url, version, pipeline, links, startMs, fill, auth, agent}
//     (a new selection: each label's connection reads its new streams,
//     resuming the stations it read and starting new ones at startMs; new
//     labels connect, gone ones close.  fill: {id, links, startMs, endMs}, the
//     streams whose earlier data is asked for in a time window, on
//     sessions of their own, posted as live data)
//   {type: "history", id, url, version, pipeline, label, ids, startMs, endMs, auth, agent}
//     (a time window, beside the live connections)
//   {type: "history-stop", id}
//   {type: "fill-stop"} (the select messages' fills: their history is in)
//   {type: "reconnect"} (the live connections connect again at once,
//     resuming: the computer slept or the network changed)
//   {type: "stop"} (everything)
//   {type: "debug", on} (whether to post log messages; off at first)
// Worker -> page:
//   {type: "data", records: [{key, startMs, rate, samples, fill}], packets, bytes}
//     (fill: the id of the select's fill it came from; absent when live)
//     (sample buffers are transferred; a labeled copy's key ends ":LABEL")
//   {type: "history", id, records}, then {type: "history-end", id}
//   {type: "fill-end", id, ids} (no more is coming for these of its streams)
//   {type: "started"} (a start's connections are being made: the data before
//     this is from the ones before)
//   {type: "status", label, connected, detail, failed}
//     (failed: the credentials were refused, and it does not try again)
//   {type: "error", text, label, refused}
//     (label: of the live connection; refused: a command was refused)
//   {type: "log", timeMs, name, text}
//     (while debugging: what a connection, by its name, did, sent or received)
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

// Loaded with the worker's own query, so a browser never mixes a cached
// copy with fresh ones (worker modules do not see the page's import map)
const [mseed, { SeedLinkSession }] = await Promise.all([
  import(`./mseed.js${self.location.search}`),
  import(`./seedlink.js${self.location.search}`),
]);

const FLUSH_MS = 50;
const FILL_STALL_MS = 20000; // a fill without records for this long is done
const WAKE_GAP_MS = 20000; // the clock jumping this far between ticks: the computer slept

const sessions = new Map(); // label -> SeedLinkSession, live
const histories = new Map(); // id -> SeedLinkSession, for a time window
const fills = new Map(); // SeedLinkSession filling in new streams' earlier data -> {id, ids, last: its latest record, ms}
let fillTimer = null;
let pending = []; // records not yet posted
const historyPending = new Map(); // id -> records not yet posted
let packets = 0;
let bytes = 0;
let timer = null;
let debug = false; // post what the connections do
let nextFill = 1; // names the fills' connections in the log
let liveRecords = 0; // live records taken, ever: for the wake check

function flush() {
  timer = null;
  for (const [id, records] of historyPending) {
    postMessage({ type: "history", id, records }, records.map((r) => r.samples.buffer));
  }
  historyPending.clear();
  if (!pending.length && !packets) return;
  const records = pending;
  pending = [];
  postMessage({ type: "data", records, packets, bytes }, records.map((r) => r.samples.buffer));
  packets = 0;
  bytes = 0;
}

/// A record for the page; `history` is the id of a time window, or null, and
/// `fill` that of a fill
function queue(record, label, size, history = null, fill = undefined) {
  packets += 1;
  bytes += size;
  if (record) {
    // samples that are not finite become gaps
    const records = mseed.finiteRuns(record).map(({ key, startMs, rate, samples }) => ({
      key: label ? `${key}:${label}` : key,
      startMs,
      rate,
      samples,
      fill,
    }));
    if (history === null) {
      pending.push(...records);
      liveRecords += 1;
    } else {
      if (!historyPending.has(history)) historyPending.set(history, []);
      historyPending.get(history).push(...records);
    }
  }
  if (!timer) timer = setTimeout(flush, FLUSH_MS);
}

function stopHistory(id) {
  histories.get(id)?.stop();
  histories.delete(id);
  historyPending.delete(id);
}

function stopFills() {
  for (const s of fills.keys()) s.stop();
  fills.clear();
  clearInterval(fillTimer);
  fillTimer = null;
}

function stopLive() {
  for (const s of sessions.values()) s.stop();
  sessions.clear();
  stopFills();
}

/// A fill has read all it will: the page is told once it has the records
function endFill(session) {
  const f = fills.get(session);
  if (!f) return;
  fills.delete(session);
  flush();
  postMessage({ type: "fill-end", id: f.id, ids: f.ids });
}

/// End the fills that have stopped bringing records: a server need not
/// end a time window it holds nothing for
function watchFills() {
  if (fillTimer) return;
  fillTimer = setInterval(() => {
    const now = Date.now();
    for (const [s, f] of fills) {
      if (now - f.last <= FILL_STALL_MS) continue;
      s.stop();
      endFill(s);
    }
    if (!fills.size) {
      clearInterval(fillTimer);
      fillTimer = null;
    }
  }, 5000);
}

/// A session for one label's streams on the server a message names; `more`:
/// its callbacks, and endMs for a time window; `name`: what the log calls it
function newSession(m, name, label, ids, more) {
  const { url, version, pipeline, auth, agent } = m;
  const log = (text) => {
    if (debug) postMessage({ type: "log", timeMs: Date.now(), name, text });
  };
  return new SeedLinkSession({ url, version, pipeline, ids, label, auth, agent, mseed, log, ...more });
}

/// The earlier data of streams added to the live ones: a time window, its
/// records posted as live data (the page draws what it already holds as overlapping)
function startFill(m, label, ids, startMs, endMs) {
  const session = newSession(m, `fill ${nextFill++}`, label, ids, {
    endMs,
    onRecord: (rec, size) => {
      if (fills.has(session)) fills.get(session).last = Date.now();
      queue(rec, label, size, null, m.fill.id);
    },
    onStatus: () => {},
    onError: (text) => postMessage({ type: "error", text: `History: ${text}` }),
    onEnd: () => endFill(session),
  });
  fills.set(session, { id: m.fill.id, ids, last: Date.now() });
  watchFills();
  session.start(startMs);
}

/// A live connection for one label's streams, from startMs; lookbackMs as for
/// SeedLinkSession.start
function startLive(m, label, ids, lookbackMs) {
  const session = newSession(m, label ? `live :${label}` : "live", label, ids, {
    onRecord: (rec, size) => queue(rec, label, size),
    onStatus: ({ connected, detail, failed = false }) => postMessage({ type: "status", label, connected, detail, failed }),
    onError: (text, { refused = false } = {}) => postMessage({ type: "error", text, label, refused }),
  });
  sessions.set(label, session);
  session.start(m.startMs, lookbackMs);
}

function stop() {
  stopLive();
  for (const id of [...histories.keys()]) stopHistory(id);
  clearTimeout(timer);
  timer = null;
  pending = [];
  packets = 0;
  bytes = 0;
}

self.onmessage = ({ data: m }) => {
  if (m.type === "stop") {
    stop();
    return;
  }
  if (m.type === "debug") {
    debug = m.on;
    return;
  }
  if (m.type === "history-stop") {
    stopHistory(m.id);
    return;
  }
  if (m.type === "fill-stop") {
    stopFills();
    return;
  }
  if (m.type === "reconnect") {
    for (const s of sessions.values()) s.reconnect();
    return;
  }
  if (m.type === "history") {
    stopHistory(m.id);
    const session = newSession(m, `history ${m.id}`, m.label, m.ids, {
      endMs: m.endMs,
      onRecord: (rec, size) => queue(rec, m.label, size, m.id),
      onStatus: () => {},
      onError: (text) => postMessage({ type: "error", text: `History: ${text}` }),
      onEnd: () => {
        flush();
        histories.delete(m.id);
        postMessage({ type: "history-end", id: m.id });
      },
    });
    histories.set(m.id, session);
    session.start(m.startMs);
    return;
  }
  if (m.type === "select") {
    const labels = new Set(m.links.map((l) => l.label));
    for (const [label, s] of sessions) {
      if (labels.has(label)) continue;
      s.stop();
      sessions.delete(label);
    }
    for (const { label, ids } of m.links) {
      const s = sessions.get(label);
      if (s) s.reselect(ids, m.startMs);
      else startLive(m, label, ids, m.startMs - m.fill.startMs); // the window
    }
    for (const { label, ids } of m.fill.links) startFill(m, label, ids, m.fill.startMs, m.fill.endMs);
    return;
  }
  if (m.type !== "start") return;
  stopLive();
  flush();
  postMessage({ type: "started" });
  for (const { label, ids } of m.links) startLive(m, label, ids);
};

// After the computer sleeps (or a phone freezes the page) a connection is
// often dead without its socket saying so.  A tick that comes far later
// than due, with no live records since the last one, means the computer
// slept: the live connections connect again, resuming.  Records arriving
// meanwhile mean the connections are alive (only this timer was slowed).
let tickAt = Date.now();
let tickRecords = 0;
setInterval(() => {
  const now = Date.now();
  if (now - tickAt > WAKE_GAP_MS && liveRecords === tickRecords) for (const s of sessions.values()) s.reconnect();
  tickAt = now;
  tickRecords = liveRecords;
}, 2000);

postMessage({ type: "ready" });
