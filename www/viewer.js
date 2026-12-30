// rtstreamviewer, a real time stream viewer: pick streams from one or more
// SeedLink servers and watch them scroll in near real time.  Data arrives over SeedLink v4 (v3
// as a fallback) carried on a WebSocket, read and decoded in a worker per
// server (lib/worker.js) and drawn on canvases (lib/plot.js), or as
// helicorders (lib/helicorder.js) in tabs.
//
// URL parameters: server (WebSocket URL), streams (comma-separated
// NET_STA_LOC_B_S_SS, with ":LABEL" for a labeled copy; * and ? wildcards
// select every stream they match on the server's list), proto (3 to use
// SeedLink v3 even when v4 is offered) and stationws (fdsnws-station query
// URL for its channels' details; empty for none; this host's when absent)
// for the first server; server2, streams2, proto2, stationws2 (none when
// absent), server3 and on for more; depth (ISO 8601 duration),
// height (s/m/l/xl; Auto when absent), demean (1), detrend (1),
// individual (0), smooth (1), delay (1), readout (1), spectro ("all", or
// comma-separated stream keys that show a spectrogram), heli
// (comma-separated stream keys with a helicorder tab), tab (the stream key
// of the helicorder shown; the traces when absent), helispan and heliline
// (ISO 8601 durations: the helicorders' span and line length), filter and
// helifilter (the traces' and the helicorders' filter: hpF, lpF or
// bpF1-F2, F in Hz, such as bp1-10; none when absent), phases (1:
// mark predicted P and S), eventws (GeoJSON feed or fdsnws-event
// URL; empty for none; USGS's past day when absent), eventrefresh
// (seconds, at least 60), eventdist and eventmag (the events marked at a
// station: three distances in degrees and four magnitudes, from mag 1
// within dist 1, mag 2 within dist 2, mag 3 within dist 3, mag 4 beyond;
// 2,20,100 and 2.5,4,5,6 by default), colors (a trace palette's name,
// from --palettes in the page's CSS; the first when absent), onecolor (0:
// the traces take the palette's colours in turn), openstations (a stream
// list of fewer stations than this shows their channels; 5 when absent) and
// debug (1: log the exchanges with the SeedLink servers to the console).  A
// stream key in spectro, heli and tab is the stream ID for the first server
// and "N/ID" for server N.  The on/off
// parameters take 1 or 0.  defaults.toml beside the page, when there is
// one, sets defaults as TOML keys, such as `streams = ["IU_*"]` and
// `phases = true`, which the URL overrides one parameter at a time (the
// servers after the first as a group).  The parameters are read when the
// page opens and then removed from the address bar: the view is kept in
// sessionStorage, as URL parameters again, for reloads of this tab (each tab
// keeps its own, so tabs don't overwrite each other), and Copy link in the
// settings makes a link that carries it.  The theme is a preference of the
// browser, kept in localStorage apart from the view and shared by tabs.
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

import { HistoryProgress, baseId, codesPattern, compactPatterns, discover, expectedEnd, labelOf, splitId, streamPattern } from "./lib/seedlink.js";
import { Plot, colorList, formatLocalTime, formatTime, zoneName } from "./lib/plot.js";
import { SpectrogramTape, TapeFiller } from "./lib/spectrogram.js";
import { HeliData, Helicorder, Snippet, SnippetData, heliColumnMs, lineLayout } from "./lib/helicorder.js";
import { FILTERS, filterStops, filterTitle, parseFilter, rangeFilter, stopsOf } from "./lib/filter.js";
import {
  distanceDeg,
  eventShown,
  eventWindow,
  eventsInView,
  fetchChannels,
  fetchEvents,
  isFdsnEvent,
  parseEventRule,
  ruleMinMagnitude,
  stationQueryUrl,
} from "./lib/fdsn.js";
import { firstArrivals } from "./lib/traveltime.js";
import { defaultParams, parseToml } from "./lib/defaults.js";

const MANY_STREAMS = 500; // above this, a word about memory and setup
const OPEN_STATIONS = 5; // a list of fewer stations than this shows their channels (index.html)
const PREVIEW_ROWS = 100; // entries listed under Will add at most
const IDLE_SECONDS = 600; // also stated in the "Hide idle" tooltip in index.html
const THEME_KEY = "rtstreamviewer.theme"; // localStorage, also read by index.html
/// The view, as URL parameters that differ from the defaults (sessionStorage),
/// one for each path the page is served at
const VIEW_KEY = `rtstreamviewer.view:${location.pathname}`;
/// The card open in the Data sources panel, by its place in the list (1 the
/// first, 0 none), kept apart from the view: it isn't part of a link
const OPEN_KEY = `rtstreamviewer.open:${location.pathname}`;
const AGENT = "rtstreamviewer";
const AGENT_VERSION = "0.5.0";
const REPO = "https://github.com/SubGroove/rtstreamviewer";
const DEPTH = "PT5M";
const HELI_SPAN = "PT24H";
const HELI_LINE = "PT30M";
/// The durations a link or defaults.toml may set, ms: a Time range (the
/// history asked of the server and held for every stream), a helicorder's
/// span and line length, and its lines at most
const DEPTH_MS = [10e3, 864e5];
const HELI_SPAN_MS = [6e5, 6048e5];
const HELI_LINE_MS = [6e4, 216e5];
const HELI_LINES = 1000;
const GAIN_STEP = Math.SQRT2;
const HELI_FILTER_WAIT = 600; // ms after a filter's slider moves before the helicorders load again
const EVENT_WS = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson";
const EVENT_REFRESH = 60; // seconds, also the least allowed (index.html)
const EVENT_REFRESH_MAX = 86400; // the most allowed (index.html): longer overflows a timer
/// Records ending further than this ahead of the clock (a station's clock
/// gone wrong, or this computer's) are left out of the helicorders, which
/// would skip all data up to them, and of the traces when also more than
/// half a Time range ahead, which would push the data shown out of their
/// rings.  Up to this much, a computer clock running slow still shows data.
const AHEAD_MS = 120000;
const ICON = "icon.svg"; // the favicon and header icon, beside the page
// a trace's buttons: a spectrogram is a heat map, a helicorder rows of trace
// with a quake on one, so the two are told apart at a glance (index.html)
const SPECTRO_ICON = '<svg viewBox="0 0 16 16" class="fill" aria-hidden="true">' +
  '<rect x="1" y="1" width="4" height="4" opacity=".35"/><rect x="6" y="1" width="4" height="4" opacity=".35"/>' +
  '<rect x="11" y="1" width="4" height="4" opacity=".6"/><rect x="1" y="6" width="4" height="4" opacity=".5"/>' +
  '<rect x="6" y="6" width="4" height="4" opacity=".7"/><rect x="11" y="6" width="4" height="4"/>' +
  '<rect x="1" y="11" width="4" height="4" opacity=".6"/><rect x="6" y="11" width="4" height="4"/>' +
  '<rect x="11" y="11" width="4" height="4"/></svg>';
const HELI_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true">' +
  '<path d="M1.5 4h13M1.5 11h3.5l1.2-4.5 1.6 8 1.4-6 .9 2.5h2.4"/></svg>';
const EVENT_LOOKBACK_MS = 30 * 60000; // beyond the data held: time for a first arrival to come
/// Servers offered when adding one, after the page's own, with their
/// station services
const WELL_KNOWN = [
  {
    name: "EarthScope",
    url: "wss://rtserve.earthscope.org/seedlink",
    stationWs: "https://service.earthscope.org/fdsnws/station/1/query",
  },
];

const $ = (id) => document.getElementById(id);

/// A CSS property of an element in px (0 when unset)
const cssPx = (el, name) => parseFloat(getComputedStyle(el).getPropertyValue(name)) || 0;

/// "1 stream", "2,000 streams"
const plural = (n, what) => `${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`;

/// The on/off options of the traces, each a checkbox by its name
const TRACE_FLAGS = ["demean", "detrend", "smooth", "delay", "readout", "individual"];

/// The fixed Plot heights, each a --trace-<size> in index.html
const HEIGHTS = ["s", "m", "l", "xl"];

/// Show the Plot height Auto is at, as "Auto (M)"; null shows plain "Auto"
function markHeight(size) {
  const auto = $("height").options[0];
  auto.text = state.height === "auto" && size ? `Auto (${size.toUpperCase()})` : "Auto";
}

// ---------------------------------------------------------------- stream keys

// Inside the page a stream is known by its key, "SOURCE/ID": the id of the
// server's card and the stream ID as that server lists it
// (NET_STA_LOC_B_S_SS, with ":LABEL" for a labeled copy).  Stream IDs never
// hold a "/".  The worker and the server see the stream IDs alone.

const keyOf = (source, id) => `${source}/${id}`;

function splitKey(key) {
  const i = key.indexOf("/");
  return { source: Number(key.slice(0, i)), id: key.slice(i + 1) };
}

const idOf = (key) => splitKey(key).id;

// ---------------------------------------------------------------- state

/// The parameters the page opens with: the URL's when it has any (a link
/// is a whole view, set over the defaults, so it replaces the one kept),
/// else the view kept from the last load in this tab.  The URL is then
/// cleaned: the view is kept in the tab, and a link to it is made on request.
const params = new URLSearchParams(location.search.length > 1 ? location.search : storedView());
if (location.search) history.replaceState(null, "", location.pathname + location.hash);

/// The view kept from the last load in this tab, as URL parameters; "" for none
function storedView() {
  try {
    return sessionStorage.getItem(VIEW_KEY) || "";
  } catch (_) {
    return ""; // storage refused (private mode)
  }
}

let defaultsError = ""; // why defaults.toml was not used, shown once the page is up

/// The server's defaults for the URL parameters: defaults.toml beside the
/// page, the parameters as TOML keys (lib/defaults.js).  None when there is
/// no such file, it can't be read, or it is not TOML the page reads.
async function loadDefaults() {
  let text;
  try {
    const resp = await fetch(new URL("defaults.toml", location.href), {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    // a server answering every path with a page is not giving defaults
    if (!resp.ok || /html/i.test(resp.headers.get("content-type") || "")) return new URLSearchParams();
    text = await resp.text();
  } catch (_) {
    return new URLSearchParams();
  }
  try {
    return defaultParams(parseToml(text));
  } catch (e) {
    defaultsError = `defaults.toml is not used: ${e.message}`;
    console.error(defaultsError);
    return new URLSearchParams();
  }
}

const listOf = (value) => (value || "").split(",").map((s) => s.trim()).filter(Boolean);
/// The trace palettes offered, by name, from --palettes in the page's CSS
/// (index.html, and rtstreamviewer.css when a site has one)
const PALETTES = listOf(getComputedStyle(document.documentElement).getPropertyValue("--palettes")).filter((n) =>
  /^[\w-]+$/.test(n),
);
/// An on/off parameter: 1 or 0, otherwise its built-in default
const flag = (value, builtIn) => (value === "1" ? true : value === "0" ? false : builtIn);
/// A stream entry with wildcards (*, ? or a [set]), standing for the streams it matches
const isPattern = (entry) => /[*?[]/.test(entry);
/// The suffix of server n's parameters: "" for the first, then "2", "3"…
const nth = (n) => (n === 1 ? "" : String(n));
/// The parameters of the servers after the first
const EXTRA = /^(server|streams|proto|stationws)([2-9]|[1-9]\d+)$/;

/// The servers the parameters name: server, streams, proto and stationws
/// for the first (this host's server and station service when absent),
/// then server2, streams2, proto2 and stationws2 (no station service when
/// absent), and on up to the first serverN missing
function serverOptions(get) {
  const out = [];
  for (let n = 1; ; n++) {
    const url = get(`server${nth(n)}`);
    if (n > 1 && url === null) return out;
    const station = get(`stationws${nth(n)}`);
    out.push({
      url: (url || "").trim() || (n === 1 ? defaultServer() : ""),
      picks: listOf(get(`streams${nth(n)}`)), // stream IDs and patterns
      forceV3: get(`proto${nth(n)}`) === "3",
      stationWs: station !== null ? stationQueryUrl(station) : n === 1 ? defaultStationWs() : "",
    });
  }
}

/// The options the URL parameters set, each read with `get` (null when
/// absent).  spectro, heli and tab hold stream keys as the URL writes them
/// (keyFromUrl).
function options(get) {
  const height = get("height");
  const spectro = get("spectro");
  return {
    servers: serverOptions(get),
    depth: durationParam(get("depth"), DEPTH_MS, DEPTH),
    height: HEIGHTS.includes(height) ? height : "auto",
    demean: flag(get("demean"), false),
    detrend: flag(get("detrend"), false),
    smooth: flag(get("smooth"), false),
    delay: flag(get("delay"), false),
    readout: flag(get("readout"), false),
    individual: flag(get("individual"), true),
    spectro: spectro === "all" ? "all" : listOf(spectro),
    helis: [...new Set(listOf(get("heli")))], // tabs, in order
    tab: get("tab") || "", // the helicorder shown; "" for the traces
    heliSpan: durationParam(get("helispan"), HELI_SPAN_MS, HELI_SPAN),
    heliLine: heliLineParam(get("heliline"), durationParam(get("helispan"), HELI_SPAN_MS, HELI_SPAN)),
    waveFilter: parseFilter(get("filter"))?.id || "", // the traces'; "" for none
    heliFilter: parseFilter(get("helifilter"))?.id || "",
    phases: flag(get("phases"), false),
    eventWs: get("eventws") !== null ? get("eventws").trim() : EVENT_WS,
    eventRefresh: refreshSeconds(get("eventrefresh")),
    eventRule: parseEventRule(get("eventdist"), get("eventmag")),
    colors: PALETTES.includes(get("colors")) ? get("colors") : PALETTES[0] || "",
    oneColor: flag(get("onecolor"), true),
    openStations: stationCount(get("openstations")),
    debug: flag(get("debug"), false),
    // images, relative to the page; "" for none.  The header icon follows
    // the favicon unless set, as in ringserver-nt
    favicon: get("favicon") ?? ICON,
    icon: get("icon") ?? get("favicon") ?? ICON,
  };
}

const defaults = await loadDefaults();
/// The options with no URL parameters: what viewParams leaves out
const base = options((name) => defaults.get(name));
// Each parameter comes from the URL (or the view kept) when it has it, else
// from the defaults; but the servers after the first are a group: a URL
// naming any server names them all, so it does not get the defaults'
// others added to its own
const ownServers = [...params.keys()].some((k) => /^server\d*$/.test(k));
const fromUrl = options((name) => {
  if (params.has(name)) return params.get(name);
  return ownServers && EXTRA.test(name) ? null : defaults.get(name);
});

/// A server: its card, its stream list and the streams selected on it
class Source {
  constructor(id, { url = "", picks = [], forceV3 = false, stationWs = "" } = {}) {
    this.id = id; // stable while the page is open; its position in the URL may change
    this.url = url;
    this.forceV3 = forceV3;
    this.stationWs = stationWs; // fdsnws-station query URL for its channels' details, "" for none
    this.stationOpen = false; // its station service is shown in the card
    this.stationNote = { text: "", isError: false }; // what the station service last said
    this.user = ""; // credentials, never in the URL or kept
    this.pass = "";
    this.entries = [...new Set(picks)]; // the selection: stream IDs and patterns, each a tile
    this.matches = new Map(); // entry -> the streams on the list it matches
    this.selected = new Set(picks.filter((p) => !isPattern(p))); // stream IDs to view: the entries' matches
    this.codes = { net: "", sta: "", loc: "", chan: "", label: "" }; // the pattern builder's boxes, while another card is open
    this.ticked = new Set(); // stream IDs ticked in the list, to add: a draft, not yet selected
    this.opened = new Set(); // stations the user opened in the list
    this.closed = new Set(); // stations the user closed in the list
    this.hideIdle = false;
    this.scrollTop = 0;
    this.editing = !url; // the address is being entered
    this.authOpen = false;
    this.loads = 0; // stream list loads started: only the latest one's result is used
    this.pending = null; // the load under way
    this.el = null; // its card
    this.reset();
  }

  /// Forget what the server listed (a new address)
  reset() {
    this.status = "idle"; // idle, loading, ok or err
    this.loaded = false; // the stream list is in
    this.listedAt = 0; // when it came, ms
    this.version = 0; // SeedLink major version spoken by the server, 0 if unknown
    this.pipeline = false; // the server takes commands without waiting for replies
    this.streams = []; // [{id, base, label, station, rest, format, end}]
    this.byId = new Map();
    this.filters = {}; // v4 filter dictionary: name -> description (labels included)
    this.groups = []; // streams by station, as groupStreams makes them
    this.listError = ""; // why the last stream list load failed
    this.organization = ""; // as the server reports it (INFO ID)
    this.ticked.clear();
    this.opened.clear();
    this.closed.clear();
  }

  get host() {
    return hostOf(this.url);
  }

  /// The name on its card: the organization the server reports, else its host
  get name() {
    return this.organization || this.host;
  }

  authCommand() {
    const user = this.user.trim();
    if (!this.pass) return null;
    return user ? `AUTH USERPASS ${user} ${this.pass}` : `AUTH JWT ${this.pass}`;
  }

  /// The streams entry for the URL: the selection's IDs and patterns
  picks() {
    return [...this.entries];
  }
}

const sourceById = (id) => state.sources.find((s) => s.id === id) || null;
const openSource = () => sourceById(state.open);
const sourceOf = (key) => sourceById(splitKey(key).source);

/// A server's number, as its card and its traces show it once there is
/// more than one: its place among the cards
const sourceNumber = (src) => state.sources.indexOf(src) + 1;

/// The badge naming a server (that of a stream key, or the server itself)
/// by its number, the host in its tooltip
function sourceBadge(keyOrSrc) {
  const src = typeof keyOrSrc === "string" ? sourceOf(keyOrSrc) : keyOrSrc;
  const el = document.createElement("span");
  el.className = "src";
  el.textContent = src ? sourceNumber(src) : "?";
  el.title = src ? `Server ${sourceNumber(src)}: ${src.host}` : "";
  return el;
}

/// The sources the URL lists, in order: those with an address
const urlSources = () => state.sources.filter((s) => s.url);

const { servers, spectro, helis, tab, ...rest } = fromUrl;

const state = {
  ...rest,
  sources: servers.map((o, i) => new Source(i + 1, o)),
  nextSource: servers.length + 1,
  open: 1, // the id of the card open, 0 for none
  spectro: "all", // "all" or a Set of stream keys
  helis: [], // stream keys with a helicorder tab, in order
  tab: "", // the stream key of the helicorder shown; "" for the traces
};
state.spectro = spectro === "all" ? "all" : new Set(spectro.map(keyFromUrl).filter(Boolean));
state.helis = [...new Set(helis.map(keyFromUrl).filter(Boolean))];
state.tab = keyFromUrl(tab) || "";

/// A stream key as the URL writes it ("ID" for the first server, "N/ID"
/// for server N) to the page's key, or null for a server not listed
function keyFromUrl(entry) {
  if (!entry) return null;
  const m = /^(\d+)\/(.+)$/.exec(entry);
  const src = urlSources()[(m ? Number(m[1]) : 1) - 1];
  return src ? keyOf(src.id, m ? m[2] : entry) : null;
}

/// A page's stream key as the URL writes it, or null when its server is gone
function keyToUrl(key) {
  const { source, id } = splitKey(key);
  const n = urlSources().findIndex((s) => s.id === source) + 1;
  if (!n) return null;
  return n === 1 ? id : `${n}/${id}`;
}

function spectroOn(key) {
  return state.spectro === "all" || state.spectro.has(key);
}

function defaultServer() {
  if (location.protocol === "https:") return `wss://${location.host}/seedlink`;
  if (location.protocol === "http:") return `ws://${location.host}/seedlink`;
  return "ws://localhost:18000/seedlink";
}

/// fdsnws-station on the server the page came from, as for SeedLink; none
/// for a page opened otherwise
function defaultStationWs() {
  return /^https?:$/.test(location.protocol) ? `${location.origin}/fdsnws/station/1/query` : "";
}

/// The options as URL parameters, each only when it differs from the
/// default (the server's, else the built-in one): the view kept in the
/// browser and the one a link carries
function viewParams() {
  const p = new URLSearchParams();
  const put = (name, value, dflt) => {
    if (value !== dflt) p.set(name, value);
  };
  const onOff = (v) => (v ? "1" : "0");
  const keys = (list) => [...list].sort().join(",");
  const urlKeys = (list) => [...list].map(keyToUrl).filter(Boolean);
  // the servers: the first one's parameters each against the defaults; the
  // others are a group, written in full when they or the first one differ
  // from the defaults' (a URL naming a server names them all)
  const srcs = urlSources();
  const extras = (list) => list.slice(1).map((o) => o.url).join("\n");
  const own = srcs[0]?.url !== base.servers[0].url || extras(srcs) !== extras(base.servers);
  srcs.forEach((s, i) => {
    const n = nth(i + 1);
    const b = own && i > 0 ? { url: null, picks: [], forceV3: false, stationWs: "" } : base.servers[i];
    if (i === 0 && own) p.set("server", s.url);
    else put(`server${n}`, s.url, b.url);
    put(`streams${n}`, keys(s.picks()), keys(b.picks));
    put(`proto${n}`, s.forceV3 ? "3" : "4", b.forceV3 ? "3" : "4");
    put(`stationws${n}`, s.stationWs, b.stationWs);
  });
  if (!srcs.length) p.set("server", ""); // every server removed: this host's on reload
  put("depth", state.depth, base.depth);
  put("colors", state.colors, base.colors);
  put("onecolor", onOff(state.oneColor), onOff(base.oneColor));
  put("openstations", String(state.openStations), String(base.openStations));
  put("debug", onOff(state.debug), onOff(base.debug));
  put("height", state.height, base.height);
  for (const name of [...TRACE_FLAGS, "phases"]) {
    put(name, onOff(state[name]), onOff(base[name]));
  }
  put(
    "spectro",
    state.spectro === "all" ? "all" : keys(urlKeys(state.spectro)),
    base.spectro === "all" ? "all" : keys(base.spectro),
  );
  put("heli", urlKeys(state.helis).join(","), base.helis.join(","));
  put("tab", (state.tab && keyToUrl(state.tab)) || "", base.tab);
  put("helispan", state.heliSpan, base.heliSpan);
  put("heliline", state.heliLine, base.heliLine);
  put("filter", state.waveFilter, base.waveFilter);
  put("helifilter", state.heliFilter, base.heliFilter);
  put("eventws", state.eventWs, base.eventWs);
  put("eventrefresh", String(state.eventRefresh), String(base.eventRefresh));
  put("eventdist", state.eventRule.dist.join(","), base.eventRule.dist.join(","));
  put("eventmag", state.eventRule.mag.join(","), base.eventRule.mag.join(","));
  put("favicon", state.favicon, base.favicon);
  put("icon", state.icon, base.icon);
  return p;
}

/// Offer the filters in a select, `id` chosen; one from a link that is not
/// a preset is added to the list, as Custom
function fillFilters(select, id) {
  select.replaceChildren(...FILTERS.map((f) => Object.assign(new Option(f.label, f.id), { title: f.title })));
  const spec = parseFilter(id);
  if (spec && !FILTERS.some((f) => f.id === spec.id)) {
    select.add(Object.assign(new Option("Custom", spec.id), { title: filterTitle(spec) }));
  }
  select.value = spec?.id || "";
}

/// Make a filter's controls in `box` (.filterbox): a slider with a handle each for the
/// lowest and the highest frequency passed, at its end for no limit, and below it
/// the two frequencies and the list of presets.  `onInput(id)` is
/// called as a handle moves, no more often than it has time for, and with
/// every choice made; `onChange(id, slid)` when one is made: a handle released
/// or stepped by a key (slid), or a filter picked from the list
function filterControl(box, { onInput = () => {}, onChange = () => {} }) {
  box.innerHTML =
    '<span>Filter</span><div><div class="band"></div><div class="under"><span class="min" aria-hidden="true"></span>' +
    '<select aria-label="Filter presets"></select><span class="max" aria-hidden="true"></span></div></div>';
  const select = box.querySelector("select");
  const band = box.querySelector(".band");
  let stops = filterStops(viewer.filterRate);
  let spec = null;
  let held = false; // a handle is held: a new scale waits
  let timer = 0;
  let cost = 0; // of the last onInput, ms
  const handle = (name) => {
    const el = document.createElement("input");
    el.type = "range";
    el.min = 0;
    el.step = 1;
    el.setAttribute("aria-label", name);
    return el;
  };
  const lo = handle("Lowest frequency passed");
  const hi = handle("Highest frequency passed");
  band.replaceChildren(lo, hi);

  const show = () => {
    const end = stops.length + 1;
    const [a, b] = stopsOf(spec, stops);
    lo.max = hi.max = end;
    lo.value = a;
    hi.value = b;
    band.style.setProperty("--lo", a / end);
    band.style.setProperty("--hi", b / end);
    box.querySelector(".min").textContent = spec?.lo ? `${spec.lo} Hz` : "No min";
    box.querySelector(".max").textContent = spec?.hi ? `${spec.hi} Hz` : "No max";
    for (const [el, f] of [[lo, spec?.lo], [hi, spec?.hi]]) {
      const text = f ? `${f} Hz` : "no limit";
      el.setAttribute("aria-valuetext", text);
      el.title = `${el.getAttribute("aria-label")}: ${text}`;
    }
  };
  const run = () => {
    timer = 0;
    const t = performance.now();
    onInput(spec?.id || "");
    cost = performance.now() - t;
  };
  const queue = () => {
    timer ||= setTimeout(run, Math.max(16, 3 * cost));
  };
  const move = (el) => {
    const [a, b] = stopsOf(spec, stops);
    const v = Number(el.value);
    let next = spec;
    // a stop short of the other handle; the other corner stays exactly as it is
    if (el === lo) {
      const p = Math.min(v, b - 1);
      if (p !== a && (p > a) === (v > a)) next = rangeFilter(p ? stops[p - 1] : null, spec?.hi ?? null);
    } else {
      const p = Math.max(v, a + 1);
      if (p !== b && (p > b) === (v > b)) next = rangeFilter(spec?.lo ?? null, p <= stops.length ? stops[p - 1] : null);
    }
    if (next !== spec) {
      spec = next;
      fillFilters(select, spec?.id);
      queue();
    }
    show();
  };
  const release = () => {
    if (!held) return;
    held = false;
    stops = filterStops(viewer.filterRate);
    show();
  };
  for (const el of [lo, hi]) {
    el.onpointerdown = () => (held = true);
    el.oninput = () => move(el);
    el.onchange = () => {
      release();
      onChange(spec?.id || "", true);
    };
    // a handle let go where it was taken makes no change event
    el.onpointerup = el.onpointercancel = el.onblur = () => setTimeout(release);
  }
  select.onchange = () => {
    spec = parseFilter(select.value);
    show();
    queue();
    onChange(spec?.id || "", false);
  };
  return {
    /// Show a filter, without calling back
    set(id) {
      clearTimeout(timer);
      timer = 0;
      spec = parseFilter(id);
      fillFilters(select, id);
      show();
    },
    /// Take the scale from viewer.filterRate again; the filter stays as it is
    rescale() {
      if (held) return;
      stops = filterStops(viewer.filterRate);
      show();
    },
  };
}

/// Keep the view in this tab, for a reload
function saveView() {
  const q = viewParams().toString();
  try {
    if (q) sessionStorage.setItem(VIEW_KEY, q);
    else sessionStorage.removeItem(VIEW_KEY);
  } catch (_) {
    // storage refused (private mode, full): the view lasts for this page
  }
}

/// A link to the view: the page's address with the view's parameters
function viewLink() {
  const q = viewParams().toString();
  return `${location.origin}${location.pathname}${q ? `?${q}` : ""}`;
}

// ---------------------------------------------------------------- status

function setState(kind, text) {
  $("dot").className = `dot ${kind}`;
  $("statetext").textContent = text;
}

function message(text, isError = false) {
  const m = $("message");
  m.textContent = text;
  m.className = isError ? "err" : "";
}

/// The status line under a service in the settings
function note(id, text, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.classList.toggle("err", isError);
}

/// How long ago something was, from its age in ms: "42 s ago"
function ageText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 2) return "just now";
  if (s < 60) return `${s} s ago`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min ago`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""} ago`;
}

/// Why a fetch failed; a TypeError is the browser refusing it or the
/// network failing, which CORS headers missing on the service also cause
function fetchError(e) {
  const why = e?.message || String(e);
  return e instanceof TypeError ? `${why} (network error, or the service sends no CORS headers)` : why;
}

function hostOf(url) {
  try {
    return new URL(url).host || url;
  } catch (_) {
    return url;
  }
}

/// The scheme, host and port of a URL: the server that credentials are for
function originOf(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch (_) {
    return url;
  }
}

/// While debugging, log to the console what a connection to a SeedLink
/// server, by its name, did, sent (>) or received (<)
function debugLog(url, name, text, timeMs = Date.now()) {
  if (!state.debug) return;
  // info: Chrome hides console.debug unless asked for
  console.info(`[SeedLink] ${new Date(timeMs).toISOString()} ${hostOf(url)} ${name}: ${text}`);
}

/// Name the phase marks under the pointer in a pop-up beside it, within the
/// pop-up's parent; hidden without any.  at: {marks, x, y} (px in the parent),
/// or nothing
function showMarkTip(tip, at) {
  tip.hidden = !at?.marks.length;
  if (tip.hidden) return;
  tip.textContent = at.marks.map((m) => `${m.phase}  ${m.text}`).join("\n");
  // right of and below the pointer, or the other side where it doesn't fit
  const place = (p, size, room) => Math.round(Math.max(0, Math.min(room - size, p + 12 + size > room ? p - 12 - size : p + 12)));
  const { clientWidth, clientHeight } = tip.parentElement;
  const left = place(at.x, tip.offsetWidth, clientWidth);
  const top = place(at.y, tip.offsetHeight, clientHeight);
  tip.style.transform = `translate(${left}px, ${top}px)`;
}

/// A channel's details for its trace name's tooltip
function channelTip(c) {
  const fixed = (v, d) => (v === null ? "" : `${+v.toFixed(d)}`);
  return [
    `${fixed(c.lat, 4)}°, ${fixed(c.lon, 4)}°${c.elevation !== null ? `, elevation ${c.elevation} m` : ""}` +
      `${c.depth ? `, depth ${c.depth} m` : ""}`,
    c.sensor,
    c.azimuth !== null || c.dip !== null ? `Azimuth ${fixed(c.azimuth, 1)}°, dip ${fixed(c.dip, 1)}°` : "",
    c.scale !== null
      ? `Scale ${c.scale} ${c.scaleUnits}` +
        `${c.scaleFreq !== null ? ` at ${c.scaleFreq} Hz` : ""}`
      : "",
    c.rate !== null ? `${c.rate} samples/s` : "",
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------- discovery

/// Epoch milliseconds for an ISO time as servers write it (any number of
/// fraction digits, with or without a zone, UTC when none), or null
function parseTime(iso) {
  if (!iso) return null;
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)?$/i.exec(iso.trim());
  const ms = m ? Date.parse(`${m[1]}${m[3] || "Z"}`) : Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return m?.[2] ? ms + Number(`0.${m[2]}`) * 1000 : ms;
}

/// Milliseconds in an ISO 8601 duration such as PT5M or P1DT2H, or 0
function durationMs(text) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    text || "",
  );
  if (!m || /^P$|T$/i.test(text)) return 0;
  const [d, h, mi, s] = m.slice(1).map((v) => Number(v || 0));
  return (((d * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

/// An ISO 8601 duration as the lists show them, in the largest unit that
/// divides it: "2 hours", "15 min", "90 s"
function durationLabel(text) {
  const s = durationMs(text) / 1000;
  if (s % 3600 === 0) return s === 3600 ? "1 hour" : `${s / 3600} hours`;
  return s % 60 === 0 ? `${s / 60} min` : `${s} s`;
}

/// An ISO 8601 duration parameter: `text` when it is one within
/// [lo, hi] ms, otherwise `fallback`
function durationParam(text, [lo, hi], fallback) {
  const ms = durationMs(text);
  return ms >= lo && ms <= hi ? text : fallback;
}

/// A helicorder's line length: within HELI_LINE_MS and giving at most
/// HELI_LINES lines over `span`, otherwise the default
function heliLineParam(text, span) {
  const line = durationParam(text, HELI_LINE_MS, HELI_LINE);
  return durationMs(span) / durationMs(line) <= HELI_LINES ? line : HELI_LINE;
}

/// The Event refresh in seconds, from a parameter or the settings box:
/// the nearest within EVENT_REFRESH to EVENT_REFRESH_MAX; the least for
/// none or not a number
function refreshSeconds(value) {
  const s = Math.round(Number(value));
  return Number.isNaN(s) ? EVENT_REFRESH : Math.min(EVENT_REFRESH_MAX, Math.max(EVENT_REFRESH, s));
}

/// The openstations value, from a parameter or the settings box: a whole
/// number, 0 (stations start closed) or more; else OPEN_STATIONS
function stationCount(value) {
  const text = String(value ?? "").trim();
  return /^\d{1,9}$/.test(text) ? Number(text) : OPEN_STATIONS;
}

/// A stream as listed by discover, for the stream list
function makeStream({ id, format, endTime }) {
  const split = splitId(id);
  const end = parseTime(endTime);
  return {
    id,
    base: baseId(id),
    label: labelOf(id),
    station: split ? split.station : id,
    rest: split ? split.rest : "",
    format: format || "",
    end, // ms, or null
    idle: end === null || Date.now() - end > IDLE_SECONDS * 1000,
  };
}

// ---------------------------------------------------------------- stream list

/// Select the streams a server's entries name: an ID itself, listed by the
/// server or not (it is requested anyway), and a pattern the streams on its
/// list it matches.  Returns the patterns matching none.  A pattern is
/// matched against the whole ID, label included (streamPattern: IU_*
/// selects no labeled copies, *:LL the LL ones).
function expandPatterns(src) {
  src.selected = new Set();
  src.matches = new Map();
  for (const e of src.entries) {
    if (!isPattern(e)) {
      src.selected.add(e);
      src.matches.set(e, src.byId.has(e) ? [e] : []);
      continue;
    }
    const re = streamPattern(e);
    const ids = src.streams.filter((s) => re.test(s.id)).map((s) => s.id);
    src.matches.set(e, ids);
    for (const id of ids) src.selected.add(id);
  }
  return src.entries.filter((e) => isPattern(e) && !src.matches.get(e).length);
}

/// Add stream IDs or patterns, none there already, to a server's
/// selection, each a tile
function addEntries(src, adds) {
  src.entries.push(...adds);
  expandPatterns(src);
  if (src.loaded)
    message(adds.some((e) => src.matches.get(e).length) ? "" : `No streams on the server's list match ${adds.join(" or ")}`);
  selectionChanged();
}

function removeEntry(src, entry) {
  src.entries = src.entries.filter((e) => e !== entry);
  expandPatterns(src);
  selectionChanged();
}

/// Show a change to the open server's selection: its tiles, the marks in
/// the list and the counts
function selectionChanged() {
  renderSelection();
  renderList();
}

/// The open server's selection, a tile for each ID and pattern, with the
/// number of streams a pattern matches
function renderSelection() {
  const src = openSource();
  if (!src) return;
  $("selnum").textContent = src.selected.size ? src.selected.size.toLocaleString() : "";
  $("selclear").hidden = !src.entries.length;
  $("selnote").hidden = src.entries.length > 0;
  $("tiles").replaceChildren(
    ...src.entries.map((e) => {
      const tile = document.createElement("span");
      const ids = src.matches.get(e) || [];
      const pattern = isPattern(e);
      const none = src.loaded && !ids.length;
      tile.className = `tile${pattern ? " pattern" : ""}${none ? " none" : ""}`;
      tile.title = !src.loaded
        ? e
        : !pattern
          ? none
            ? `${e} is not in the server's list: requested anyway`
            : e
          : none
            ? `${e} matches no streams on this server`
            : `${e} matches ${plural(ids.length, "stream")}`;
      const text = document.createElement("span");
      text.className = "id";
      text.textContent = e;
      tile.append(text);
      if (pattern && src.loaded) {
        const n = document.createElement("span");
        n.className = "n";
        n.textContent = ids.length.toLocaleString();
        tile.append(n);
      }
      const x = document.createElement("button");
      x.type = "button";
      x.textContent = "×";
      x.title = `Remove ${e}`;
      x.setAttribute("aria-label", `Remove ${e}`);
      x.onclick = () => removeEntry(src, e);
      tile.append(x);
      return tile;
    }),
  );
}

// ---------------------------------------------------------------- will add

/// What Add would add to a server's selection, which "Will add" shows: for
/// the streams ticked, patterns that select them (the boxes' own when it
/// selects just those), else the boxes' pattern.  Returns {entries, fresh}:
/// each entry {text, ids: the listed streams it selects, had: how many of
/// them are selected already, present: it is in the selection}, and the
/// number of streams new to the selection.
function pendingAdd(src) {
  const typed = filtering(src) ? builderGlobs(src.codes) : [];
  const matches = (glob) => {
    if (!isPattern(glob)) return src.byId.has(glob) ? [glob] : [];
    const re = streamPattern(glob);
    return src.streams.filter((s) => re.test(s.id)).map((s) => s.id);
  };
  let entries = typed.map((text) => ({ text, ids: matches(text) }));
  if (src.ticked.size) {
    const found = new Set(entries.flatMap((e) => e.ids));
    const exact =
      [...src.ticked].every((id) => found.has(id)) &&
      [...found].every((id) => src.ticked.has(id) || src.selected.has(id));
    if (exact) entries = entries.filter((e) => e.ids.some((id) => src.ticked.has(id)));
    else {
      const texts = compactPatterns(src.ticked, src.streams.map((s) => s.id), src.selected);
      entries = texts.map((text) => ({ text, ids: null })); // matched below, those shown
    }
  }
  const have = new Set(src.entries.map((e) => e.toUpperCase()));
  // the streams ticked are the ones added: compactPatterns is exact
  const fresh = src.ticked.size
    ? src.ticked.size
    : new Set(entries.flatMap((e) => e.ids).filter((id) => !src.selected.has(id))).size;
  return {
    entries: entries.map((e) => ({
      text: e.text,
      get ids() {
        return (e.ids ??= matches(e.text));
      },
      get had() {
        return this.ids.filter((id) => src.selected.has(id)).length;
      },
      present: have.has(e.text.toUpperCase()),
    })),
    fresh,
  };
}

/// Show what Add would add, for the open server, on the button too
function renderPending() {
  const src = openSource();
  if (!src) return;
  const { entries, fresh } = pendingAdd(src);
  const rows = entries.slice(0, PREVIEW_ROWS).map((e) => {
    const row = document.createElement("div");
    row.className = "entry";
    const text = document.createElement("span");
    text.className = "id";
    text.textContent = text.title = e.text;
    row.append(text);
    const n = document.createElement("span");
    n.className = "n";
    const said = [];
    if (e.present) said.push("already selected");
    else if (src.loaded) {
      const count = e.ids.length;
      if (!count) said.push(isPattern(e.text) ? "no streams match" : "not in the server's list: requested anyway");
      else {
        said.push(plural(count, "stream"));
        if (e.had) said.push(e.had === count ? "all already selected" : `${e.had.toLocaleString()} already selected`);
        if (src.hideIdle && !src.ticked.size) {
          const idle = e.ids.filter((id) => src.byId.get(id).idle && !src.selected.has(id)).length;
          if (idle) said.push(`${idle.toLocaleString()} idle and hidden`);
        }
      }
      row.classList.toggle("none", !count);
    }
    n.textContent = said.join(", ");
    row.append(n);
    return row;
  });
  const note = (text) => Object.assign(document.createElement("div"), { className: "entrynote", textContent: text });
  if (entries.length > PREVIEW_ROWS) rows.push(note(`and ${(entries.length - PREVIEW_ROWS).toLocaleString()} more entries`));
  if (src.ticked.size) {
    const keep = streamFilter(src);
    const away = [...src.ticked].filter((id) => !keep(src.byId.get(id))).length;
    if (away) rows.push(note(`${away.toLocaleString()} ticked ${away === 1 ? "stream is" : "streams are"} not listed now`));
  }
  if (!rows.length) rows.push(note("Enter codes or tick streams"));
  $("pending").replaceChildren(...rows);
  $("untick").hidden = !src.ticked.size;
  const adds = entries.filter((e) => !e.present);
  $("badd").disabled = !adds.length;
  $("badd").textContent = !adds.length
    ? "Add"
    : fresh
      ? `Add ${plural(fresh, "stream")}`
      : adds.every((e) => !isPattern(e.text))
        ? src.loaded
          ? "Add anyway"
          : "Add"
        : "Add pattern";
}

/// Tick streams for Add, or untick them, and show it: the rows stay as
/// they are.  Streams already selected are left out.
function tickStreams(streams, on) {
  const src = list.src;
  for (const s of streams) {
    if (on && !src.selected.has(s.id)) src.ticked.add(s.id);
    else src.ticked.delete(s.id);
  }
  // the rows are painted again: keep the focus on the box it is on
  const row = document.activeElement?.closest?.(".sta, .chan")?._row;
  paintList(true);
  if (row) [...list.window.children].find((n) => n._row === row)?.querySelector("input").focus({ preventScroll: true });
  renderAllBox();
  renderPending();
}

/// Set a box standing for several streams: ticked when all are ticked or
/// selected, part ticked when some are; it can't be used when there is
/// nothing left to tick
function setGroupBox(box, src, streams) {
  const added = streams.filter((s) => src.selected.has(s.id)).length;
  const on = added + streams.filter((s) => src.ticked.has(s.id)).length;
  box.checked = streams.length > 0 && on === streams.length;
  box.indeterminate = on > 0 && on < streams.length;
  box.disabled = added === streams.length;
  return { added, on };
}

/// "All listed", and the count of what is listed
function renderAllBox() {
  const src = openSource();
  const listed = list.stations.flatMap((r) => r.shown);
  setGroupBox($("tickall"), src, listed);
  $("bcount").textContent = !src.loaded
    ? ""
    : `${plural(listed.length, "stream")} in ${plural(list.stations.length, "station")}`;
}

// ---------------------------------------------------------------- pattern builder

const CODE_FIELDS = ["net", "sta", "loc", "chan"];
const MAX_SUGGESTIONS = 300;
const BOTH = "+"; // the Label choice for streams with a label and without

/// The builder's boxes, as typed, and its Label choice: "" for streams
/// without a label, a label, * for any or BOTH
function builderCodes() {
  const codes = Object.fromEntries(CODE_FIELDS.map((f) => [f, $(`b${f}`).value]));
  codes.label = $("blabelbox").hidden ? "" : $("blabel").value;
  return codes;
}

/// The codes with a ":LABEL" typed in Chan taken as the label (the Label
/// choice comes first)
function splitLabel(codes) {
  const i = codes.chan.indexOf(":");
  if (i < 0) return codes;
  return { ...codes, chan: codes.chan.slice(0, i), label: codes.label || codes.chan.slice(i + 1) };
}

/// The patterns the builder makes: one, or for BOTH one without a label
/// and one for any
function builderGlobs(codes) {
  const c = splitLabel(codes);
  return c.label === BOTH
    ? [codesPattern({ ...c, label: "" }), codesPattern({ ...c, label: "*" })]
    : [codesPattern(c)];
}

/// A test of a stream ID against patterns: whether any matches it
function matcher(globs) {
  const res = globs.map(streamPattern);
  return (id) => res.some((re) => re.test(id));
}

/// The Label choices for a server: its labels, each titled with the
/// server's description, between "No label" and "Any label" / "With and
/// without"; hidden when its list has none.  The choice is kept when it is
/// still there, else "No label".
function updateLabels(src, value = $("blabel").value) {
  const box = $("blabel");
  const labels = [...new Set(src.streams.map((s) => s.label).filter(Boolean))].sort(byText);
  $("blabelbox").hidden = !labels.length;
  box.replaceChildren(
    Object.assign(new Option("No label", ""), { title: "Streams without a label" }),
    ...labels.map((l) => Object.assign(new Option(l, l), { title: src.filters[l] || `The ${l} copies` })),
    Object.assign(new Option("Any label", "*"), { title: "Labeled copies, any label" }),
    Object.assign(new Option("With and without", BOTH), { title: "Streams without a label and labeled copies: two tiles" }),
  );
  box.value = value;
  if (box.selectedIndex < 0) box.value = "";
}

/// A stream ID's codes as the builder's boxes write them: an empty
/// location as "--", a channel of single-character codes run together
function idCodes(id) {
  const split = splitId(id);
  if (!split) return null;
  const [net, sta, loc, ...chan] = split.parts;
  return { net, sta, loc: loc || "--", chan: chan.join(chan.every((c) => c.length === 1) ? "" : "_") };
}

/// Take in the builder's boxes: the open server's filter, and for each box
/// the codes on its list that fit the other boxes
function updateBuilder() {
  const src = openSource();
  if (!src) return;
  src.codes = builderCodes();
  $("bclear").hidden = !filtering(src);
  updateSuggestions(src, src.codes);
}

/// For each box, the codes on the open server's list that fit the other boxes
function updateSuggestions(src, codes) {
  if (!src.loaded) return;
  const plain = splitLabel(codes); // a label typed in Chan kept when Chan is left out
  const tests = CODE_FIELDS.map((f) => matcher(builderGlobs({ ...plain, [f]: "" })));
  const found = CODE_FIELDS.map(() => new Set());
  for (const s of src.streams) {
    let c = null;
    for (let i = 0; i < CODE_FIELDS.length; i++) {
      if (found[i].size >= MAX_SUGGESTIONS || !tests[i](s.id)) continue;
      c ??= idCodes(s.id);
      if (c) found[i].add(c[CODE_FIELDS[i]]);
    }
  }
  CODE_FIELDS.forEach((f, i) => {
    const opts = [...found[i]].sort(byText).map((v) => {
      const o = document.createElement("option");
      o.value = v;
      return o;
    });
    $(`b${f}list`).replaceChildren(...opts);
  });
}

/// Put the open server's builder values in the boxes
function showBuilder(src) {
  for (const f of CODE_FIELDS) $(`b${f}`).value = src.codes[f];
  updateLabels(src, src.codes.label);
  updateBuilder();
}

/// Empty the boxes, listing every stream
function resetBuilder() {
  for (const f of CODE_FIELDS) $(`b${f}`).value = "";
  $("blabel").value = "";
  updateBuilder();
  renderList();
  $("bnet").focus({ preventScroll: true });
}

/// Whether the pattern builder's boxes hold anything: they then filter the list
const filtering = (src) => Object.values(src.codes).some((v) => v.trim() !== "");

/// Whether a stream passes the pattern builder's boxes, matched as the
/// pattern they make is, and the "Hide idle" box
function streamFilter(src) {
  const test = filtering(src) ? matcher(builderGlobs(src.codes)) : null;
  return (s) => (!test || test(s.id)) && !(src.hideIdle && s.idle && !src.selected.has(s.id));
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/// Streams grouped by station, both in order; built once per load
function groupStreams(streams) {
  const byStation = new Map();
  for (const s of streams) {
    if (!byStation.has(s.station)) byStation.set(s.station, []);
    byStation.get(s.station).push(s);
  }
  const order = (a, b) => byText(a.rest, b.rest) || byText(a.label, b.label);
  return [...byStation]
    .sort((a, b) => byText(a[0], b[0]))
    .map(([station, list]) => ({ station, streams: list.sort(order) }));
}

// The stream list, of the open card's server, is virtual: every row has the
// same height, and only the rows in view (and a few either side) are in the
// document, so that servers with thousands of stations and many more
// streams stay quick.  The height is --row-h in index.html: larger on touch
// screens.
const OVERSCAN = 10;

const list = {
  src: null, // the Source listed
  stations: [], // the stations listed, {station, shown, open}: shown, their streams listed
  rows: [], // those, each followed by {stream} for its streams when open
  spacer: null, // sized to every row, holding .rows
  window: null, // the rows painted, from row `first` up to `last`
  first: 0,
  last: 0,
  rowH: 24, // px, from --row-h
  builderOf: null, // the stream list the pattern builder last read
};

/// A station is as the user left it, else open when `few` stations are listed
function stationOpen(src, station, few) {
  if (src.opened.has(station)) return true;
  if (src.closed.has(station)) return false;
  return few;
}

/// A line of text in place of the list
function listNote(text, kind = "") {
  const el = document.createElement("div");
  el.className = `empty ${kind}`;
  el.textContent = text;
  return el;
}

/// Rebuild the rows of the open card's list: after loading, filtering, or
/// opening or closing a station
function renderList() {
  const el = $("streamlist");
  const src = openSource();
  updateSelCount();
  list.stations = [];
  list.rows = [];
  list.src = src;
  if (!src) return;
  $("cardbody").classList.toggle("loaded", src.loaded);
  renderSelection();
  if (list.builderOf !== src.streams) {
    list.builderOf = src.streams;
    updateLabels(src);
    updateBuilder(); // its suggestions, from the list now in
  }
  if (src.loaded && src.status !== "loading") {
    const keep = streamFilter(src);
    for (const g of src.groups) {
      const shown = g.streams.filter(keep);
      if (shown.length) list.stations.push({ station: g.station, shown, open: false });
    }
  }
  renderAllBox();
  renderPending();
  if (!src.url) {
    el.replaceChildren();
    return;
  }
  if (src.status === "loading") {
    const loading = document.createElement("div");
    loading.className = "loading";
    const spin = document.createElement("span");
    spin.className = "spinner";
    loading.append(spin, `Loading streams from ${src.host}…`);
    el.replaceChildren(loading);
    return;
  }
  if (src.listError) {
    const note = listNote(src.listError, "err");
    const retry = document.createElement("button");
    retry.textContent = "Try again";
    retry.onclick = () => loadStreams(src);
    note.append(retry);
    el.replaceChildren(note);
    return;
  }
  if (!src.loaded) {
    el.replaceChildren(listNote("Not connected."));
    return;
  }
  if (!src.streams.length) {
    el.replaceChildren(listNote("The server lists no streams."));
    return;
  }
  const few = list.stations.length < state.openStations;
  for (const r of list.stations) {
    r.open = stationOpen(src, r.station, few);
    list.rows.push(r);
    if (r.open) for (const s of r.shown) list.rows.push({ stream: s });
  }
  if (!list.rows.length) {
    el.replaceChildren(listNote(filtering(src) ? "No streams match the Net, Sta, Loc and Chan codes." : "Every stream is idle, and hidden."));
    return;
  }
  if (!list.spacer || list.spacer.parentNode !== el) {
    list.spacer = document.createElement("div");
    list.spacer.className = "spacer";
    list.window = document.createElement("div");
    list.window.className = "rows";
    list.spacer.append(list.window);
    el.replaceChildren(list.spacer);
  }
  list.rowH = parseFloat(getComputedStyle(el).getPropertyValue("--row-h")) || 24;
  list.spacer.style.height = `${list.rows.length * list.rowH}px`;
  paintList(true);
}

/// Paint the rows in view.  Rows still in view are kept, so scrolling
/// adds and removes rows only at the edges (and a focused box stays).
function paintList(force = false) {
  const el = $("streamlist");
  if (!list.spacer || list.spacer.parentNode !== el) return;
  const h = list.rowH;
  const first = Math.max(0, Math.floor(el.scrollTop / h) - OVERSCAN);
  const last = Math.min(list.rows.length, Math.ceil((el.scrollTop + el.clientHeight) / h) + OVERSCAN);
  const w = list.window;
  const make = (i) => {
    const r = list.rows[i];
    const node = r.stream ? channelRow(r.stream) : stationRow(r);
    node._row = r;
    return node;
  };
  if (force || first >= list.last || last <= list.first) {
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) frag.append(make(i));
    w.replaceChildren(frag);
  } else {
    for (let i = list.first; i < first; i++) w.firstChild.remove();
    for (let i = last; i < list.last; i++) w.lastChild.remove();
    for (let i = Math.min(list.first, last) - 1; i >= first; i--) w.prepend(make(i));
    for (let i = Math.max(list.last, first); i < last; i++) w.append(make(i));
  }
  list.first = first;
  list.last = last;
  w.style.transform = `translateY(${first * h}px)`;
}

function toggleStation(station, open) {
  const src = list.src;
  if (open) {
    src.opened.add(station);
    src.closed.delete(station);
  } else {
    src.opened.delete(station);
    src.closed.add(station);
  }
  renderList();
  for (const node of list.window?.children || []) {
    if (node._row.station === station) node.querySelector(".twisty").focus({ preventScroll: true });
  }
}

/// A tick box for a row
function tickBox(label) {
  const box = document.createElement("input");
  box.type = "checkbox";
  box.setAttribute("aria-label", label);
  return box;
}

function stationRow(r) {
  const src = list.src;
  const row = document.createElement("div");
  const box = tickBox(`Tick ${r.station}'s streams listed`);
  const { added, on } = setGroupBox(box, src, r.shown);
  const total = r.shown.length;
  row.className = on ? "sta on" : "sta";
  box.title = box.disabled ? "Already selected" : `Tick ${r.station}'s streams listed, to add`;
  box.onchange = () => tickStreams(r.shown, box.checked);
  const twisty = document.createElement("button");
  twisty.className = "twisty";
  twisty.textContent = r.open ? "▾" : "▸";
  twisty.title = r.open ? "Hide channels" : "Show channels";
  twisty.setAttribute("aria-label", `${twisty.title} of ${r.station}`);
  twisty.setAttribute("aria-expanded", String(r.open));
  twisty.onclick = () => toggleStation(r.station, !r.open);
  const name = document.createElement("button");
  name.className = "name";
  name.tabIndex = -1; // the same as the arrow
  name.textContent = r.station;
  name.title = twisty.title;
  name.onclick = twisty.onclick;
  const n = document.createElement("span");
  n.className = "badge";
  n.textContent = on ? `${on}/${total}` : total;
  n.title = [`${total} listed`, on > added && `${on - added} ticked`, added && `${added} already selected`].filter(Boolean).join(", ");
  row.append(box, twisty, name);
  if (added === total) row.append(addedTag());
  row.append(n);
  return row;
}

/// The mark of a row whose streams are selected already
function addedTag() {
  return Object.assign(document.createElement("span"), { className: "added", textContent: "added" });
}

function channelRow(s) {
  const src = list.src;
  const row = document.createElement("label");
  const added = src.selected.has(s.id);
  const box = tickBox(s.id);
  box.checked = added || src.ticked.has(s.id);
  box.disabled = added;
  box.onchange = () => tickStreams([s], box.checked);
  row.className = `chan${s.idle ? " stale" : ""}${box.checked ? " on" : ""}`;
  const by = added ? src.entries.filter((e) => src.matches.get(e)?.includes(s.id)) : [];
  row.title =
    s.id +
    (s.end ? `\nlatest data ${new Date(s.end).toISOString().replace(".000Z", "Z")}` : "") +
    (added ? `\nSelected by ${by.join(" and ")}: remove that under Selected to take it away` : "");
  const fmt = document.createElement("span");
  fmt.className = "fmt";
  fmt.textContent = s.format ? `mseed${s.format}` : "";
  // an empty location code is shown as "--", as in SeedLink v3
  const name = s.rest ? (s.rest.startsWith("_") ? `--${s.rest}` : s.rest) : s.base;
  row.append(box, name);
  if (s.label) {
    const tag = document.createElement("span");
    tag.className = "label";
    tag.textContent = s.label;
    tag.title = src.filters[s.label] || `labeled copy: ${s.label}`;
    row.append(tag);
  }
  if (added) row.append(addedTag());
  row.append(fmt);
  return row;
}

/// The counts: on each card, at the panel's foot and on its handle
function updateSelCount() {
  const total = state.sources.reduce((n, s) => n + s.selected.size, 0);
  const servers = state.sources.filter((s) => s.selected.size).length;
  const el = $("selcount");
  el.textContent = `${total.toLocaleString()} selected${servers > 1 ? ` · ${servers} servers` : ""}`;
  el.title =
    total > MANY_STREAMS
      ? "Many streams: each holds its data for 1.5 windows in memory, and connecting takes longer with servers that do not accept pipelined commands"
      : "";
  el.classList.toggle("many", total > MANY_STREAMS);
  $("sidecount").textContent = total ? total.toLocaleString() : "";
  const apply = $("apply");
  apply.disabled = !viewChanges();
  apply.title = apply.disabled
    ? viewer.feeds.size
      ? "The streams selected are the ones viewed: change the selection to view others"
      : "Select streams to view"
    : viewer.feeds.size
      ? "View the streams now selected on every server, in place of those viewed"
      : "View the streams selected on every server";
  for (const s of state.sources) updateCard(s);
}

/// Whether View would change what is viewed: a server's streams to view
/// are not those its feed asks for, its feed would start again (a new
/// address, protocol or credentials) or stop, or a server not yet listed
/// has streams selected
function viewChanges() {
  for (const feed of viewer.feeds.values()) if (!sourceById(feed.src.id)) return true; // server removed
  for (const src of state.sources) {
    const feed = viewer.feeds.get(src.id);
    if (!src.loaded) {
      // listed first on View; a feed whose list fails to load is left as it is
      if (src.url && src.selected.size && (!feed || feed.url !== src.url || feed.auth !== src.authCommand()))
        return true;
      continue;
    }
    const keys = linksOf(src.selected, src.version).flatMap((l) => l.ids.map((id) => keyOf(src.id, id)));
    if (!keys.length) {
      if (feed) return true; // would stop
      continue;
    }
    if (!feed || !feed.matches(src) || keys.length !== feed.keys.length) return true;
    const had = new Set(feed.keys);
    if (keys.some((k) => !had.has(k))) return true;
  }
  return false;
}

// ---------------------------------------------------------------- cards

/// A card's state, for its dot and the line under its name; `quiet` when
/// all is well, so the line can name the host instead
function cardState(src) {
  if (!src.url) return { kind: "", text: "Enter an address to connect" };
  if (src.status === "loading") return { kind: "warn", text: "Connecting…" };
  // streaming carries on whatever a later list load did
  const feed = viewer.feeds.get(src.id);
  if (feed) {
    const detail = feed.detail;
    if (detail) return { kind: "err", text: feed.failed.size ? "Authentication failed" : "Reconnecting", title: detail };
    const states = [...feed.links.values()];
    if (states.every(Boolean)) return { kind: "ok live", text: "Streaming", quiet: true };
    return { kind: "warn", text: "Connecting…" };
  }
  if (src.listError) return { kind: "err", text: "Not connected" };
  if (src.loaded) {
    return { kind: "ok", text: plural(src.streams.length, "stream"), quiet: true };
  }
  return { kind: "", text: "Not connected" };
}

function makeCard(src) {
  const card = $("card-template").content.firstElementChild.cloneNode(true);
  card.dataset.id = src.id;
  card.querySelector(".cardtoggle").onclick = () => openCard(state.open === src.id ? 0 : src.id);
  card.querySelector(".more").onclick = (ev) => {
    ev.stopPropagation();
    if (menu.src === src && !$("cardmenu").hidden) closeMenu();
    else showMenu(src, ev.currentTarget);
  };
  src.el = card;
  return card;
}

/// Bring a card's head up to date
function updateCard(src) {
  const c = src.el;
  if (!c) return;
  const st = cardState(src);
  const dot = c.querySelector(".dot");
  dot.className = `dot ${st.kind}`;
  c.querySelector(".name").textContent = src.url ? src.name : "New server";
  // under the name: the host when the name is the organization's and all
  // is well, otherwise the state
  const sub = c.querySelector(".sub");
  const named = src.organization && src.organization !== src.host;
  sub.textContent = st.quiet && named ? src.host : st.text;
  sub.title = [src.url, st.title || st.text].filter(Boolean).join("\n");
  dot.title = st.title || st.text;
  const num = c.querySelector(".num");
  num.hidden = state.sources.length < 2;
  num.textContent = sourceNumber(src);
  num.title = `Server ${sourceNumber(src)}: its traces carry this number`;
  const ver = c.querySelector(".ver");
  ver.hidden = !src.version;
  ver.textContent = src.version ? `v${src.version}` : "";
  ver.title = src.version ? `SeedLink v${src.version}` : "";
  const count = c.querySelector(".count");
  const n = src.selected.size;
  count.hidden = !n;
  count.textContent = n.toLocaleString();
  count.title = `${n} selected${src.loaded ? ` of ${src.streams.length.toLocaleString()} streams` : ""}`;
  count.classList.toggle("many", n > MANY_STREAMS);
}

/// The cards, in order, with "Add server" after them
function renderCards() {
  const add = $("addsource") || makeAddButton();
  $("cards").replaceChildren(...state.sources.map((s) => s.el || makeCard(s)), add);
  for (const s of state.sources) updateCard(s);
  placeBody();
  viewer.updateTitles(); // the numbers may have moved
}

function makeAddButton() {
  const add = document.createElement("button");
  add.id = "addsource";
  add.className = "addsource";
  add.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>Add server';
  add.title = "Add another SeedLink server: its streams can be viewed beside the others'";
  add.onclick = addSource;
  return add;
}

/// Open a card (0: none), closing the others: only the open one shows its
/// address and streams
function openCard(id) {
  const prev = openSource();
  if (prev) {
    prev.codes = builderCodes();
    prev.scrollTop = $("streamlist").scrollTop;
  }
  state.open = id;
  placeBody();
  saveOpenCard();
}

/// Keep the open card in this tab, for a reload
function saveOpenCard() {
  try {
    sessionStorage.setItem(OPEN_KEY, String(state.sources.findIndex((s) => s.id === state.open) + 1));
  } catch (_) {}
}

/// The card open at the last load in this tab: its id, the first card's
/// when that one is gone, or 0 when they were all closed
function savedOpenCard() {
  let n = null;
  try {
    n = sessionStorage.getItem(OPEN_KEY);
  } catch (_) {}
  if (n === "0") return 0;
  return (state.sources[Number(n) - 1] || state.sources[0]).id;
}

/// Move the body (address, credentials, filter and list) into the open card
function placeBody() {
  const body = $("cardbody");
  const src = openSource();
  for (const s of state.sources) {
    s.el.classList.toggle("open", s === src);
    s.el.querySelector(".cardtoggle").setAttribute("aria-expanded", String(s === src));
  }
  if (!src) {
    $("bodyhome").append(body);
    return;
  }
  src.el.append(body);
  $("hidestale").checked = src.hideIdle;
  showBuilder(src);
  renderAddress(src);
  renderList();
  $("streamlist").scrollTop = src.scrollTop;
  paintList(true);
}

/// The open card's address (shown, or a form when it is being entered) and
/// credentials
function renderAddress(src, focus = false) {
  const editing = src.editing || !src.url;
  $("addrform").hidden = !editing;
  $("addrshow").hidden = editing;
  $("addrtext").textContent = src.url;
  $("addrtext").title = src.url;
  if (editing && focus) {
    $("addr").value = src.url;
    $("addr").focus();
    $("addr").select();
  } else if (editing && document.activeElement !== $("addr")) $("addr").value = src.url;
  $("addrcancel").hidden = !src.url && state.sources.length < 2;
  $("authbox").hidden = !src.authOpen;
  $("user").value = src.user;
  $("pass").value = src.pass;
  $("stationbox").hidden = !src.url;
  $("patternbox").hidden = !src.url;
  $("choices").hidden = !src.url;
  $("stationbox").open = src.stationOpen;
  if (document.activeElement !== $("stationws")) $("stationws").value = src.stationWs;
  $("stationsum").textContent = src.stationWs ? hostOf(src.stationWs) : "None";
  $("stationsum").title = src.stationWs;
  renderStationNote(src);
  $("cardbody").classList.toggle("loaded", src.loaded);
}

/// What a server's station service last said, under it in its card
function stationNote(src, text, isError = false) {
  src.stationNote = { text, isError };
  if (src === openSource()) renderStationNote(src);
}

function renderStationNote(src) {
  note("stationnote", src.stationNote.text, src.stationNote.isError);
  $("stationsum").classList.toggle("err", src.stationNote.isError); // seen while folded
}

/// A server's station service entered or chosen ("" for none)
function setStationWs(src, value) {
  const url = stationQueryUrl(value);
  if (src === openSource()) $("stationws").value = url;
  if (url === src.stationWs) return;
  src.stationWs = url;
  saveView();
  if (src === openSource()) renderAddress(src);
  viewer.loadChannels(src);
}

/// A new card, its address to be entered
function addSource() {
  const src = new Source(state.nextSource++);
  state.sources.push(src);
  renderCards();
  openCard(src.id);
  renderAddress(src, true);
  src.el.scrollIntoView({ block: "nearest" });
}

/// Take a server away, and its traces; the others carry on
function removeSource(src) {
  viewer.dropSource(src.id);
  forgetKeys(src.id);
  src.loads++; // a load under way is ignored
  state.sources = state.sources.filter((s) => s !== src);
  $("bodyhome").append($("cardbody")); // the body may be in its card: keep it
  src.el?.remove();
  if (!state.sources.length) state.sources.push(new Source(state.nextSource++));
  // the open card gone: none open, rather than another opened for it; but
  // when all that is left is a new card asking for an address, it opens
  const [only, ...others] = state.sources;
  if (!others.length && !only.url) state.open = only.id;
  else if (state.open === src.id) state.open = 0;
  renderCards();
  saveView();
  saveOpenCard(); // its place may have moved up
  updateSelCount();
}

/// Drop the spectrogram choices of a server's streams (it is gone, or
/// another server is at its address now)
function forgetKeys(id) {
  if (state.spectro !== "all") state.spectro = new Set([...state.spectro].filter((k) => splitKey(k).source !== id));
}

/// A card's address entered: a new one stops what came from the old one
function setAddress(src, url) {
  if (!url) {
    $("addr").focus();
    return;
  }
  if (url !== src.url) {
    viewer.dropSource(src.id);
    forgetKeys(src.id);
    src.reset();
    if (originOf(url) !== originOf(src.url)) src.user = src.pass = ""; // another server's: never sent to this one
    src.url = url;
    // a well-known server comes with its station service
    const known = knownServers().find((k) => k.url === url);
    if (known?.stationWs) src.stationWs = known.stationWs;
  }
  src.editing = false;
  saveView();
  renderAddress(src);
  loadStreams(src);
}

/// The servers offered for a card's address: the page's own first
function knownServers() {
  const own = defaultServer();
  return [{ name: "This server", url: own, stationWs: defaultStationWs() }, ...WELL_KNOWN.filter((k) => k.url !== own)];
}

// ---------------------------------------------------------------- card menu

const menu = { src: null };

function showMenu(src, button) {
  const m = $("cardmenu");
  menu.src = src;
  $("forcev3").checked = src.forceV3;
  m.querySelector('[data-act="refresh"]').disabled = !src.url;
  m.querySelector('[data-act="auth"]').textContent = src.authOpen ? "Hide credentials" : "Credentials…";
  m.hidden = false;
  const r = button.getBoundingClientRect();
  const w = m.offsetWidth;
  const h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  m.style.top = `${r.bottom + 4 + h > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`;
  button.setAttribute("aria-expanded", "true");
  m.querySelector("button").focus();
}

function closeMenu() {
  $("cardmenu").hidden = true;
  menu.src?.el?.querySelector(".more").setAttribute("aria-expanded", "false");
}

function menuAction(act) {
  const src = menu.src;
  closeMenu();
  if (!src) return;
  if (act === "edit") {
    if (state.open !== src.id) openCard(src.id);
    src.editing = true;
    renderAddress(src, true);
  } else if (act === "auth") {
    if (state.open !== src.id) openCard(src.id);
    src.authOpen = !src.authOpen;
    renderAddress(src);
    if (src.authOpen) $("user").focus();
  } else if (act === "refresh") loadStreams(src);
  else if (act === "remove") removeSource(src);
}

// ---------------------------------------------------------------- viewing

/// The query this module was loaded with, given to the worker so that its
/// files are as fresh as this one (index.html)
const VERSION = new URL(import.meta.url).search;

/// The connections for stream IDs: one per label, [{label, ids}] in label
/// order; v3 cannot select labels, so labeled copies are left out
function linksOf(ids, version) {
  const byLabel = new Map();
  for (const id of ids) {
    const label = labelOf(id);
    if (label && version === 3) continue;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(id);
  }
  return [...byLabel].sort().map(([label, ids]) => ({ label, ids }));
}

/// The FDSN source ID, with " :LABEL" for a labeled copy
function traceTitle(key) {
  const id = idOf(key);
  const label = labelOf(id);
  return `FDSN:${baseId(id)}${label ? ` :${label}` : ""}`;
}

/// "YYYY-MM-DD HH:MM:SS – HH:MM:SS ZONE", local; the end with its date
/// when on another day
function rangeText(t0, t1) {
  const a = formatLocalTime(t0).slice(0, 19);
  const b = formatLocalTime(t1).slice(0, 19);
  const zone = zoneName(t0);
  return `${a} – ${b.slice(0, 10) === a.slice(0, 10) ? b.slice(11) : b}${zone ? ` ${zone}` : ""}`;
}

/// A time under the pointer, local with its zone and UTC: to the second, or as
/// `length` characters
function timeText(ms, length = 19) {
  return `${formatLocalTime(ms).slice(0, length)} ${zoneName(ms) || "Local"} · ${formatTime(ms).slice(0, length)} UTC`;
}

/// A readout's text, breaking only after a "·" where it needs two lines
function readoutText(text) {
  return text.replaceAll(" ", "\u00a0").replaceAll("·\u00a0", "· ");
}

/// The range being selected and its length, or one time when both ends read
/// the same
function rangeLabel(t0, t1) {
  if (formatTime(t0).slice(0, 19) === formatTime(t1).slice(0, 19)) return timeText(t0);
  return `${rangeText(t0, t1)} · ${spanText(t1 - t0)}`;
}

/// A duration as "2.5 s", "45 s", "2 min" or "3 min 20 s"
function spanText(ms) {
  if (ms < 9950) return `${+(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

/// The data of one server: a worker with its connections (one per label)
class Feed {
  constructor(viewer, src) {
    this.viewer = viewer;
    this.src = src;
    // as the server was when it started: a change starts it again
    this.url = src.url;
    this.version = src.version;
    this.pipeline = src.pipeline;
    this.auth = src.authCommand();
    this.worker = null;
    this.ready = false; // the worker has loaded and takes requests
    this.linkList = []; // [{label, ids}]: the connections
    this.links = new Map(); // label -> connected
    this.details = new Map(); // label -> why it is not connected
    this.failed = new Set(); // labels whose credentials were refused: they don't connect again
    this.refused = new Map(); // label -> what the server refused on its connection
    this.keys = []; // the streams asked for, sorted
    this.startMs = 0; // the start of the history asked for
  }

  /// Whether a new selection of its server can be taken without starting
  /// again: the same address, protocol and credentials, not refused since
  matches(src) {
    return !this.failed.size && this.url === src.url && this.version === src.version && this.auth === src.authCommand();
  }

  /// The first reason a connection is down, if any
  get detail() {
    for (const d of this.details.values()) if (d) return d;
    return "";
  }

  setLinks(links) {
    this.linkList = links;
    this.keys = links.flatMap((l) => l.ids.map((id) => keyOf(this.src.id, id))).sort();
    const labels = new Set(links.map((l) => l.label));
    for (const label of [...this.links.keys()]) {
      if (!labels.has(label)) {
        this.links.delete(label);
        this.details.delete(label);
        this.failed.delete(label);
        this.refused.delete(label);
      }
    }
    for (const label of labels) if (!this.links.has(label)) this.links.set(label, false);
  }

  /// What every request carries
  common() {
    return {
      url: this.url,
      version: this.version,
      pipeline: this.pipeline,
      auth: this.auth,
      agent: `${AGENT}/${AGENT_VERSION}`,
    };
  }

  /// Start the worker; once it is ready it connects for the server's
  /// selection, each stream from startMs
  start(startMs) {
    this.startMs = startMs;
    this.setLinks(linksOf(this.src.selected, this.version));
    const v = this.viewer;
    const worker = new Worker(new URL(`./lib/worker.js${VERSION}`, import.meta.url), { type: "module" });
    this.worker = worker;
    const prefix = (records) => {
      for (const r of records) r.key = keyOf(this.src.id, r.key);
    };
    worker.onmessage = ({ data: m }) => {
      if (worker !== this.worker) return;
      if (m.type === "ready") {
        this.ready = true;
        this.setDebug();
        this.connect(this.startMs);
        v.feedReady(this);
      } else if (m.type === "data") {
        prefix(m.records);
        v.received(m);
      } else if (m.type === "started") v.readingAgain(this);
      else if (m.type === "history") {
        prefix(m.records);
        if (m.id === v.zoom?.history?.id) v.receivedZoom(m);
        else v.receivedHistory(m);
      } else if (m.type === "history-end") {
        if (m.id === v.zoom?.history?.id) v.endZoomHistory();
        else v.endHeliHistory(v.historyIds.get(m.id));
      }
      else if (m.type === "status") {
        this.links.set(m.label, m.connected);
        this.details.set(m.label, m.connected ? "" : m.detail || "");
        if (!m.connected) this.refused.delete(m.label); // a new connection asks again
        const failed = this.failed.has(m.label);
        if (m.failed) this.failed.add(m.label);
        else this.failed.delete(m.label);
        v.showState();
        if (failed !== m.failed) updateSelCount(); // View starts it again
      } else if (m.type === "log") debugLog(this.url, m.name, m.text, m.timeMs);
      else if (m.type === "fill-end") v.endFill(m.id, m.ids.map((id) => keyOf(this.src.id, id)));
      else if (m.type === "error") {
        if (m.refused) this.refused.set(m.label, [...(this.refused.get(m.label) || []), m.text]);
        v.onError(v.feeds.size > 1 ? `${this.src.host}: ${m.text}` : m.text);
      }
    };
    worker.onerror = (e) => {
      console.error(e);
      setState("err", "Error");
      message(`The data worker for ${this.src.host} failed: ${e.message || "see the browser console"}`, true);
    };
  }

  /// Have the worker open the connections, each stream from startMs; a
  /// second call closes the ones open and starts again (a longer Time range)
  connect(startMs) {
    this.startMs = startMs;
    if (!this.ready) return; // sent once the worker is ready
    for (const label of this.links.keys()) this.links.set(label, false);
    this.worker.postMessage({ type: "start", ...this.common(), links: this.linkList, startMs });
  }

  /// A new selection: each connection reads its new streams, resuming the
  /// stations it read and starting new ones at startMs; `fill` asks for the
  /// history of new streams in a time window
  reselect(links, startMs, fill) {
    this.setLinks(links);
    // not ready: the start sent once it is reads linkList
    if (this.ready) this.worker.postMessage({ type: "select", ...this.common(), links, startMs, fill });
  }

  /// A time window for one stream, beside the live connections
  history(id, label, ids, startMs, endMs) {
    this.worker.postMessage({ type: "history", ...this.common(), id, label, ids, startMs, endMs });
  }

  post(m) {
    this.worker?.postMessage(m);
  }

  /// Tell the worker whether to post what its connections do; one still
  /// loading is told once it is ready
  setDebug() {
    if (this.ready) this.post({ type: "debug", on: state.debug });
  }

  stop() {
    if (this.worker) {
      this.worker.postMessage({ type: "stop" });
      this.worker.terminate();
      this.worker = null;
      // the worker is gone before it can say so itself
      debugLog(this.url, "all data connections", "Closed by the viewer");
    }
    this.ready = false;
    this.links.clear();
    this.details.clear();
    this.failed.clear();
    this.refused.clear();
  }
}

class Viewer {
  constructor() {
    this.filterRate = 100; // the highest sample rate viewed; until known, a common one
    this.feeds = new Map(); // source id -> Feed, while its streams are viewed
    this.plot = null;
    this.backfill = null; // a Backfill while history is loading
    this.refetching = false; // history asked for again under live data
    this.filler = new TapeFiller(
      (key) => !!this.plot?.traces.get(key)?.visible,
      (key, tape) => {
        if (this.traces.get(key)?.tape === tape) this.plot?.setSpectrogram(key, tape);
      },
    );
    this.traces = new Map(); // stream key -> {button, heliButton, tape, againTo}
    this.keys = []; // the streams asked for, every server's, sorted
    this.keySet = new Set(); // the same, to look up
    this.helis = new Map(); // stream key -> {data, gain, history, partial}, once opened
    this.historyIds = new Map(); // history request id -> stream key
    this.nextHistory = 1;
    this.nextFill = 1;
    this.heli = null; // the Helicorder drawing the shown tab
    this.zoomDialog = null; // the popup for a closer look
    this.zoomTimer = null; // to load what its view moved to
    this.snippet = null; // the Snippet in it
    this.zoomSpectro = false; // its spectrogram, kept from one popup to the next
    this.zoom = null; // the time selected on a trace or the helicorder: {key, t0, t1, view, data, missing, history, error}
    this.head = $("viewhead"); // the traces' bar and history progress
    this.running = false;
    this.userPaused = false;
    this.packets = 0;
    this.bytes = 0;
    this.lastPacket = null; // ms
    this.ahead = new Set(); // streams said to have records dated ahead of the clock
    this.channels = new Map(); // source id -> stream base ID -> channel details (fdsn.js)
    this.events = []; // recent earthquakes, while Phase arrivals is on
    this.eventsAt = null; // when they were last fetched, ms
    this.channelFetches = new Map(); // source id -> AbortController of its fetch under way
    this.eventFetch = null;
    this.eventTimer = 0;
    this.bannerTimer = 0; // keeps the earthquake banner in step with the view
    this.bannerText = "";
    this.statsTimer = setInterval(() => {
      this.showStats();
      this.showEventAge();
    }, 1000);
  }

  get windowMs() {
    return durationMs(state.depth) || 300000;
  }

  get requested() {
    return this.keys.length;
  }

  /// The feed a stream's data comes from
  feedOf(key) {
    return this.feeds.get(splitKey(key).source);
  }

  /// Every connection's state, of every feed
  allLinks() {
    return [...this.feeds.values()].flatMap((f) => [...f.links.values()]);
  }

  /// View what each server has selected.  A server still viewed keeps the
  /// data of its streams still selected (reselectFeed); one with a new
  /// address, protocol or credentials starts again; one with nothing
  /// selected stops.  A server whose stream list could not be loaded is
  /// left as it is.
  view() {
    const wanted = state.sources.filter((s) => s.loaded && linksOf(s.selected, s.version).length);
    for (const feed of [...this.feeds.values()]) {
      const src = sourceById(feed.src.id);
      if (!src || (src.loaded && !wanted.includes(src))) this.dropFeed(feed);
    }
    if (!wanted.length && !this.feeds.size) {
      this.stop();
      showPlaceholder();
      updateSelCount();
      return;
    }
    const first = !this.running;
    if (first) this.build();
    const startMs = Date.now() - this.windowMs;
    const fresh = [];
    const located = []; // [source, keep]: its channels to ask for
    for (const src of wanted) {
      const feed = this.feeds.get(src.id);
      if (feed && feed.matches(src)) {
        if (this.reselectFeed(feed)) located.push([src, true]);
        continue;
      }
      if (feed) this.dropFeed(feed);
      const f = new Feed(this, src);
      this.feeds.set(src.id, f);
      f.start(startMs);
      fresh.push(...f.keys);
      located.push([src, false]);
      this.syncKeys();
    }
    // a new feed reads the window's history on its own connections
    this.trackBackfill(fresh, startMs);
    this.syncKeys();
    if (first) {
      // helicorders from the URL, for streams asked for
      state.helis = state.helis.filter((k) => this.keySet.has(k));
      for (const key of state.helis) this.openHeli(key);
      this.buildTabs();
      this.showTab(state.helis.includes(state.tab) ? state.tab : "");
    }
    this.updateTitles();
    updateSpectroBox();
    this.showState();
    this.layout();
    for (const [src, keep] of located) this.loadChannels(src, keep);
    if (first) this.syncEvents();
    updateSelCount();
  }

  /// The display: the traces and the helicorder pane
  build() {
    this.running = true;
    this.packets = 0;
    this.bytes = 0;
    this.lastPacket = null;
    this.liveChanged(true);
    const container = document.createElement("div");
    container.id = "traces";
    container.setAttribute("role", "tabpanel");
    container.className = `h-${state.height}`;
    $("display").replaceChildren(container, this.heliPane(), this.zoomPane());
    this.plot = new Plot(container, {
      windowMs: this.windowMs,
      ...this.plotOptions(),
      filter: parseFilter(state.waveFilter),
      onLiveChange: (live) => this.liveChanged(live),
      onSelect: (key, t0, t1) => this.openZoom(key, t0, t1),
      rangeLabel,
    });
    this.traces.clear();
    this.syncAnimation();
  }

  /// The streams asked for: every feed's
  syncKeys() {
    this.keys = [...this.feeds.values()].flatMap((f) => f.keys).sort();
    this.keySet = new Set(this.keys);
    this.showSources();
  }

  /// "Data from" the server's address, or the servers' hosts each led by
  /// its number, in card order
  showSources() {
    const feeds = [...this.feeds.values()].sort((a, b) => sourceNumber(a.src) - sourceNumber(b.src));
    const el = $("source");
    if (feeds.length < 2) {
      el.textContent = feeds.length ? `Data from ${feeds[0].url}` : "";
      return;
    }
    el.replaceChildren("Data from ");
    feeds.forEach((f, i) => el.append(i ? ", " : "", sourceBadge(f.src), f.src.host));
  }

  /// A server's feed ready: the helicorders of its streams ask for their
  /// history
  feedReady(feed) {
    for (const [key, e] of this.helis) if (this.feedOf(key) === feed) this.fetchHeliHistory(key, e);
  }

  /// View a server's new selection, keeping the data of the streams still
  /// selected: its connections resume where they left off, the streams no
  /// longer selected are taken away, and new ones load the Time range's
  /// history, with its progress.  The live connections take the new
  /// streams from now; their history comes in a time window on connections
  /// of its own (a connection resuming stations reads the server's buffer
  /// from there on, so it cannot also go back for them).  True when
  /// streams were added.
  reselectFeed(feed) {
    const links = linksOf(feed.src.selected, feed.version);
    const keys = links.flatMap((l) => l.ids.map((id) => keyOf(feed.src.id, id)));
    const keySet = new Set(keys);
    const had = new Set(feed.keys);
    const added = keys.filter((k) => !had.has(k));
    const removed = feed.keys.filter((k) => !keySet.has(k));
    if (!added.length && !removed.length) return false;
    this.removeKeys(removed);
    const now = Date.now();
    const startMs = now - this.windowMs;
    // a feed not ready yet reads the history on its own connections
    const id = feed.ready ? this.nextFill++ : null;
    const filling = this.trackBackfill(added, startMs, id);
    feed.reselect(links, now, { id, links: linksOf(filling.map(idOf), feed.version), startMs, endMs: now });
    this.syncKeys();
    return added.length > 0;
  }

  /// History progress for streams asked for from startMs; `fill`: the id of
  /// the time window it comes in, under live data (spectrogram tapes are made
  /// again once it is in), or null.  Returns the streams with data to load.
  trackBackfill(keys, startMs, fill = null) {
    if (!keys.length) return [];
    let filling;
    if (this.backfill) filling = this.backfill.addKeys(keys, startMs, fill);
    else {
      const backfill = new Backfill(keys, startMs, fill);
      if (backfill.empty) return [];
      this.backfill = backfill;
      this.head.append(backfill.element());
      filling = [...backfill.targets.keys()];
    }
    // history arriving under live data would break the tapes' runs: they
    // are made again from the samples once it is in
    if (fill !== null && filling.length) this.refetching = true;
    if (this.backfill.complete) this.endBackfill();
    else this.backfill.render();
    return filling;
  }

  /// Take streams away: their traces, spectrograms and helicorders
  removeKeys(keys) {
    for (const key of keys) {
      if (this.zoom?.key === key) this.closeZoom();
      if (this.helis.has(key)) this.closeHeli(key);
      this.filler.drop(key);
      this.plot?.removeTrace(key);
      this.traces.delete(key);
      this.backfill?.drop(key);
    }
    if (keys.length && this.backfill?.complete) this.endBackfill();
  }

  /// Stop a server's feed and take its streams away
  dropFeed(feed) {
    const id = feed.src.id;
    this.removeKeys(feed.keys);
    feed.stop();
    this.feeds.delete(id);
    this.channelFetches.get(id)?.abort();
    this.channelFetches.delete(id);
    this.channels.delete(id);
    stationNote(feed.src, "");
    this.syncKeys();
  }

  /// A server removed or given a new address: the others carry on
  dropSource(id) {
    const feed = this.feeds.get(id);
    if (!feed) return;
    this.dropFeed(feed);
    if (!this.feeds.size) {
      this.stop();
      showPlaceholder();
      return;
    }
    this.updateTitles();
    updateSpectroBox();
    this.showState();
    this.layout();
  }

  /// The trace names, and the helicorder's: led by the server's number
  /// once there is more than one
  updateTitles() {
    for (const key of this.traces.keys()) this.setTitle(key);
    if (state.tab) this.setHeliTitle(state.tab);
    if (this.feeds.size > 1) this.showSources();
  }

  setTitle(key) {
    const name = this.plot?.traces.get(key)?.name;
    if (!name) return;
    name.replaceChildren(traceTitle(key));
    if (this.feeds.size > 1) name.prepend(sourceBadge(key));
  }

  setHeliTitle(key) {
    const title = $("heli")?.querySelector(".helibar .title");
    if (!title) return;
    title.replaceChildren(traceTitle(key));
    if (this.feeds.size > 1) title.prepend(sourceBadge(key));
  }

  /// The Time range changed from oldMs: a shorter one keeps the data held
  /// that is still within it; a longer one shows the data held at once and
  /// asks for the streams again from the new start, the history filling in
  /// under what is shown (TraceData skips the samples it already holds: readingAgain)
  setWindow(oldMs) {
    if (!this.running || !this.plot) return;
    const windowMs = this.windowMs;
    this.plot.setWindow(windowMs);
    if (windowMs <= oldMs) {
      this.rebuildTapes();
      return;
    }
    const startMs = Date.now() - windowMs;
    this.backfill?.el?.remove();
    const backfill = new Backfill(this.keys, startMs);
    this.backfill = backfill.empty ? null : backfill;
    this.refetching = true; // the tapes are made again once it is in
    if (this.backfill) this.head.append(this.backfill.element());
    else this.endBackfill(); // nothing to wait for
    for (const feed of this.feeds.values()) feed.connect(startMs);
    this.showState();
    this.layout();
    this.syncEvents();
  }

  /// Spectrograms anew from the samples held, at the window now shown; the
  /// ones drawn stay until theirs are ready
  rebuildTapes() {
    for (const [key, t] of this.traces) {
      if (!t.tape) continue;
      this.fillTape(key, t);
    }
  }

  /// A new tape for a trace, filled from the samples held: visible ones
  /// first, in slices between frames
  fillTape(key, trace) {
    trace.tape = new SpectrogramTape(this.windowMs);
    this.filler.add(key, trace.tape, this.plot.traces.get(key).data);
  }

  stop() {
    this.running = false;
    this.filler.clear();
    for (const feed of this.feeds.values()) feed.stop();
    this.feeds.clear();
    this.backfill?.el?.remove();
    this.backfill = null;
    this.refetching = false;
    for (const ctl of this.channelFetches.values()) ctl.abort();
    this.channelFetches.clear();
    this.channels.clear();
    for (const s of state.sources) stationNote(s, "");
    this.eventFetch?.abort();
    this.eventFetch = null;
    this.events = [];
    this.eventsAt = null;
    clearInterval(this.eventTimer);
    this.eventTimer = 0;
    this.showEventAge();
    this.syncBanner();
    this.plot?.destroy();
    this.plot = null;
    this.traces.clear();
    this.closeZoom();
    this.heli?.destroy();
    this.heli = null;
    this.snippet?.destroy();
    this.snippet = null;
    this.zoomDialog = null;
    this.helis.clear();
    this.historyIds.clear();
    this.keys = [];
    this.keySet = new Set();
    this.ahead.clear();
    $("source").textContent = "";
    // only the Waveforms tab, shown; state.tab and state.helis stay for the next view
    this.buildTabs();
    this.markTab("");
    setState("", "Idle");
    for (const s of state.sources) updateCard(s);
  }

  /// Overall state: streaming once every connection of every server is up
  showState() {
    for (const f of this.feeds.values()) updateCard(f.src);
    if (!this.running) return;
    const feeds = [...this.feeds.values()];
    const down = feeds.find((f) => f.detail);
    const states = this.allLinks();
    const up = states.filter(Boolean).length;
    if (down) setState("err", feeds.length > 1 ? `${down.src.host}: ${down.detail}` : down.detail);
    else if (up === states.length) {
      if (this.backfill) setState("warn", "Loading history");
      else setState("ok", "Streaming");
      const refused = this.refusedText();
      message(refused, !!refused);
    } else setState("warn", up ? `Connecting (${up}/${states.length})` : "Connecting");
  }

  /// What the servers refused on the connections now up, "" for nothing: said
  /// as long as they are, since the streams it names stay without data
  refusedText() {
    const all = [...this.feeds.values()].flatMap((f) =>
      [...f.refused.values()].flat().map((text) => (this.feeds.size > 1 ? `${f.src.host}: ${text}` : text)),
    );
    const more = all.length - REFUSED_SHOWN;
    return all.slice(0, REFUSED_SHOWN).join("; ") + (more > 0 ? `; and ${more.toLocaleString()} more refused` : "");
  }

  onError(text) {
    if (this.running) message(text, true);
  }

  /// The network came back: every connection connects again at once
  reconnect() {
    for (const feed of this.feeds.values()) feed.post({ type: "reconnect" });
  }

  /// A feed's connections start again (a longer Time range): the data its
  /// traces hold now comes once more, which says nothing about the streams
  readingAgain(feed) {
    for (const key of feed.keys) {
      const t = this.traces.get(key);
      if (t) t.againTo = this.plot.traces.get(key).data.latestMs;
    }
  }

  /// A batch from a feed's worker, its keys those of the page
  received(m) {
    this.packets += m.packets;
    this.bytes += m.bytes;
    if (m.packets) this.lastPacket = Date.now();
    if (!this.plot) return;
    let progressed = false;
    const now = Date.now();
    // records dated ahead of the clock (a station's clock gone wrong):
    // the traces take up to half a Time range, which their rings can hold;
    // a helicorder and its popup none, as they skip everything up to the
    // latest sample taken
    const traceAhead = Math.max(AHEAD_MS, this.plot.keepMs - this.plot.windowMs);
    for (const r of m.records) {
      if (!this.keySet.has(r.key)) continue; // no longer selected, sent before it was dropped
      const lead = r.startMs + ((r.samples.length - 1) * 1000) / r.rate - now; // of its end
      if (lead > AHEAD_MS) this.aheadOfClock(r.key, lead);
      if (lead > traceAhead) continue;
      const trace = this.traces.get(r.key) || this.addTrace(r.key);
      const again = trace.againTo !== null; // until a record reaches what was held
      const added = this.plot.append(r.key, r.startMs, r.rate, r.samples, again);
      if (again && now + lead >= trace.againTo) trace.againTo = null;
      const heli = lead <= AHEAD_MS && this.helis.get(r.key);
      if (heli) {
        heli.data.append(r.startMs, r.rate, r.samples);
        if (r.key === state.tab) this.heli.request();
      }
      if (lead <= AHEAD_MS && this.zoom?.key === r.key) {
        const v = this.zoom.data.version;
        this.zoom.data.append(r.startMs, r.rate, r.samples, again);
        if (this.zoom.data.version !== v) this.renderZoom();
      }
      // re-sent history mixed with live records would break a tape's runs:
      // the tapes are made again from the samples once history is in;
      // one still being filled takes this record from the samples.  Only
      // samples at times not held before: overlapping ones are not shown
      const fill = r.fill ?? null;
      if (!this.refetching && fill === null && !this.filler.has(r.key)) for (const p of added) trace.tape?.feed(p);
      if (lead <= AHEAD_MS && this.backfill?.update(r.key, now + lead, fill)) progressed = true;
    }
    if (this.backfill?.complete) this.endBackfill();
    else if (progressed) this.backfill?.render();
  }

  /// A record dated far ahead of the clock, left out (of the helicorders
  /// at least): said once per stream
  aheadOfClock(key, ms) {
    if (this.ahead.has(key)) return;
    this.ahead.add(key);
    const by = ms < 864e5 ? `${Math.round(ms / 1000)} s` : plural(Math.round(ms / 864e5), "day");
    const text =
      `${traceTitle(key)}: records dated ${by} ahead of this computer's clock ` +
      "(the station's clock or this computer's is wrong)";
    console.warn(text);
    this.onError(text);
  }

  /// Called each second while history loads: redraw the progress, and stop
  /// showing it once no stream still loading has advanced for a while with
  /// every connection up (streams the server does not send, such as ones
  /// refused by access rules or no longer in its buffer)
  tickBackfill() {
    const b = this.backfill;
    if (!b) return;
    // one whose credentials were refused is not coming up
    const waiting = (f) => [...f.links].some(([label, up]) => !up && !f.failed.has(label));
    if ([...this.feeds.values()].some(waiting)) b.lastProgress = Date.now();
    else if (Date.now() - b.lastProgress > BACKFILL_STALL_MS) {
      this.endBackfill();
      return;
    }
    b.render();
  }

  /// A time window for streams added has brought all it will
  endFill(id, keys) {
    const b = this.backfill;
    if (!b) return;
    for (const key of keys) b.finish(key, id);
    if (b.complete) this.endBackfill();
    else b.render();
  }

  endBackfill() {
    this.backfill?.el?.remove();
    this.backfill = null;
    // the history of streams added is in, or no more is coming
    for (const feed of this.feeds.values()) feed.post({ type: "fill-stop" });
    if (this.refetching) {
      this.refetching = false;
      this.rebuildTapes();
      // so are helicorders made meanwhile, from traces with a gap
      for (const [key, e] of this.helis) {
        if (!e.partial) continue;
        this.loadHeli(key, e);
        if (key === state.tab) this.heli.setData(e.data);
      }
      // a popup opened meanwhile took no history coming in under live data:
      // it is filled again from what the traces now hold
      const z = this.zoom;
      if (z) this.loadZoom(z.data.t0, z.data.t1);
    }
    this.showState();
    this.layout();
  }

  /// At Plot height Auto, size the traces (and their spectrogram strips,
  /// as tall as their traces) to fit the streams asked for on the screen,
  /// between --trace-min (S) and --trace-max (XL); the other heights are
  /// fixed, from the h-* class
  fitHeight() {
    const traces = $("traces");
    if (!traces) return;
    traces.style.removeProperty("--trace-h");
    const n = this.requested;
    if (state.tab) return;
    if (state.height !== "auto" || !n) return markHeight(null);
    const room = this.room() - (traces.querySelector(".axis")?.offsetHeight || 0);
    // the spectrogram strips asked for, under their traces
    const spectros = state.spectro === "all" ? n : this.keys.filter((k) => state.spectro.has(k)).length;
    const gap = 2; // each row's margin (index.html)
    const h = Math.floor((room - n * gap) / (n + spectros));
    const clamped = Math.min(cssPx(traces, "--trace-max"), Math.max(cssPx(traces, "--trace-min"), h));
    traces.style.setProperty("--trace-h", `${clamped}px`);
    const near = (k) => Math.abs(cssPx(traces, `--trace-${k}`) - clamped);
    markHeight(HEIGHTS.reduce((a, k) => (near(k) < near(a) ? k : a)));
  }

  /// A trace for a stream's first data, with its spectrogram button
  addTrace(key) {
    const row = this.plot.addTrace(key, traceTitle(key));
    const button = document.createElement("button");
    button.className = "spec";
    button.innerHTML = SPECTRO_ICON;
    button.title = "Spectrogram";
    button.onclick = () => toggleTraceSpectro(key);
    const heli = document.createElement("button");
    heli.className = "heli";
    heli.innerHTML = HELI_ICON;
    heli.title = "Helicorder: open this stream's helicorder in a tab";
    heli.onclick = () => this.addHeli(key);
    heli.classList.toggle("on", state.helis.includes(key));
    const tools = document.createElement("div");
    tools.className = "tools";
    tools.append(button, heli);
    row.append(tools);
    const trace = { button, heliButton: heli, tape: null, againTo: null }; // againTo: readingAgain
    this.traces.set(key, trace);
    this.setTitle(key);
    this.applySpectro(key, trace);
    this.applyPhases(key);
    updateSpectroBox();
    return trace;
  }

  /// Show or remove spectrograms to match state.spectro: one trace, or all
  applySpectro(key, trace) {
    if (key === undefined) {
      for (const [k, t] of this.traces) this.applySpectro(k, t);
      return;
    }
    const on = spectroOn(key);
    trace.button.classList.toggle("on", on);
    trace.button.setAttribute("aria-pressed", String(on));
    if (on && !trace.tape) {
      // computed from the history held, so it shows the window at once
      this.fillTape(key, trace);
      this.plot.setSpectrogram(key, trace.tape);
    } else if (!on && trace.tape) {
      trace.tape = null;
      this.filler.drop(key);
      this.plot.setSpectrogram(key, null);
    }
  }

  // ------------------------------------------------------------ phases

  /// Ask a server's station service for the details of its streams viewed
  /// (when its feed starts, again when the service changes, and with
  /// `keep`, for a changed selection, keeping the details held until the
  /// answer comes)
  async loadChannels(src, keep = false) {
    const id = src.id;
    this.channelFetches.get(id)?.abort();
    this.channelFetches.delete(id);
    if (!keep) {
      this.channels.delete(id);
      this.updatePhases();
    }
    const feed = this.feeds.get(id);
    if (!this.running || !feed) return;
    const url = src.stationWs;
    if (!url) {
      stationNote(src, state.phases ? "Phase arrivals need the stations' coordinates: set a station service" : "", state.phases);
      return;
    }
    const ctl = new AbortController();
    this.channelFetches.set(id, ctl);
    stationNote(src, `Asking ${hostOf(url)}…`);
    try {
      const keys = feed.keys;
      const channels = await fetchChannels(url, keys.map(idOf), ctl.signal);
      if (ctl !== this.channelFetches.get(id)) return;
      this.channels.set(id, channels);
      const found = keys.filter((k) => channels.has(baseId(idOf(k)))).length;
      stationNote(src, `${found} of ${keys.length} streams located by ${hostOf(url)}`, !found);
      this.updatePhases();
    } catch (e) {
      if (ctl !== this.channelFetches.get(id)) return;
      stationNote(src, `Could not get station details from ${url}: ${fetchError(e)}`, true);
    } finally {
      if (ctl === this.channelFetches.get(id)) this.channelFetches.delete(id);
    }
  }

  /// Ask for events while viewing with Phase arrivals on, now (unless `now` is
  /// false) and every Event refresh seconds; otherwise drop them.  `fresh`
  /// is as for loadEvents, for the request made now.
  syncEvents(now = true, fresh = false) {
    clearInterval(this.eventTimer);
    this.eventTimer = 0;
    if (!this.running || !state.phases) {
      this.eventFetch?.abort();
      this.eventFetch = null;
      this.events = [];
      this.eventsAt = null;
      note("eventnote", "");
      this.showEventAge();
      this.updatePhases();
      return;
    }
    this.eventTimer = setInterval(() => {
      if (!document.hidden) this.loadEvents();
    }, state.eventRefresh * 1000);
    if (now) this.loadEvents(fresh);
  }

  /// Ask the event service for the events whose first arrivals may fall in
  /// the data held: from 1.5 Time ranges, or a helicorder's span and a line
  /// while one is open, and EVENT_LOOKBACK_MS ago.  A
  /// failed refresh keeps the events already shown.  `fresh` passes over the
  /// browser's cached copy.
  async loadEvents(fresh = false) {
    this.eventFetch?.abort();
    this.eventFetch = null;
    const url = state.eventWs;
    if (!url) {
      this.events = [];
      this.eventsAt = null;
      this.showEventAge();
      note("eventnote", "No event service: no phases to mark");
      this.updatePhases();
      return;
    }
    const ctl = new AbortController();
    this.eventFetch = ctl;
    this.showEventAge();
    const heliMs = state.helis.length ? this.heliSpanMs + this.heliLineMs : 0;
    const since = Date.now() - Math.max(1.5 * this.windowMs, heliMs) - EVENT_LOOKBACK_MS;
    try {
      const events = await fetchEvents(url, since, ctl.signal, ruleMinMagnitude(state.eventRule), fresh);
      if (ctl !== this.eventFetch) return;
      this.events = events;
      this.eventsAt = Date.now();
      note(
        "eventnote",
        `${plural(events.length, "event")} since ${formatTime(since).slice(11, 16)} UTC ` +
          `from ${hostOf(url)}`,
      );
      this.updatePhases();
    } catch (e) {
      if (ctl !== this.eventFetch) return;
      note("eventnote", `Could not get events from ${url}: ${fetchError(e)}`, true);
    } finally {
      if (ctl === this.eventFetch) {
        this.eventFetch = null;
        this.showEventAge();
      }
    }
  }

  /// How old the events held are, beside the Refresh button in the settings:
  /// shown while events are asked for, and updated every second
  showEventAge() {
    const on = this.running && state.phases && Boolean(state.eventWs);
    $("eventage").hidden = !on;
    if (!on) return;
    const at = this.eventsAt;
    const text = this.eventFetch ? "Updating…" : at === null ? "Not yet updated" : `Updated ${ageText(Date.now() - at)}`;
    const el = $("eventage").firstElementChild;
    if (el.textContent !== text) el.textContent = text;
    el.title = at === null ? "" : `Events last received at ${formatTime(at).slice(0, 19)} UTC`;
  }

  /// The phase marks on every trace, and on the helicorder and pop-up shown
  updatePhases() {
    for (const key of this.traces.keys()) this.applyPhases(key);
    this.heli?.setMarkers(state.tab ? this.phaseMarks(state.tab) : []);
    if (this.zoom) this.snippet?.setMarkers(this.phaseMarks(this.zoom.key));
    this.syncBanner();
  }

  /// Refresh the earthquake banner every second while it may show
  /// something (viewing, Phase arrivals on, the page visible), so it
  /// follows the traces' scrolling, panning and zooming and a helicorder's
  /// new lines; otherwise hide it
  syncBanner() {
    const on = this.running && state.phases && !document.hidden;
    if (on && !this.bannerTimer) this.bannerTimer = setInterval(() => this.updateBanner(), 1000);
    else if (!on && this.bannerTimer) {
      clearInterval(this.bannerTimer);
      this.bannerTimer = 0;
    }
    this.updateBanner();
  }

  /// The earthquake banner, under the view shown: the events with a phase
  /// mark in its time range (eventsInView), hidden when there are none.
  /// Under a helicorder each opens a closer look at its arrivals.
  updateBanner() {
    let shown = [];
    if (this.running && state.phases) {
      if (state.tab) {
        const { first, count } = lineLayout(this.heliSpanMs, this.heliLineMs, Date.now());
        shown = eventsInView(this.phaseMarks(state.tab), first, first + count * this.heliLineMs);
      } else if (this.plot) {
        const end = this.plot.viewEnd();
        const marks = [...this.plot.traces.values()].flatMap((t) => t.markers);
        shown = eventsInView(marks, end - this.plot.spanMs, end);
      }
    }
    const lines = shown.map(({ ev, minDeg, maxDeg }) => {
      const near = minDeg.toFixed(1);
      const far = maxDeg.toFixed(1);
      return [
        `M${ev.mag.toFixed(1)}`,
        [
          ev.place || `${ev.lat.toFixed(2)}, ${ev.lon.toFixed(2)}`,
          `${formatTime(ev.timeMs).slice(0, 19)} UTC`,
          `${Math.round(ev.depthKm)} km deep`,
          `Δ ${near === far ? near : `${near}–${far}`}°`,
        ].join(" · "),
      ];
    });
    const ids = shown.map(({ ev }) => ev.id || String(ev.timeMs));
    const text = JSON.stringify([state.tab, ids, lines]);
    if (text === this.bannerText) return;
    this.bannerText = text;
    const banner = $("quakes");
    const wasHidden = banner.hidden;
    const focused = banner.contains(document.activeElement) ? document.activeElement.dataset.event : null;
    banner.replaceChildren(
      ...lines.map(([mag, rest], i) => {
        const row = document.createElement(state.tab ? "button" : "div");
        if (state.tab) {
          row.dataset.event = ids[i];
          row.onclick = () => this.zoomEvent(shown[i].ev);
        }
        const b = document.createElement("b");
        b.textContent = mag;
        row.append(b, ` ${rest}`);
        row.title = `${mag} ${rest}${state.tab ? "\nClick for a closer look at its P and S arrivals" : ""}`;
        return row;
      }),
    );
    if (focused) [...banner.children].find((row) => row.dataset.event === focused)?.focus();
    banner.hidden = !lines.length;
    if (banner.hidden !== wasHidden) this.layout();
  }

  /// A closer look at an event's P and S arrivals on the helicorder shown
  zoomEvent(ev) {
    const range = state.tab && eventWindow(this.phaseMarks(state.tab), ev);
    if (range) this.openZoom(state.tab, ...range);
  }

  /// The predicted first P and S of each event a stream's station should
  /// see (eventShown), with Phase arrivals on: [{ms, phase, text}]
  phaseMarks(key) {
    const marks = [];
    if (!state.phases) return marks;
    const { source, id } = splitKey(key);
    const c = this.channels.get(source)?.get(baseId(id));
    if (!c) return marks;
    for (const ev of this.events) {
      const deg = distanceDeg(ev.lat, ev.lon, c.lat, c.lon);
      if (!eventShown(ev.mag, deg, state.eventRule)) continue;
      const tt = firstArrivals(deg, ev.depthKm);
      const text =
        `M${ev.mag.toFixed(1)} ${ev.place}, ${formatTime(ev.timeMs).slice(11, 19)} UTC, ` +
        `Δ ${deg.toFixed(1)}°, ${Math.round(ev.depthKm)} km deep`;
      for (const phase of ["P", "S"]) {
        if (tt[phase] !== null) marks.push({ ms: ev.timeMs + tt[phase] * 1000, phase, text, ev, deg });
      }
    }
    return marks;
  }

  /// A trace's channel tooltip and its phase marks (phaseMarks)
  applyPhases(key) {
    if (!this.plot) return;
    const { source, id } = splitKey(key);
    const c = this.channels.get(source)?.get(baseId(id));
    this.plot.setTitleTip(key, c ? channelTip(c) : "");
    this.plot.setMarkers(key, this.phaseMarks(key));
  }

  plotOptions() {
    const { demean, detrend, smooth, delay, readout, oneColor, individual } = state;
    return { demean, detrend, smooth, delay, readout, oneColor, shared: !individual };
  }

  /// Display options apply without reconnecting
  setOptions() {
    $("traces")?.classList.remove("h-auto", "h-s", "h-m", "h-l", "h-xl");
    $("traces")?.classList.add(`h-${state.height}`);
    this.fitHeight();
    this.plot?.setOptions(this.plotOptions());
  }

  /// Redraw in the page's current colours
  setColors() {
    this.plot?.setColors();
    this.heli?.setColors();
    this.snippet?.setColors();
  }

  setPaused(paused) {
    this.plot?.setLive(!paused);
    this.liveChanged(!paused);
  }

  /// The plot went live or was paused (Pause scrolling, or a double-click)
  liveChanged(live) {
    this.userPaused = !live;
    $("pause").textContent = live ? "Pause scrolling" : "Resume scrolling";
    $("pause").setAttribute("aria-pressed", String(!live));
  }

  syncAnimation() {
    this.syncBanner();
    if (!this.plot) return;
    if (document.hidden || state.tab) this.plot.stop();
    else this.plot.start();
  }

  /// Size what is shown to the main area: the traces at Plot height Auto,
  /// a helicorder always
  layout() {
    this.fitHeight();
    const pane = $("heli");
    if (!pane || pane.hidden) return;
    pane.style.height = `${Math.floor(this.room())}px`;
  }

  /// The height inside the main area below the traces' bar and history
  /// progress (none while a helicorder or the full screen is shown), CSS px
  room() {
    const main = document.querySelector("main");
    let room = main.clientHeight - cssPx(main, "padding-top") - cssPx(main, "padding-bottom");
    if (this.head.offsetHeight) room -= this.head.offsetHeight + cssPx(this.head, "margin-bottom");
    const banner = $("quakes");
    if (!banner.hidden) room -= banner.offsetHeight;
    return room;
  }

  // ------------------------------------------------------------ tabs

  /// In the header, a Waveforms tab, then a tab for each helicorder opened
  /// (none while nothing is viewed), each with a close button
  buildTabs() {
    const tabs = $("tabs");
    const tab = (key, text, title) => {
      const b = document.createElement("button");
      b.setAttribute("role", "tab");
      b.dataset.key = key;
      b.textContent = text;
      b.title = title;
      b.onclick = () => this.showTab(key);
      return b;
    };
    const buttons = [tab("", "Waveforms", "The selected streams, scrolling")];
    const items = [buttons[0]];
    for (const key of this.running ? state.helis : []) {
      const id = idOf(key);
      const label = labelOf(id);
      const from = this.feeds.size > 1 ? ` from ${sourceOf(key)?.host}` : "";
      const b = tab(key, `${baseId(id)}${label ? ` :${label}` : ""}`, `Helicorder of ${traceTitle(key)}${from}`);
      b.classList.add("heli");
      const close = document.createElement("button");
      close.className = "close";
      close.textContent = "×";
      close.title = "Close this helicorder";
      close.setAttribute("aria-label", `Close the helicorder of ${traceTitle(key)}`);
      close.onclick = () => this.closeHeli(key);
      const item = document.createElement("span");
      item.className = "tab";
      item.dataset.key = key;
      item.append(b, close);
      buttons.push(b);
      items.push(item);
    }
    tabs.replaceChildren(...items);
    for (const [key, t] of this.traces) t.heliButton.classList.toggle("on", state.helis.includes(key));
    // arrow keys move between tabs
    tabs.onkeydown = (ev) => {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      const i = buttons.indexOf(document.activeElement);
      if (i < 0) return;
      const next = buttons[(i + (ev.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length];
      next.focus();
      next.click();
      ev.preventDefault();
    };
  }

  /// Open a stream's helicorder in a tab (or go to its tab) and show it
  addHeli(key) {
    if (!state.helis.includes(key)) {
      state.helis.push(key);
      this.openHeli(key);
      this.buildTabs();
      // the first helicorder: events from further back
      if (state.helis.length === 1 && this.running && state.phases) this.loadEvents();
    }
    this.showTab(key);
  }

  /// Close a helicorder's tab, dropping what it collected
  closeHeli(key) {
    this.endHeliHistory(key);
    state.helis = state.helis.filter((k) => k !== key);
    this.helis.delete(key);
    if (state.tab === key) {
      this.closeZoom();
      this.heli.setData(null);
    }
    this.buildTabs();
    this.showTab(state.tab === key ? "" : state.tab);
  }

  /// Show the traces (key "") or an opened helicorder, which keeps filling
  /// while other tabs are shown
  showTab(key) {
    if (key !== state.tab) this.closeZoom();
    state.tab = key;
    saveView();
    this.markTab(key);
    $("traces").hidden = !!key;
    $("heli").hidden = !key;
    if (key) {
      const e = this.openHeli(key);
      this.setHeliTitle(key);
      this.heli.setData(e.data);
      this.heli.setGain(e.gain);
      this.heli.setMarkers(this.phaseMarks(key));
      this.renderHeliBar();
    }
    this.syncAnimation();
    this.updateBanner(); // the events in this view
    this.layout();
  }

  /// Mark a tab as the one shown; the traces' bar shows with the Waveforms tab
  markTab(key) {
    for (const b of $("tabs").querySelectorAll("[role=tab]")) {
      const on = b.dataset.key === key;
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on) b.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    this.head.hidden = !!key;
  }

  // ------------------------------------------------------------ helicorders

  get heliSpanMs() {
    return durationMs(state.heliSpan);
  }

  get heliLineMs() {
    return durationMs(state.heliLine);
  }

  /// The helicorder pane, shared by the helicorder tabs
  heliPane() {
    const pane = $("heli-template").content.firstElementChild.cloneNode(true);
    const span = pane.querySelector(".span");
    const line = pane.querySelector(".line");
    const choose = (select, value) => {
      select.value = value;
      if (select.value !== value) select.add(new Option(durationLabel(value), value, true, true)); // from the URL
    };
    choose(span, state.heliSpan);
    choose(line, state.heliLine);
    span.onchange = line.onchange = () => {
      this.setHeliTimes(span.value, line.value);
      choose(line, state.heliLine);
    };
    this.heliFilter = filterControl(pane.querySelector(".filterbox"), {
      // each filter loads the helicorders again: wait for the slider to settle
      onChange: (id, slid) => {
        clearTimeout(this.heliFilterTimer);
        if (slid) this.heliFilterTimer = setTimeout(() => this.setHeliFilter(id), HELI_FILTER_WAIT);
        else this.setHeliFilter(id);
      },
    });
    this.heliFilter.set(state.heliFilter);
    const gain = (g) => {
      const e = this.helis.get(state.tab);
      if (!e) return;
      e.gain = g(e.gain);
      this.heli.setGain(e.gain);
      this.renderHeliBar();
    };
    pane.querySelector(".down").onclick = () => gain((g) => g / GAIN_STEP);
    pane.querySelector(".up").onclick = () => gain((g) => g * GAIN_STEP);
    pane.querySelector(".auto").onclick = () => gain(() => 1);
    const readout = pane.querySelector(".helifoot .readout");
    const heliTip = pane.querySelector(".helibox .marktip");
    this.heli = new Helicorder(pane.querySelector(".helibox"), {
      spanMs: this.heliSpanMs,
      lineMs: this.heliLineMs,
      onHover: (ms, range, at) => {
        readout.textContent = readoutText(range ? rangeLabel(...range) : ms === null ? "" : timeText(ms));
        showMarkTip(heliTip, at);
      },
      onSelect: (t0, t1) => this.openZoom(state.tab, t0, t1),
    });
    return pane;
  }

  // ------------------------------------------------------------ a closer look

  /// The popup for a closer look, shared by the traces and the helicorders
  zoomPane() {
    const dialog = $("zoom-template").content.firstElementChild.cloneNode(true);
    this.zoomDialog = dialog;
    const readout = dialog.querySelector(".readout");
    const zoomTip = dialog.querySelector(".marktip");
    this.snippet = new Snippet(dialog.querySelector(".zoombox"), {
      onHover: (h) => {
        const num = (v) => (Number.isInteger(v) ? v : v.toPrecision(6));
        const text = !h
          ? ""
          : h.range ? rangeLabel(...h.range)
          : timeText(h.t, 23) +
            (h.value === null ? "" : ` · ${num(h.value)}`) +
            (h.overlaps.length ? ` · overlapping ${h.overlaps.map(num).join(", ")}` : "");
        readout.textContent = readoutText(text);
        showMarkTip(zoomTip, h);
      },
      limits: () => this.zoomLimits(),
      onView: (t0, t1) => this.zoomMoved(t0, t1),
    });
    const step = (dir) => {
      const z = this.zoom;
      // zoomed or panned, the view moves; the time selected stays, to go back to
      if (z && this.snippet.zoomed) this.snippet.panBy(dir * (z.view[1] - z.view[0]));
      else if (z) this.openZoom(z.key, z.t0 + dir * (z.t1 - z.t0), z.t1 + dir * (z.t1 - z.t0), false);
    };
    dialog.querySelector(".prev").onclick = () => step(-1);
    dialog.querySelector(".next").onclick = () => step(1);
    dialog.querySelector(".close").onclick = () => this.closeZoom();
    this.zoomFilter = filterControl(dialog.querySelector(".filterbox"), {
      onInput: (id) => this.snippet?.setFilter(parseFilter(id)),
    });
    const spec = dialog.querySelector(".spec");
    spec.insertAdjacentHTML("afterbegin", SPECTRO_ICON);
    const showSpectro = () => {
      spec.setAttribute("aria-pressed", String(this.zoomSpectro));
      dialog.querySelector(".zoombox").classList.toggle("spectro", this.zoomSpectro);
      this.snippet.setSpectrogram(this.zoomSpectro);
    };
    showSpectro();
    spec.onclick = () => {
      this.zoomSpectro = !this.zoomSpectro;
      showSpectro();
      if (this.zoom) this.placeZoom(); // its height changed
    };
    return dialog;
  }

  /// Show a stream's samples over [t0, t1], selected on its trace or helicorder, in
  /// a popup: what the traces hold of it, and from the server the time
  /// before that (a time window as for the helicorder's history, its
  /// records routed here), then live records as they come.  `place`: put
  /// the popup where it leaves the selection in view
  openZoom(key, t0, t1, place = true) {
    this.stopZoomHistory();
    clearTimeout(this.zoomTimer);
    this.zoom = { key, t0, t1, view: [t0, t1], data: null, missing: [], history: null, error: "" };
    this.loadZoom(t0, t1);
    this.snippet?.setData(this.zoom.data, t0, t1);
    this.snippet?.setMarkers(this.phaseMarks(key));
    this.selectZoom();
    const dialog = this.zoomDialog;
    if (dialog && !dialog.open) {
      // the filter of the view shown, each time it opens; changed here, it holds
      // while the popup stays open
      const filter = state.tab ? state.heliFilter : state.waveFilter;
      this.zoomFilter.set(filter);
      this.snippet?.setFilter(parseFilter(filter));
      dialog.show();
    }
    this.renderZoom();
    if (dialog && place) this.placeZoom();
  }

  /// Fill the popup's samples for [t0, t1], whatever it views of them: those of
  /// `old` (a SnippetData fully loaded, or null), the traces', and the rest from
  /// the server
  loadZoom(t0, t1, old = null) {
    this.stopZoomHistory();
    const z = this.zoom;
    const feed = this.feedOf(z.key);
    const segs = this.plot?.traces.get(z.key)?.data.segments() || [];
    // samples from here on come with the traces' and the live records
    const held = segs.length ? segs[0].startMs : feed?.ready ? feed.startMs : Infinity;
    const split = Math.min(t1, Math.max(t0, held));
    z.data = new SnippetData(t0, t1, split);
    z.error = "";
    z.missing = old ? z.data.absorb(old) : split > t0 ? [[t0, split]] : [];
    for (const c of segs) z.data.append(c.startMs, c.rate, c.samples);
    for (const o of this.plot?.traces.get(z.key)?.data.overlaps() || []) {
      for (const c of o.segments()) z.data.appendOverlap(c.startMs, c.rate, c.samples);
    }
    this.snippet?.replaceData(z.data);
    this.fetchZoom();
    this.renderZoom();
  }

  /// Ask the server for the next stretch the popup's samples lack
  fetchZoom() {
    const z = this.zoom;
    if (z.history || !z.missing.length) return;
    const feed = this.feedOf(z.key);
    const id = idOf(z.key);
    const label = labelOf(id);
    if (!this.running || !feed?.ready) z.error = "Not connected to the server";
    else if (label && feed.version === 3) z.error = "A labeled stream can't be asked for over SeedLink v3";
    if (z.error) {
      z.missing = [];
      return;
    }
    const [from, to] = z.missing.shift();
    z.data.beginHistory(from, to);
    const n = this.nextHistory++;
    z.history = { id: n, lastProgress: Date.now() };
    feed.history(n, label, [baseId(id)], from, to);
  }

  /// The times the popup's view is kept within: what the helicorder shows, or
  /// what the trace holds, and the time selected
  zoomLimits() {
    const z = this.zoom;
    const now = Date.now();
    const first = state.tab
      ? lineLayout(this.heliSpanMs, this.heliLineMs, now).first
      : Math.min(z.data.t0, this.plot?.traces.get(z.key)?.data.segments()[0]?.startMs ?? Infinity);
    return [Math.min(z.t0, first), Math.max(z.t1, now)];
  }

  /// The popup was zoomed or panned: samples it lacks are loaded once it rests
  zoomMoved(t0, t1) {
    this.zoom.view = [t0, t1];
    this.selectZoom();
    this.renderZoom();
    clearTimeout(this.zoomTimer);
    this.zoomTimer = setTimeout(() => this.fillZoom(), ZOOM_REST_MS);
  }

  /// Load what the popup views beyond its samples, and half as much again to
  /// either side.  Samples far from the view are dropped, so that panning over
  /// a day does not collect it all.
  fillZoom() {
    const z = this.zoom;
    if (!z) return;
    const [a, b] = z.view;
    const d = z.data;
    if (a >= d.t0 && b <= d.t1) return;
    const apart = a >= d.t1 || b <= d.t0;
    if (z.history && !apart) return; // looked at again when that is in
    const pad = (b - a) / 2;
    let from = Math.min(a, Math.max(this.zoomLimits()[0], a - pad));
    let to = b + pad;
    if (!apart) {
      from = Math.min(from, Math.max(d.t0, a - ZOOM_KEEP_MS));
      to = Math.max(to, Math.min(d.t1, b + ZOOM_KEEP_MS));
    }
    this.loadZoom(from, to, apart ? null : d);
  }

  /// Shade the time the popup views on the trace or helicorder
  selectZoom() {
    const { key, view } = this.zoom;
    if (state.tab) this.heli?.setSelection(view);
    else this.plot?.setSelection(key, view);
  }

  /// Over the view's top half when the selection is in its bottom half, and
  /// the other way round
  placeZoom() {
    const dialog = this.zoomDialog;
    const { key, view: [t0, t1] } = this.zoom;
    let box;
    let ys;
    if (state.tab) {
      box = $("heli").querySelector(".helibox").getBoundingClientRect();
      ys = [this.heli.clientYOf(t0), this.heli.clientYOf(t1)].filter((y) => y !== null);
    } else {
      // the traces on screen: they may scroll
      const main = document.querySelector("main").getBoundingClientRect();
      const all = $("traces").getBoundingClientRect();
      const top = Math.max(main.top, all.top);
      box = { top, bottom: main.bottom, height: main.bottom - top, left: all.left, width: all.width };
      const row = this.plot?.traces.get(key)?.row.getBoundingClientRect();
      ys = row ? [row.top, row.bottom] : [];
    }
    const mid = ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : box.top;
    const h = dialog.offsetHeight;
    const top = mid > box.top + box.height / 2 ? box.top + 8 : box.bottom - h - 8;
    dialog.style.top = `${Math.round(Math.max(8, Math.min(window.innerHeight - h - 8, top)))}px`;
    const half = dialog.offsetWidth / 2; // left is its middle
    const left = Math.max(half + 8, Math.min(window.innerWidth - half - 8, box.left + box.width / 2));
    dialog.style.left = `${Math.round(left)}px`;
  }

  /// The selection's records from the server
  receivedZoom(m) {
    const z = this.zoom;
    for (const r of m.records) if (r.key === z.key) z.data.appendHistory(r.startMs, r.rate, r.samples);
    z.history.lastProgress = Date.now();
    this.renderZoom();
  }

  /// Stop asking the server for the popup's data
  stopZoomHistory() {
    const z = this.zoom;
    if (!z?.history) return;
    this.feedOf(z.key)?.post({ type: "history-stop", id: z.history.id });
    z.history = null;
  }

  /// A stretch asked for is in, or no more of it is coming: go on to the next
  endZoomHistory() {
    if (!this.zoom?.history) return;
    this.stopZoomHistory();
    this.fetchZoom();
    this.fillZoom();
    this.renderZoom();
  }

  /// Close the popup, dropping its samples
  closeZoom() {
    if (!this.zoom) return;
    this.stopZoomHistory();
    clearTimeout(this.zoomTimer);
    this.zoom = null;
    this.heli?.setSelection(null);
    this.plot?.setSelection(null, null);
    this.snippet?.setData(null);
    this.zoomDialog?.close();
  }

  /// The popup's range, title and status, and its samples drawn again
  renderZoom() {
    const z = this.zoom;
    const dialog = this.zoomDialog;
    if (!z || !dialog) return;
    const [t0, t1] = z.view;
    dialog.querySelector(".range").textContent = `${spanText(t1 - t0)} window`;
    dialog.querySelector(".title").textContent = traceTitle(z.key);
    const zoomed = this.snippet.zoomed;
    dialog.querySelector(".prev").disabled = zoomed && t0 <= this.zoomLimits()[0];
    dialog.querySelector(".next").disabled = t1 >= Date.now() || (zoomed && t1 >= this.zoomLimits()[1]);
    const status = dialog.querySelector(".status");
    if (z.history) {
      status.innerHTML = '<span class="spinner"></span> Loading…';
    } else {
      status.textContent = z.error || (z.data.emptyIn(t0, t1) ? "No data in this time" : "");
    }
    this.snippet.request();
  }

  /// A stream's helicorder, made when its tab is added
  openHeli(key) {
    let e = this.helis.get(key);
    if (!e) {
      e = { gain: 1 };
      this.helis.set(key, e);
      this.loadHeli(key, e);
    }
    return e;
  }

  /// Start a helicorder from the samples the traces hold (the history
  /// they loaded, 1.5 Time ranges) and anything it collected before a span
  /// or line length change; after that it takes the same records as the
  /// traces.  The rest of its span is asked for from the server
  /// (fetchHeliHistory).
  loadHeli(key, e) {
    const lineMs = this.heliLineMs;
    const pixels = (window.screen?.width || 0) * (window.devicePixelRatio || 1);
    // kept only when whole: history arrives oldest first, so with some still
    // to come there is a gap that would not be asked for again
    const old = e.history || e.partial ? null : e.data;
    const filter = parseFilter(state.heliFilter);
    e.data = new HeliData(this.heliSpanMs + lineMs, heliColumnMs(lineMs, pixels), filter);
    // what it collected is kept only when filtered the same: with another
    // filter it loads again, from the traces' samples and the server
    if (old && (old.filter?.id || "") === (filter?.id || "")) e.data.absorb(old);
    for (const c of this.plot?.traces.get(key)?.data.segments() || []) e.data.append(c.startMs, c.rate, c.samples);
    // history coming in under the traces' live data: their samples have a gap,
    // and it is loaded again once that is in (endBackfill)
    e.partial = this.refetching;
    this.fetchHeliHistory(key, e);
  }

  /// Ask for this stream alone over the helicorder's span, up to the
  /// earliest data it holds (or where the live data was asked from, when
  /// it holds none): a time window on its own connection, beside the live
  /// ones, from its own server.  Its records go to this helicorder only.  A
  /// labeled copy can't be selected over SeedLink v3.
  fetchHeliHistory(key, e) {
    this.endHeliHistory(key);
    const feed = this.feedOf(key);
    const id = idOf(key);
    const label = labelOf(id);
    if (!this.running || !feed?.ready || (label && feed.version === 3)) return;
    const startMs = Date.now() - this.heliSpanMs - this.heliLineMs;
    const endMs = Number.isFinite(e.data.earliestMs) ? e.data.earliestMs : feed.startMs;
    if (endMs - startMs < 1000) return;
    const n = this.nextHistory++;
    e.history = { id: n, lastProgress: Date.now() };
    this.historyIds.set(n, key);
    e.data.beginHistory(endMs);
    feed.history(n, label, [baseId(id)], startMs, endMs);
    this.renderHeliBar();
  }

  /// Stop asking for a helicorder's history (done, stalled or closed)
  endHeliHistory(key) {
    const e = this.helis.get(key);
    if (!e?.history) return;
    this.feedOf(key)?.post({ type: "history-stop", id: e.history.id });
    this.historyIds.delete(e.history.id);
    e.history = null;
    this.renderHeliBar();
  }

  /// A batch of a helicorder's history
  receivedHistory(m) {
    const key = this.historyIds.get(m.id);
    const e = this.helis.get(key);
    if (!e?.history) return;
    for (const r of m.records) if (r.key === key) e.data.appendHistory(r.startMs, r.rate, r.samples);
    e.history.lastProgress = Date.now();
    if (key === state.tab) this.heli.request();
  }

  /// Called each second: give up on history that has stopped coming (the
  /// server holds none, or no more, for the stream)
  tickHeliHistory() {
    for (const [key, e] of this.helis) {
      if (e.history && Date.now() - e.history.lastProgress > HISTORY_STALL_MS) this.endHeliHistory(key);
    }
    const z = this.zoom?.history;
    if (z && Date.now() - z.lastProgress > HISTORY_STALL_MS) this.endZoomHistory();
  }

  /// The shown helicorder's gain
  renderHeliBar() {
    const pane = $("heli");
    const e = this.helis.get(state.tab);
    if (!pane || !e) return;
    pane.querySelector(".gainval").textContent = `×${e.gain >= 10 ? e.gain.toFixed(0) : e.gain.toFixed(2).replace(/\.?0+$/, "")}`;
    pane.querySelector(".auto").disabled = Math.abs(e.gain - 1) < 1e-9;
    pane.querySelector(".history").hidden = !e.history;
  }

  /// Every helicorder opened made again, with the options now set
  reloadHelis() {
    for (const [key, e] of this.helis) this.loadHeli(key, e);
    this.heli.setData(this.helis.get(state.tab)?.data || null);
    this.renderHeliBar();
  }

  /// A new span or line length: every helicorder opened is rebuilt at it.  A
  /// line too short for the span (heliLineParam) becomes the default.
  setHeliTimes(span, line) {
    state.heliSpan = span;
    state.heliLine = heliLineParam(line, span);
    saveView();
    this.heli.spanMs = this.heliSpanMs;
    this.heli.lineMs = this.heliLineMs;
    this.reloadHelis();
    if (this.running && state.phases) this.loadEvents(); // events over the new span
  }

  /// A new helicorder filter: every helicorder opened loads again with it
  setHeliFilter(id) {
    const filter = parseFilter(id)?.id || "";
    if (filter === state.heliFilter) return;
    state.heliFilter = filter;
    saveView();
    if (!this.heli) return; // stopped meanwhile
    this.closeZoom();
    this.reloadHelis();
  }

  /// The filters' sliders go up to the highest Nyquist frequency of the
  /// streams viewed, as far as their rates are known
  syncFilterScale() {
    let rate = 0;
    for (const t of this.plot?.traces.values() || []) rate = Math.max(rate, t.data.rate || 0);
    if (!rate || rate === this.filterRate) return;
    this.filterRate = rate;
    for (const f of [waveFilter, this.heliFilter, this.zoomFilter]) f?.rescale();
  }

  showStats() {
    if (!this.running) {
      $("stats").textContent = "";
      return;
    }
    this.syncFilterScale();
    this.tickBackfill();
    this.tickHeliHistory();
    const parts = [`${this.packets} packets`, `${(this.bytes / 1024).toFixed(0)} KiB`];
    if (this.feeds.size > 1) parts.push(`${this.feeds.size} servers`);
    const links = this.allLinks().length;
    if (links > this.feeds.size) parts.push(`${links} connections`);
    if (this.lastPacket) {
      const ago = (Date.now() - this.lastPacket) / 1000;
      parts.push(`last packet ${ago < 1 ? "now" : `${Math.round(ago)} s ago`}`);
    }
    $("stats").textContent = parts.join(" · ");
  }
}

const BACKFILL_STALL_MS = 10000;
const REFUSED_SHOWN = 3; // refusals written out in the message line at most
const ZOOM_REST_MS = 200; // a closer look's view at rest this long loads what it lacks
const ZOOM_KEEP_MS = 36e5; // samples kept to either side of a closer look's view
const HISTORY_STALL_MS = 20000; // a helicorder's history, without data for this long, is done

/// Progress of loading the window's history after View (HistoryProgress), and
/// its strip.  `fill`: the id of the time window that brings it, for streams
/// added to a server's view, or null for the live connection.  A window is
/// asked for whatever the server's list says, which is as old as its last load.
class Backfill extends HistoryProgress {
  constructor(keys, from, fill = null) {
    super();
    this.el = null;
    this.addKeys(keys, from, fill);
  }

  /// Streams to load from `from`; returns those with data to load
  addKeys(keys, from, fill = null) {
    const now = Date.now();
    const loading = [];
    for (const key of keys) {
      const src = sourceOf(key);
      const id = idOf(key);
      if (!src || (labelOf(id) && src.version === 3)) continue; // not requested
      const to = fill !== null ? now : expectedEnd(src.byId.get(id), src.listedAt, now);
      if (to === null || to <= from) continue; // nothing in the window
      this.add(key, from, to, fill);
      loading.push(key);
    }
    return loading;
  }

  /// The strip shown under the traces' bar
  element() {
    this.el = document.createElement("div");
    this.el.className = "backfill";
    this.bar = document.createElement("progress");
    this.bar.max = 1;
    this.text = document.createElement("span");
    const spin = document.createElement("span");
    spin.className = "spinner";
    this.el.append(spin, this.text, this.bar);
    this.render();
    return this.el;
  }

  render() {
    if (!this.el) return;
    const f = this.fraction();
    this.bar.value = f;
    this.text.textContent =
      `Loading history… ${Math.floor(f * 100)}% (${this.done}/${this.targets.size} streams)`;
  }
}

// ---------------------------------------------------------------- wiring

const viewer = new Viewer();
let waveFilter = null; // the traces' filterControl
window.rtstreamviewer = viewer; // for debugging from the console

/// The settings checkbox: checked when every trace has its spectrogram,
/// indeterminate when some do
function updateSpectroBox() {
  const box = $("spectro");
  const keys = [...viewer.traces.keys()];
  if (state.spectro === "all") {
    box.checked = true;
    box.indeterminate = false;
  } else {
    const on = keys.filter((k) => state.spectro.has(k)).length;
    box.checked = keys.length > 0 && on === keys.length;
    box.indeterminate = on > 0 && on < keys.length;
  }
}

function setSpectro(value) {
  state.spectro = value;
  saveView();
  viewer.applySpectro();
  updateSpectroBox();
  viewer.fitHeight();
}

function toggleTraceSpectro(key) {
  const keys = [...viewer.traces.keys()];
  const on = state.spectro === "all" ? new Set([...keys, ...viewer.keys]) : new Set(state.spectro);
  if (on.has(key)) on.delete(key);
  else on.add(key);
  setSpectro(keys.every((k) => on.has(k)) ? "all" : on);
}

/// The view with no traces: a note in place of them
function showPlaceholder(note = "") {
  const p = document.createElement("div");
  p.className = "placeholder";
  if (note) {
    const n = document.createElement("p");
    n.textContent = note;
    p.append(n);
  }
  const how = document.createElement("p");
  how.innerHTML =
    "Choose streams in the <b>Data sources</b> panel and press <b>View selected</b>; " +
    "<b>Add server</b> brings in streams from another server beside them. " +
    "History for the chosen window is drawn first, then new data scrolls in as it arrives.";
  p.append(how);
  $("display").replaceChildren(p);
}

/// Load a server's stream list.  The promise is kept on the source, so a
/// View pressed meanwhile waits for it.
function loadStreams(src) {
  src.pending = listStreams(src);
  return src.pending;
}

async function listStreams(src) {
  const url = src.url;
  if (!url) {
    src.editing = true;
    if (src === openSource()) renderAddress(src, true);
    return false;
  }
  const load = ++src.loads;
  // a page can't open TCP sockets: SeedLink must come over a WebSocket
  if (!/^wss?:\/\//i.test(url)) {
    src.reset();
    src.status = "err";
    src.listError =
      "Browsers can't open TCP connections: enter a WebSocket URL (ws:// or wss://), for example wss://host/seedlink";
    expandPatterns(src);
    if (src === openSource()) renderList();
    updateSelCount();
    message(src.listError, true);
    return false;
  }
  src.status = "loading";
  src.listError = "";
  updateCard(src);
  if (src === openSource()) renderList();
  try {
    const found = await discover(url, {
      forceV3: src.forceV3,
      auth: src.authCommand(),
      log: (text) => debugLog(url, "stream list", text),
    });
    if (load !== src.loads) return false; // another address or a removal meanwhile
    src.listedAt = Date.now();
    src.version = found.version;
    src.pipeline = found.pipeline;
    src.filters = found.filters;
    src.streams = found.streams.map(makeStream);
    src.byId = new Map(src.streams.map((s) => [s.id, s]));
    src.groups = groupStreams(src.streams);
    src.listError = "";
    src.organization = found.organization || "";
    src.status = "ok";
    src.loaded = true;
    const unmatched = expandPatterns(src);
    src.ticked = new Set([...src.ticked].filter((id) => src.byId.has(id) && !src.selected.has(id)));
    const missing = [...src.selected].filter((id) => !src.byId.has(id));
    const from = state.sources.length > 1 ? ` on ${src.host}` : "";
    message(
      `${found.streams.length} streams${from}` +
        (missing.length ? `; selected but not in the server's list (requested anyway): ${missing.join(", ")}` : "") +
        (unmatched.length ? `; no streams match ${unmatched.join(", ")}` : ""),
    );
    if (!viewer.running) setState("ok", state.sources.length > 1 ? "Connected" : `Connected${src.organization ? `: ${src.organization}` : ""}`);
    return true;
  } catch (e) {
    if (load !== src.loads) return false;
    const why = e.message || String(e);
    src.reset(); // the selection is kept, for when a server that has its streams is connected
    src.status = "err";
    src.listError = `Could not load streams from ${url}: ${why}`;
    expandPatterns(src); // none: the IDs named outright
    if (!viewer.running) setState("err", "Error");
    message(state.sources.length > 1 ? `${src.host}: ${why}` : why, true);
    return false;
  } finally {
    if (load === src.loads) {
      updateCard(src);
      if (src === openSource()) {
        renderAddress(src);
        renderList();
      }
      updateSelCount();
    }
  }
}

// On phones the Data sources panel is a drawer over the traces (index.html)
const narrowQuery = matchMedia("(max-width: 760px)");
const narrow = () => narrowQuery.matches;
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
const SLIDE_MS = 180; // the panel's slide (index.html)
let sliding = 0; // the latest slide, so an earlier one's end does nothing

/// Show or hide the Data sources panel.  It slides; on a wide screen its column
/// is made before it slides in and taken away once it has slid out, so the
/// traces are resized once rather than on every frame of the slide.
function setSide(open) {
  const body = document.body;
  $("sidehandle").setAttribute("aria-expanded", String(open));
  const slide = ++sliding;
  if (open) {
    body.classList.add("side-open");
    if (!body.classList.contains("side-shown")) {
      void $("side").offsetWidth; // in place, off to the left, before sliding in
      body.classList.add("side-shown");
    }
    return;
  }
  body.classList.remove("side-shown");
  if (narrow() || motionQuery.matches) {
    body.classList.remove("side-open");
    return;
  }
  // once it has slid out: at the end of its transition, or a little later
  // should that not come (a background tab)
  const done = () => {
    if (slide === sliding) body.classList.remove("side-open");
  };
  $("side").addEventListener("transitionend", (ev) => ev.target === $("side") && done(), { once: true });
  setTimeout(done, SLIDE_MS + 100);
}

const sideOpen = () => document.body.classList.contains("side-shown");

/// Show or hide the settings fly-out
function setSettings(open) {
  if (open) closeMenu(); // it would lie above #settingsback
  $("settings").classList.toggle("on", open);
  $("settingstoggle").setAttribute("aria-expanded", String(open));
  if (!open) $("linknote").textContent = ""; // a link copied is of the view then
}

/// Open the help, in place of the settings; it gives focus back to the
/// gear when it closes
function openHelp() {
  const help = $("help");
  if (help.open) return;
  setSettings(false);
  help.showModal();
  $("helpbody").focus(); // so the keys scroll it
}

/// Fill the screen with the view shown, or go back.  The page's root goes full
/// screen, not the view, so the closer look, settings and help still show
/// over it; index.html hides the rest under body.full.
async function toggleFull() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
    return;
  }
  if (!$("traces")) return; // nothing viewed
  setSettings(false);
  closeMenu();
  try {
    await document.documentElement.requestFullscreen();
  } catch (_) {
    message("The browser did not allow full screen", true);
  }
}

/// Full screen was entered or left, by the f key or the browser's own Esc
function fullChanged() {
  document.body.classList.toggle("full", !!document.fullscreenElement);
  viewer.layout();
  if (viewer.zoom) viewer.placeZoom();
}

// The theme: "system" follows the browser's light or dark preference
const darkQuery = matchMedia("(prefers-color-scheme: dark)");

function savedTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return ["light", "dark"].includes(t) ? t : "system";
  } catch (_) {
    return "system";
  }
}

/// The theme chosen in the settings: "system", "light" or "dark"
function themeChoice() {
  return $("theme").querySelector("input:checked")?.value || "system";
}

/// Apply the theme chosen in the settings, as index.html does at load
function applyTheme() {
  const choice = themeChoice();
  const dark = choice === "dark" || (choice === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  viewer.setColors();
  showSwatches();
}

/// The settings' boxes of the event rule: its three distances, then its
/// four magnitudes (index.html)
const EVENT_RULE_INPUTS = ["eventdist1", "eventdist2", "eventdist3", "eventmag1", "eventmag2", "eventmag3", "eventmag4"];

/// The event rule in its settings boxes
function showEventRule() {
  const values = [...state.eventRule.dist, ...state.eventRule.mag];
  EVENT_RULE_INPUTS.forEach((id, i) => ($(id).value = values[i]));
  $("eventbeyond").textContent = state.eventRule.dist[2];
}

/// A change to the event rule's boxes: a list that is not a rule
/// (parseEventRule) goes back to what it was.  The marks are redrawn, and
/// an fdsnws-event service is asked again when smaller events are wanted.
function changeEventRule() {
  const v = EVENT_RULE_INPUTS.map((id) => $(id).value.trim());
  const before = state.eventRule;
  const rule = parseEventRule(v.slice(0, 3).join(","), v.slice(3).join(","), before);
  state.eventRule = rule;
  showEventRule();
  if (rule.dist.join() === before.dist.join() && rule.mag.join() === before.mag.join()) return;
  saveView();
  viewer.updatePhases();
  if (ruleMinMagnitude(rule) < ruleMinMagnitude(before) && isFdsnEvent(state.eventWs)) viewer.syncEvents();
}

/// Apply the trace palette chosen, and redraw in it
function applyColors() {
  if (state.colors) document.documentElement.dataset.colors = state.colors;
  else delete document.documentElement.dataset.colors;
  viewer.setColors();
}

/// A tile in the settings for each trace palette, showing its colours in
/// the current theme
function buildPalettes() {
  const box = $("colors");
  box.hidden = PALETTES.length < 2;
  box.querySelectorAll("label").forEach((l) => l.remove());
  for (const name of PALETTES) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    Object.assign(input, { type: "radio", name: "colors", value: name, checked: name === state.colors });
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.dataset.colors = name; // resolves this palette's colours
    label.append(input, swatch, name.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase()));
    box.append(label);
  }
  showSwatches();
}

/// The palettes' colours in their tiles, again after a theme change
function showSwatches() {
  for (const swatch of $("colors").querySelectorAll(".swatch")) {
    const list = colorList(getComputedStyle(swatch).getPropertyValue("--trace-colors"));
    swatch.replaceChildren(
      ...list.map((c) => {
        const bar = document.createElement("span");
        bar.style.background = c;
        return bar;
      }),
    );
  }
}

/// Copy a link to the view, or show it to be copied by hand where the
/// clipboard is refused (a page over plain HTTP from another host)
async function copyLink() {
  const link = viewLink();
  const out = $("linknote");
  try {
    await navigator.clipboard.writeText(link);
    out.textContent = "Link copied";
  } catch (_) {
    out.textContent = link;
    getSelection().selectAllChildren(out);
  }
}

/// View the streams selected on every server, once their lists are in
async function view() {
  await Promise.all(
    state.sources.map((s) => {
      if (!s.selected.size || !s.url || s.loaded) return null;
      return s.status === "loading" ? s.pending : loadStreams(s);
    }),
  );
  saveView();
  viewer.view();
  if (narrow() && viewer.running) setSide(false);
}

/// The favicon and the header icon, from their parameters; an icon that
/// does not load is left out
function applyIcons() {
  const link = $("favicon");
  if (!state.favicon) link.remove();
  else if (link.getAttribute("href") !== state.favicon) link.href = state.favicon;
  const logo = $("logo");
  logo.onerror = () => (logo.hidden = true);
  logo.hidden = !state.icon;
  if (state.icon && logo.getAttribute("src") !== state.icon) logo.src = state.icon;
}

function init() {
  applyIcons();
  applyColors(); // before anything is drawn
  showPlaceholder();
  viewer.buildTabs();
  viewer.markTab("");
  $("depth").value = state.depth;
  if ($("depth").value !== state.depth) {
    // a depth from the URL that is not in the list
    const opt = new Option(durationLabel(state.depth), state.depth, true, true);
    $("depth").add(opt);
  }
  $("height").value = state.height;
  waveFilter = filterControl($("wavefilter"), {
    onInput: (id) => viewer.plot?.setFilter(parseFilter(id)),
    onChange: (id) => {
      state.waveFilter = id;
      saveView();
    },
  });
  waveFilter.set(state.waveFilter);
  for (const name of [...TRACE_FLAGS, "phases"]) $(name).checked = state[name];
  $("eventws").value = state.eventWs;
  $("eventrefresh").value = state.eventRefresh;
  $("openstations").value = state.openStations;
  $("debug").checked = state.debug;
  showEventRule();
  updateSpectroBox();
  $("onecolor").checked = state.oneColor;
  buildPalettes();
  $("theme").querySelector(`input[value=${savedTheme()}]`).checked = true;
  applyTheme();

  // the page's name, linked to its repository, and version: in the status
  // bar and at the bottom of the settings
  for (const el of document.querySelectorAll(".about")) {
    const a = document.createElement("a");
    a.href = REPO;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = AGENT;
    a.title = REPO;
    el.replaceChildren(a, ` v${AGENT_VERSION}`);
  }

  // ---- the Data sources panel
  state.open = savedOpenCard();
  renderCards();
  // a card's address: typed, or one of the well-known servers, the page's own first
  for (const k of knownServers()) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = k.name;
    b.title = k.url;
    b.onclick = () => setAddress(openSource(), k.url);
    $("addrsuggest").append(b);
  }
  $("addrform").onsubmit = (ev) => {
    ev.preventDefault();
    setAddress(openSource(), $("addr").value.trim());
  };
  $("addrcancel").onclick = () => {
    const src = openSource();
    if (!src.url) removeSource(src);
    else {
      src.editing = false;
      renderAddress(src);
    }
  };
  $("addredit").onclick = () => {
    const src = openSource();
    src.editing = true;
    renderAddress(src, true);
  };
  $("authbox").onsubmit = (ev) => {
    ev.preventDefault();
    const src = openSource();
    src.user = $("user").value;
    src.pass = $("pass").value;
    loadStreams(src);
  };
  // a card's station service: typed (applied on Enter or leaving the box),
  // or one of the well-known ones, or none
  const stations = [
    ...knownServers().filter((k) => k.stationWs).map((k) => ({ name: k.name, url: k.stationWs })),
    { name: "None", url: "" },
  ];
  for (const k of stations) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = k.name;
    b.title = k.url || "No station service";
    b.onclick = () => setStationWs(openSource(), k.url);
    $("stationsuggest").append(b);
  }
  $("stationws").onchange = () => setStationWs(openSource(), $("stationws").value);
  $("stationform").onsubmit = (ev) => {
    ev.preventDefault();
    setStationWs(openSource(), $("stationws").value);
  };
  $("stationbox").ontoggle = () => {
    const src = openSource();
    if (src) src.stationOpen = $("stationbox").open;
  };
  // new credentials start a viewed server again on View
  $("user").oninput = () => {
    openSource().user = $("user").value;
    updateSelCount();
  };
  $("pass").oninput = () => {
    openSource().pass = $("pass").value;
    updateSelCount();
  };
  for (const b of $("cardmenu").querySelectorAll("button[data-act]")) b.onclick = () => menuAction(b.dataset.act);
  $("forcev3").onchange = () => {
    const src = menu.src;
    closeMenu();
    if (!src) return;
    src.forceV3 = $("forcev3").checked;
    saveView();
    loadStreams(src);
  };
  $("cardmenu").onkeydown = (ev) => {
    const items = [...$("cardmenu").querySelectorAll("button:not(:disabled), input")];
    const i = items.indexOf(document.activeElement);
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      items[(i + (ev.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
      ev.preventDefault();
    }
  };

  $("sidehandle").onclick = () => setSide(!sideOpen());
  $("sideclose").onclick = () => setSide(false);
  // phones: the drawer starts open only when there is nothing to view yet,
  // and Esc or a tap on the traces closes it
  const selected = state.sources.some((s) => s.entries.length);
  setSide(!narrow() || !selected);
  narrowQuery.addEventListener("change", () => setSide(!narrow() || !viewer.running));
  document.addEventListener("keydown", (ev) => {
    if ($("help").open) return; // the help is modal; it closes itself on Esc
    if (ev.key === "Escape") {
      // browsers leave full screen on Esc themselves, mostly without a key event
      if (document.fullscreenElement) {
        document.exitFullscreen();
        return;
      }
      if (viewer.snippet?.cancelDrag() || viewer.heli?.cancelDrag() || viewer.plot?.cancelSelection()) return;
      if (viewer.zoom) {
        viewer.closeZoom();
      } else if (!$("cardmenu").hidden) {
        const src = menu.src;
        closeMenu();
        src?.el?.querySelector(".more").focus();
      } else if ($("settings").classList.contains("on")) {
        setSettings(false);
        $("settingstoggle").focus();
      } else if (narrow()) setSide(false);
      return;
    }
    // [ shows or hides the panel, ] the settings, f the full
    // screen and r resets a closer look's zoom, unless typing
    const t = ev.target;
    const typing = t instanceof HTMLElement && !["range", "checkbox", "radio"].includes(t.type) && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName));
    if (typing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === "f" || ev.key === "F") {
      if (!ev.repeat) toggleFull();
    } else if ((ev.key === "r" || ev.key === "R") && viewer.zoom) viewer.snippet.reset();
    else if (ev.key === "[") {
      if (!document.fullscreenElement) setSide(!sideOpen());
    } else if (ev.key === "]") setSettings(!$("settings").classList.contains("on"));
    else if (ev.key === "?") openHelp();
  });
  document.addEventListener("fullscreenchange", fullChanged);
  // the help: ✕, Esc or a press on the backdrop closes it, and its contents
  // scroll to a section without touching the page's address
  $("helpopen").onclick = openHelp;
  $("helpclose").onclick = () => $("help").close();
  $("help").addEventListener("click", (ev) => {
    if (ev.target === $("help")) {
      $("help").close();
      return;
    }
    const a = ev.target.closest('a[href^="#help-"]');
    if (!a) return;
    ev.preventDefault();
    document.getElementById(a.getAttribute("href").slice(1))?.scrollIntoView({ block: "start" });
  });
  $("help").addEventListener("close", () => $("settingstoggle").focus());
  // the settings fly-out: the gear opens and closes it, as does a press
  // anywhere outside it.  Over the traces or a helicorder that press falls on
  // #settingsback, which keeps it from them; it closes on the click, as
  // closing at the press would uncover them before the press ends
  $("settingstoggle").onclick = () => setSettings(!$("settings").classList.contains("on"));
  $("settingsback").onclick = () => setSettings(false);
  document.addEventListener("pointerdown", (ev) => {
    if (ev.target === $("settingsback")) return; // closes the settings alone
    // the closer look closes too, unless the press is on the helicorder, an
    // earthquake listed under it or a trace, which may select again
    const on = (selector) => ev.target.closest?.(selector);
    if (viewer.zoom && !on("dialog.zoom, .helibox, .quakes button") && (!on("#traces .trace") || on("button"))) viewer.closeZoom();
    if (!$("settings").contains(ev.target) && !$("settingstoggle").contains(ev.target)) setSettings(false);
    if (!$("cardmenu").hidden && !$("cardmenu").contains(ev.target) && !ev.target.closest?.(".more")) closeMenu();
  });
  window.addEventListener("resize", closeMenu);
  $("cards").addEventListener("scroll", closeMenu);
  $("theme").onchange = () => {
    try {
      localStorage.setItem(THEME_KEY, themeChoice());
    } catch (_) {
      // storage refused (private mode): the choice lasts for this page
    }
    applyTheme();
  };
  darkQuery.addEventListener("change", applyTheme);
  $("copylink").onclick = copyLink;
  $("resetview").onclick = () => {
    try {
      sessionStorage.removeItem(VIEW_KEY);
    } catch (_) {
      // nothing was kept
    }
    location.replace(location.pathname + location.hash);
  };
  // traces and helicorders fit the room they have
  new ResizeObserver(() => viewer.layout()).observe(document.querySelector("main"));
  for (const el of document.querySelectorAll("main, footer")) {
    el.addEventListener("pointerdown", () => {
      if (narrow()) setSide(false);
    });
  }
  // the drawer sits below the header, whose height depends on what wraps
  new ResizeObserver(() => {
    document.documentElement.style.setProperty("--header-h", `${document.querySelector("header").offsetHeight}px`);
  }).observe(document.querySelector("header"));
  // the row height changes when a touch screen is attached or detached
  matchMedia("(pointer: coarse)").addEventListener("change", renderList);
  $("apply").onclick = view;

  $("hidestale").onchange = () => {
    openSource().hideIdle = $("hidestale").checked;
    renderList();
  };
  $("selclear").onclick = () => {
    const src = openSource();
    src.entries = [];
    expandPatterns(src);
    selectionChanged();
  };
  $("bclear").onclick = resetBuilder;
  $("tickall").onchange = () => tickStreams(list.stations.flatMap((r) => r.shown), $("tickall").checked);
  $("untick").onclick = () => {
    openSource().ticked.clear();
    renderList();
  };
  let builderTimer = null;
  $("blabel").onchange = () => {
    updateBuilder();
    renderList();
  };
  for (const f of CODE_FIELDS) {
    $(`b${f}`).oninput = () => {
      clearTimeout(builderTimer);
      builderTimer = setTimeout(() => {
        updateBuilder();
        renderList();
      }, 150);
    };
  }
  $("builder").onsubmit = (ev) => {
    ev.preventDefault();
    clearTimeout(builderTimer);
    updateBuilder();
    const src = openSource();
    const adds = pendingAdd(src).entries.filter((e) => !e.present);
    if (!adds.length) return;
    src.ticked.clear();
    addEntries(src, adds.map((e) => e.text));
  };
  let painting = false;
  $("streamlist").onscroll = () => {
    if (painting) return;
    painting = true;
    requestAnimationFrame(() => {
      painting = false;
      paintList();
    });
  };
  new ResizeObserver(() => paintList()).observe($("streamlist"));

  $("depth").onchange = () => {
    const old = viewer.windowMs;
    state.depth = $("depth").value;
    saveView();
    viewer.setWindow(old);
  };
  const option = (id, read) => {
    $(id).onchange = () => {
      state[id] = read($(id));
      saveView();
      viewer.setOptions();
    };
  };
  option("height", (el) => el.value);
  for (const name of TRACE_FLAGS) option(name, (el) => el.checked);
  $("onecolor").onchange = () => {
    state.oneColor = $("onecolor").checked;
    saveView();
    viewer.setOptions();
  };
  $("colors").onchange = (ev) => {
    state.colors = ev.target.value;
    saveView();
    applyColors();
  };
  $("spectro").onchange = () => setSpectro($("spectro").checked ? "all" : new Set());
  $("phases").onchange = () => {
    state.phases = $("phases").checked;
    saveView();
    viewer.syncEvents();
    // to say on servers without a station service why nothing is marked
    for (const feed of viewer.feeds.values()) if (!feed.src.stationWs) viewer.loadChannels(feed.src);
  };
  // a service URL: typed (applied on Enter or leaving the box) or chosen
  // from the list beside it
  const service = (input, select, apply) => {
    input.onchange = () => apply(input.value);
    select.onchange = () => {
      const url = select.value;
      select.value = "";
      if (!url) return;
      input.value = url;
      apply(url);
    };
  };
  service($("eventws"), $("eventwss"), (value) => {
    const url = value.trim();
    if (url === state.eventWs) return;
    state.eventWs = url;
    saveView();
    viewer.events = [];
    viewer.eventsAt = null;
    viewer.syncEvents();
  });
  $("eventreload").onclick = () => viewer.syncEvents(true, true);
  $("eventrefresh").onchange = () => {
    const seconds = refreshSeconds($("eventrefresh").value);
    $("eventrefresh").value = seconds;
    if (seconds === state.eventRefresh) return;
    state.eventRefresh = seconds;
    saveView();
    viewer.syncEvents(false);
  };
  $("openstations").onchange = () => {
    state.openStations = stationCount($("openstations").value);
    $("openstations").value = state.openStations;
    saveView();
    renderList();
  };
  $("debug").onchange = () => {
    state.debug = $("debug").checked;
    saveView();
    for (const feed of viewer.feeds.values()) feed.setDebug();
  };
  for (const id of EVENT_RULE_INPUTS) $(id).onchange = changeEventRule;
  $("pause").onclick = () => viewer.setPaused(!viewer.userPaused);
  document.addEventListener("visibilitychange", () => viewer.syncAnimation());
  window.addEventListener("online", () => viewer.reconnect());
  // leaving the page closes the connections; coming back to it from the
  // browser's back-forward cache opens them again
  let resume = false;
  window.addEventListener("pagehide", () => {
    resume = viewer.running;
    viewer.stop();
  });
  window.addEventListener("pageshow", (ev) => {
    if (ev.persisted && resume) viewer.view();
  });

  updateSelCount();
  saveView(); // a link's view replaces the one kept
  Promise.all(state.sources.map((s) => (s.url ? loadStreams(s) : null))).then(() => {
    // after the stream lists' own messages, which would replace it
    if (defaultsError) message(defaultsError, true);
    if (state.sources.some((s) => s.loaded && s.selected.size)) view();
  });
}

init();
