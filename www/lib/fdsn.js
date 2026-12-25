// Station metadata and earthquakes for the real time stream viewer: channel details
// from an fdsnws-station service (text format, level=channel) and events
// from a GeoJSON feed (as USGS publishes) or an fdsnws-event service (text
// format), with the great-circle distance and the rule deciding which events
// are marked at which stations.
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

import { splitId } from "./seedlink.js";

const STATION_PATH = "/fdsnws/station/1/query";

/// Which events are marked at a station, by default: from magnitude
/// mag[0] within dist[0] degrees, mag[1] within dist[1], mag[2] within
/// dist[2], mag[3] beyond.  The last band is the core shadow and beyond,
/// where a moderate teleseism leaves little to see.
export const EVENT_RULE = Object.freeze({ dist: Object.freeze([2, 20, 100]), mag: Object.freeze([2.5, 4, 5, 6]) });

/// The event rule from its two lists as URL parameters write them
/// (comma-separated numbers): dist, three band edges in degrees, increasing,
/// over 0 and at most 180; mag, four magnitudes.  A list that is absent or
/// not of that form is the fallback's (the default rule's unless given).
export function parseEventRule(distText, magText, fallback = EVENT_RULE) {
  const nums = (text, n) => {
    const v = (text || "").split(",").map((t) => (t.trim() ? Number(t) : NaN));
    return v.length === n && v.every(Number.isFinite) ? v : null;
  };
  const d = nums(distText, 3);
  const dist = d && d[0] > 0 && d[0] < d[1] && d[1] < d[2] && d[2] <= 180 ? d : [...fallback.dist];
  const mag = nums(magText, 4) || [...fallback.mag];
  return { dist, mag };
}

/// The smallest magnitude a rule marks anywhere: what fdsnws-event
/// services are asked for
export const ruleMinMagnitude = (rule = EVENT_RULE) => Math.min(...rule.mag);

/// Epoch milliseconds of a UTC time as FDSN services write it (no zone
/// means UTC), or null
export function parseUtc(text) {
  text = (text || "").trim();
  if (!text) return null;
  const zoned = /(Z|[+-]\d\d:?\d\d)$/i.test(text) ? text : `${text}Z`;
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? null : ms;
}

const num = (text) => {
  const t = (text || "").trim();
  if (!t) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
};

/// The fdsnws-station query URL for what was typed: a bare host or a base
/// URL gets the standard query path; "" for nothing
export function stationQueryUrl(text) {
  text = (text || "").trim();
  if (!text) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    return text;
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "") url.pathname = STATION_PATH;
  else if (/\/fdsnws\/station\/1$/i.test(path)) url.pathname = `${path}/query`;
  else if (/\/fdsnws$/i.test(path)) url.pathname = `${path}/station/1/query`;
  return url.toString();
}

/// fdsnws-station POST selection lines for stream keys
/// (NET_STA_LOC_B_S_SS, with ":LABEL" for labeled copies): one line per
/// channel, labeled copies sharing their stream's; streams whose codes are
/// not one character each (no SEED channel code) are left out
export function channelSelection(keys) {
  const lines = new Set();
  for (const key of keys) {
    const s = splitId(key);
    if (!s || s.parts.length !== 6) continue;
    const [net, sta, loc, b, src, sub] = s.parts;
    if (b.length !== 1 || src.length !== 1 || sub.length !== 1 || !net || !sta) continue;
    lines.add(`${net} ${sta} ${loc || "--"} ${b}${src}${sub} * *`);
  }
  return [...lines];
}

/// Channels from an fdsnws-station text response at level=channel, by
/// stream base key (NET_STA_LOC_B_S_SS): of several epochs the one open at
/// `now`, else the latest
export function parseStationText(text, now = Date.now()) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const f = line.split("|").map((v) => v.trim());
    if (f.length < 17) continue;
    const [net, sta, rawLoc, cha] = f;
    if (cha.length !== 3) continue;
    const loc = rawLoc === "--" ? "" : rawLoc;
    const key = `${net}_${sta}_${loc}_${cha[0]}_${cha[1]}_${cha[2]}`;
    const c = {
      lat: num(f[4]),
      lon: num(f[5]),
      elevation: num(f[6]),
      depth: num(f[7]),
      azimuth: num(f[8]),
      dip: num(f[9]),
      sensor: f[10],
      scale: num(f[11]),
      scaleFreq: num(f[12]),
      scaleUnits: f[13],
      rate: num(f[14]),
      start: parseUtc(f[15]),
      end: parseUtc(f[16]),
    };
    if (c.lat === null || c.lon === null) continue;
    const open = (e) => (e.start === null || e.start <= now) && (e.end === null || e.end > now);
    const had = out.get(key);
    if (!had || (open(c) && !open(had)) || (open(c) === open(had) && (c.start ?? -Infinity) > (had.start ?? -Infinity))) {
      out.set(key, c);
    }
  }
  return out;
}

async function check(res) {
  if (!res.ok) {
    // the first line of an FDSN error text; an HTML page says nothing useful
    const body = (await res.text().catch(() => "")).trim().split("\n")[0].slice(0, 200);
    const said = body && !body.startsWith("<") ? `: ${body}` : res.statusText ? ` ${res.statusText}` : "";
    throw new Error(`HTTP ${res.status}${said}`);
  }
  return res;
}

/// Channel details for stream keys from an fdsnws-station service, by
/// stream base key; an empty Map when none are known (HTTP 204)
export async function fetchChannels(url, keys, signal) {
  const lines = channelSelection(keys);
  if (!lines.length) return new Map();
  // text/plain keeps the request "simple": no CORS preflight
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: `level=channel\nformat=text\n${lines.join("\n")}\n`,
    signal,
  }).then(check);
  if (res.status === 204) return new Map();
  return parseStationText(await res.text());
}

/// Whether a URL names an fdsnws-event service (queried with parameters)
/// rather than a feed (fetched as it is)
export function isFdsnEvent(url) {
  try {
    return /\/fdsnws\/event\//i.test(new URL(url).pathname);
  } catch (_) {
    return false;
  }
}

/// The URL to fetch for events since sinceMs: an fdsnws-event query is
/// given a start time, text format, time order and the least magnitude
/// shown (minMag), unless the URL already sets them; a feed is left as it is
export function eventQueryUrl(url, sinceMs, minMag = ruleMinMagnitude()) {
  if (!isFdsnEvent(url)) return url;
  const u = new URL(url);
  if (!/\/query$/i.test(u.pathname)) u.pathname = `${u.pathname.replace(/\/+$/, "")}/query`;
  const set = (k, v) => {
    if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  };
  set("starttime", new Date(sinceMs).toISOString().slice(0, 19));
  set("format", "text");
  set("orderby", "time");
  set("minmagnitude", String(minMag));
  return u.toString();
}

/// Events from a GeoJSON FeatureCollection
export function parseGeoJson(doc) {
  const out = [];
  for (const f of doc?.features || []) {
    const p = f?.properties || {};
    const [lon, lat, depthKm] = f?.geometry?.coordinates || [];
    const ev = {
      id: String(f.id ?? p.code ?? ""),
      timeMs: typeof p.time === "number" ? p.time : parseUtc(p.time),
      lat: num(String(lat ?? "")),
      lon: num(String(lon ?? "")),
      depthKm: num(String(depthKm ?? "")) ?? 0,
      mag: num(String(p.mag ?? "")),
      place: String(p.place || p.title || ""),
    };
    if (ev.timeMs !== null && ev.lat !== null && ev.lon !== null) out.push(ev);
  }
  return out;
}

/// Events from an fdsnws-event text response, its columns found by its
/// header line (the standard order when it has none)
export function parseEventText(text) {
  const out = [];
  let cols = {
    EventID: 0, Time: 1, Latitude: 2, Longitude: 3, "Depth/km": 4, Magnitude: 10, EventLocationName: 12,
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith("#")) {
      const names = line.slice(1).split("|").map((v) => v.trim());
      if (names.includes("Time")) cols = Object.fromEntries(names.map((n, i) => [n, i]));
      continue;
    }
    const f = line.split("|").map((v) => v.trim());
    const ev = {
      id: f[cols.EventID] || "",
      timeMs: parseUtc(f[cols.Time]),
      lat: num(f[cols.Latitude]),
      lon: num(f[cols.Longitude]),
      depthKm: num(f[cols["Depth/km"]]) ?? 0,
      mag: num(f[cols.Magnitude]),
      place: f[cols.EventLocationName] || "",
    };
    if (ev.timeMs !== null && ev.lat !== null && ev.lon !== null) out.push(ev);
  }
  return out;
}

/// Events at or after sinceMs from a GeoJSON feed or an fdsnws-event
/// service, oldest first: [{id, timeMs, lat, lon, depthKm, mag, place}].
/// An fdsnws-event service is asked for magnitude minMag and up.  With
/// `fresh`, a copy in the browser's cache is checked with the service first.
export async function fetchEvents(url, sinceMs, signal, minMag, fresh = false) {
  const cache = fresh ? "no-cache" : "default";
  const res = await fetch(eventQueryUrl(url, sinceMs, minMag), { signal, cache }).then(check);
  if (res.status === 204) return [];
  const text = await res.text();
  const events = text.trimStart().startsWith("{") ? parseGeoJson(JSON.parse(text)) : parseEventText(text);
  return events.filter((e) => e.timeMs >= sinceMs).sort((a, b) => a.timeMs - b.timeMs);
}

const RAD = Math.PI / 180;

/// Great-circle distance in degrees
export function distanceDeg(lat1, lon1, lat2, lon2) {
  const a = Math.sin(((lat2 - lat1) * RAD) / 2) ** 2 +
    Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(((lon2 - lon1) * RAD) / 2) ** 2;
  return (2 * Math.asin(Math.min(1, Math.sqrt(a)))) / RAD;
}

/// Whether an event of magnitude `mag` is marked at a station `deg` degrees
/// away, by a rule (parseEventRule): by default M2.5 and up within 2
/// degrees, M4 within 20, M5 within 100, M6 beyond
export function eventShown(mag, deg, rule = EVENT_RULE) {
  if (mag === null || mag === undefined || !Number.isFinite(mag)) return false;
  const band = rule.dist.findIndex((d) => deg <= d);
  return mag >= rule.mag[band < 0 ? rule.dist.length : band];
}

/// The events with a phase mark ({ms, ev, deg}) within [t0, t1], each once
/// with the least and greatest distance of the stations marking it in
/// view, newest first: [{ev, minDeg, maxDeg}]
export function eventsInView(marks, t0, t1) {
  const byEvent = new Map();
  for (const m of marks) {
    if (!m.ev || m.ms < t0 || m.ms > t1) continue;
    const key = m.ev.id || m.ev;
    const e = byEvent.get(key);
    if (!e) byEvent.set(key, { ev: m.ev, minDeg: m.deg, maxDeg: m.deg });
    else {
      e.minDeg = Math.min(e.minDeg, m.deg);
      e.maxDeg = Math.max(e.maxDeg, m.deg);
    }
  }
  return [...byEvent.values()].sort((a, b) => b.ev.timeMs - a.ev.timeMs);
}

const LEAD_MS = 15000; // least time shown before an event's first arrival
const TAIL_MS = 30000; // and after its last

/// The time to view for one event's arrivals among a stream's phase marks
/// ({ms, ev}): [t0, t1], from a quarter of S - P before the first to half of
/// it after the last, or null when it has no mark
export function eventWindow(marks, ev) {
  const same = (e) => e && (ev.id ? e.id === ev.id : !e.id && e.timeMs === ev.timeMs);
  const times = marks.filter((m) => same(m.ev)).map((m) => m.ms);
  if (!times.length) return null;
  const first = Math.min(...times);
  const last = Math.max(...times);
  return [first - Math.max(LEAD_MS, (last - first) / 4), last + Math.max(TAIL_MS, (last - first) / 2)];
}
