// Station metadata and event parsing, distances and the event rule
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  channelSelection,
  distanceDeg,
  eventQueryUrl,
  eventShown,
  eventsInView,
  eventWindow,
  fetchEvents,
  isFdsnEvent,
  parseEventRule,
  parseEventText,
  parseGeoJson,
  parseStationText,
  parseUtc,
  stationQueryUrl,
} from "../www/lib/fdsn.js";

test("parseUtc reads times with and without a zone as UTC", () => {
  assert.equal(parseUtc("2026-11-30T01:02:03"), Date.UTC(2026, 10, 30, 1, 2, 3));
  assert.equal(parseUtc("2026-11-30T01:02:03.5Z"), Date.UTC(2026, 10, 30, 1, 2, 3, 500));
  assert.equal(parseUtc(""), null);
  assert.equal(parseUtc("nonsense"), null);
});

test("stationQueryUrl completes hosts and base URLs", () => {
  const q = "https://service.earthscope.org/fdsnws/station/1/query";
  assert.equal(stationQueryUrl("service.earthscope.org"), q);
  assert.equal(stationQueryUrl("https://service.earthscope.org/"), q);
  assert.equal(stationQueryUrl("https://service.earthscope.org/fdsnws/station/1/"), q);
  assert.equal(stationQueryUrl(q), q);
  assert.equal(stationQueryUrl("http://host:8080/fdsnws"), "http://host:8080/fdsnws/station/1/query");
  assert.equal(stationQueryUrl("http://host/custom/path"), "http://host/custom/path");
  assert.equal(stationQueryUrl("  "), "");
});

test("channelSelection maps stream keys to SEED selections", () => {
  assert.deepEqual(
    channelSelection([
      "IU_ANMO_00_B_H_Z",
      "IU_ANMO_00_B_H_Z:LL", // a labeled copy shares its stream's line
      "XX_STA__H_H_N", // empty location
      "XX_STA_00_B_HH_Z", // no SEED channel code
      "bad",
    ]),
    ["IU ANMO 00 BHZ * *", "XX STA -- HHN * *"],
  );
});

const STATION_TEXT = `#Network | Station | Location | Channel | Latitude | Longitude | Elevation | Depth | Azimuth | Dip | SensorDescription | Scale | ScaleFreq | ScaleUnits | SampleRate | StartTime | EndTime
IU|ANMO|00|BHZ|34.9|-106.4|1820|100|0|-90|Old sensor|1000|1|m/s|20|2000-01-01T00:00:00|2010-01-01T00:00:00
IU|ANMO|00|BHZ|34.946|-106.457|1850|100|0|-90|STS-6A|1.5E9|1|m/s|40|2010-01-01T00:00:00|
XX|STA||HHN|10|20|||90|0|Geophone|||||2020-01-01T00:00:00|
XX|STA|--|HHE|11|21|||||||||||
XX|BAD||HHZ|||1|||||||||2020-01-01T00:00:00|
`;

test("parseStationText keys channels and picks the epoch open now", () => {
  const now = Date.UTC(2026, 0, 1);
  const m = parseStationText(STATION_TEXT, now);
  assert.deepEqual([...m.keys()].sort(), ["IU_ANMO_00_B_H_Z", "XX_STA__H_H_E", "XX_STA__H_H_N"]);
  const c = m.get("IU_ANMO_00_B_H_Z");
  assert.equal(c.lat, 34.946);
  assert.equal(c.sensor, "STS-6A");
  assert.equal(c.scale, 1.5e9);
  assert.equal(c.rate, 40);
  assert.equal(c.end, null);
  assert.equal(m.get("XX_STA__H_H_N").elevation, null);
  // in 2005 the old epoch was open
  assert.equal(parseStationText(STATION_TEXT, Date.UTC(2005, 0, 1)).get("IU_ANMO_00_B_H_Z").sensor, "Old sensor");
});

test("parseEventText follows the header's columns", () => {
  const text = `#EventID | Time | Latitude | Longitude | Depth/km | Author | Catalog | Contributor | ContributorID | MagType | Magnitude | MagAuthor | EventLocationName
us1|2026-11-30T01:00:00.000|10.5|-20.25|33|us|us|us|us1|mww|6.1|us|Somewhere far
us2|2026-11-30T02:00:00|1|2||us|us|us|us2|ml||us|No magnitude
`;
  const ev = parseEventText(text);
  assert.equal(ev.length, 2);
  assert.deepEqual(ev[0], {
    id: "us1",
    timeMs: Date.UTC(2026, 10, 30, 1),
    lat: 10.5,
    lon: -20.25,
    depthKm: 33,
    mag: 6.1,
    place: "Somewhere far",
  });
  assert.equal(ev[1].mag, null);
  assert.equal(ev[1].depthKm, 0);
  // reordered columns
  const swapped = parseEventText("#Time|EventID|Latitude|Longitude|Depth/km|Magnitude\n2026-11-30T01:00:00|x|1|2|3|4.5\n");
  assert.equal(swapped[0].id, "x");
  assert.equal(swapped[0].mag, 4.5);
});

test("parseGeoJson reads a USGS feed", () => {
  const doc = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "ak1",
        properties: { time: 1764464400000, mag: 2.7, place: "10 km N of Town, Alaska" },
        geometry: { type: "Point", coordinates: [-150.1, 61.2, 45.3] },
      },
      { type: "Feature", id: "nogeom", properties: { time: 1, mag: 3 } },
    ],
  };
  assert.deepEqual(parseGeoJson(doc), [
    { id: "ak1", timeMs: 1764464400000, lat: 61.2, lon: -150.1, depthKm: 45.3, mag: 2.7, place: "10 km N of Town, Alaska" },
  ]);
});

test("fdsnws-event URLs are queried, feeds fetched as given", () => {
  const feed = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson";
  assert.equal(isFdsnEvent(feed), false);
  assert.equal(eventQueryUrl(feed, 0), feed);
  const since = Date.UTC(2026, 10, 30, 1, 2, 3, 456);
  const u = new URL(eventQueryUrl("https://example.org/fdsnws/event/1/", since));
  assert.equal(u.pathname, "/fdsnws/event/1/query");
  assert.equal(u.searchParams.get("starttime"), "2026-11-30T01:02:03");
  assert.equal(u.searchParams.get("format"), "text");
  assert.equal(u.searchParams.get("minmagnitude"), "2.5");
  // parameters in the URL win
  const own = new URL(eventQueryUrl("https://example.org/fdsnws/event/1/query?minmagnitude=6", since));
  assert.equal(own.searchParams.get("minmagnitude"), "6");
  // the smallest magnitude of the rule in use
  const small = new URL(eventQueryUrl("https://example.org/fdsnws/event/1/", since, 1.5));
  assert.equal(small.searchParams.get("minmagnitude"), "1.5");
});

test("distanceDeg and eventShown", () => {
  assert.ok(Math.abs(distanceDeg(0, 0, 0, 90) - 90) < 1e-9);
  assert.ok(Math.abs(distanceDeg(90, 0, -90, 0) - 180) < 1e-9);
  assert.ok(Math.abs(distanceDeg(10, 170, 10, -170) - distanceDeg(10, -10, 10, 10)) < 1e-9);
  assert.equal(distanceDeg(12, 34, 12, 34), 0);
  assert.equal(eventShown(2.5, 1), true);
  assert.equal(eventShown(2.4, 1), false);
  assert.equal(eventShown(3.9, 10), false);
  assert.equal(eventShown(4, 10), true);
  assert.equal(eventShown(4.9, 60), false);
  assert.equal(eventShown(5, 60), true);
  assert.equal(eventShown(5, 100), true);
  assert.equal(eventShown(5.9, 120), false); // the core shadow and beyond
  assert.equal(eventShown(6, 120), true);
  assert.equal(eventShown(null, 0), false);
});

test("eventShown with a rule of its own", () => {
  const rule = parseEventRule("5,30,90", "3,4.5,6,7");
  assert.deepEqual(rule, { dist: [5, 30, 90], mag: [3, 4.5, 6, 7] });
  assert.equal(eventShown(3, 5), false); // the default rule: within 20° from M4
  assert.equal(eventShown(3, 5, rule), true);
  assert.equal(eventShown(2.9, 5, rule), false);
  assert.equal(eventShown(4.5, 30, rule), true);
  assert.equal(eventShown(5.9, 31, rule), false);
  assert.equal(eventShown(6, 90, rule), true);
  assert.equal(eventShown(6.9, 91, rule), false);
  assert.equal(eventShown(7, 180, rule), true);
});

test("parseEventRule: a list that is not a rule is the default's", () => {
  const dflt = { dist: [2, 20, 100], mag: [2.5, 4, 5, 6] };
  assert.deepEqual(parseEventRule(null, null), dflt);
  assert.deepEqual(parseEventRule("", ""), dflt);
  assert.deepEqual(parseEventRule(" 1 , 10 , 50 ", "2,3,4,5"), { dist: [1, 10, 50], mag: [2, 3, 4, 5] });
  assert.deepEqual(parseEventRule("1,10,20,30", "2,3"), dflt); // counts
  assert.deepEqual(parseEventRule("2,20", "2.5,4,5"), dflt);
  assert.deepEqual(parseEventRule("10,1,50", "x,3,4,5"), dflt); // order, numbers
  assert.deepEqual(parseEventRule("1,10,5", "2,3,4,5").dist, dflt.dist);
  assert.deepEqual(parseEventRule("1,10,10", "2,3,4,5").dist, dflt.dist);
  assert.deepEqual(parseEventRule("0,10,50", "2,,4,5"), dflt); // above 0, none empty
  assert.deepEqual(parseEventRule("10,20,181", "2,3,4,5").dist, dflt.dist); // at most 180
  assert.deepEqual(parseEventRule("10,20,181", "2,3,4,5").mag, [2, 3, 4, 5]); // the other list kept
  assert.deepEqual(parseEventRule("3,90,120", "bad").dist, [3, 90, 120]);
  // or another fallback's
  const was = { dist: [5, 30, 90], mag: [3, 4, 6, 7] };
  assert.deepEqual(parseEventRule("50,30,90", "2,4,6,7", was), { dist: [5, 30, 90], mag: [2, 4, 6, 7] });
  // the default isn't changed through a rule
  parseEventRule("", "").mag.push(9);
  assert.deepEqual(parseEventRule("", ""), dflt);
});

test("eventsInView lists each event with a mark in view once, newest first", () => {
  const a = { id: "a", timeMs: 1000 };
  const b = { id: "b", timeMs: 2000 };
  const c = { id: "c", timeMs: 500 };
  const marks = [
    { ms: 5000, phase: "P", ev: a, deg: 10 },
    { ms: 9000, phase: "S", ev: a, deg: 10 },
    { ms: 6000, phase: "P", ev: a, deg: 14 }, // another station
    { ms: 7000, phase: "P", ev: b, deg: 3 },
    { ms: 99000, phase: "P", ev: c, deg: 50 }, // out of view
    { ms: 6000, phase: "P" }, // no event
  ];
  assert.deepEqual(eventsInView(marks, 4000, 10000), [
    { ev: b, minDeg: 3, maxDeg: 3 },
    { ev: a, minDeg: 10, maxDeg: 14 },
  ]);
  assert.deepEqual(eventsInView(marks, 0, 1000), []);
  // the ends of the range are in view
  assert.equal(eventsInView(marks, 9000, 9000).length, 1);
});

test("eventWindow covers an event's arrivals with margins that grow with S - P", () => {
  const far = { id: "far", timeMs: 0 };
  const near = { id: "near", timeMs: 0 };
  const noId = { id: "", timeMs: 7000 };
  const marks = [
    { ms: 600000, phase: "P", ev: far },
    { ms: 1200000, phase: "S", ev: far },
    { ms: 100000, phase: "P", ev: near },
    { ms: 110000, phase: "S", ev: near },
    { ms: 500000, phase: "P", ev: noId }, // no S
    { ms: 1, phase: "P" }, // no event
  ];
  assert.deepEqual(eventWindow(marks, far), [450000, 1500000]);
  assert.deepEqual(eventWindow(marks, near), [85000, 140000]);
  assert.deepEqual(eventWindow(marks, { ...noId }), [485000, 530000]);
  assert.equal(eventWindow(marks, { id: "other", timeMs: 0 }), null);
  assert.equal(eventWindow([], far), null);
});

test("fetchEvents checks a cached copy with the service only when fresh", async (t) => {
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    asked.push(options.cache);
    return new Response('{"features": []}');
  });
  assert.deepEqual(await fetchEvents("https://example.org/feed.geojson", 0), []);
  assert.deepEqual(await fetchEvents("https://example.org/feed.geojson", 0, undefined, 2.5, true), []);
  assert.deepEqual(asked, ["default", "no-cache"]);
});
