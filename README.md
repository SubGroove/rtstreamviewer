# rtstreamviewer: real time stream viewer

[![DOI](https://zenodo.org/badge/1495708163.svg)](https://zenodo.org/badge/latestdoi/1495708163)

A browser page for watching seismic data streams from one or more SeedLink servers in
near real time. Pick streams from the servers' lists and choose a time window. The page draws the
window's history first, then scrolls as new data arrives. It can also show
spectrograms, drum-style helicorders and the predicted P and S arrivals of recent
earthquakes.

It speaks SeedLink over WebSocket, using v4 when the server offers it and v3
otherwise, and decodes miniSEED 2 and 3. It is plain HTML and JavaScript modules, with
no build step and no dependencies. Unless **Phase arrivals** is turned on or another station
service is chosen, it loads nothing from other sites, so it works on networks without
internet access.

## Requirements

- A SeedLink server that accepts WebSocket connections, usually at the path
  `/seedlink`. [ringserver](https://github.com/EarthScope/ringserver) and
  [ringserver-nt](https://github.com/SubGroove/ringserver-nt) both do. Browsers can't open plain TCP
  connections, so a server reachable only as `seedlink://host:18000` can't be used.
- A web server to serve the page. Any static file server works.
- A current browser.

## Install

The page is the `www/` folder: serve it with any static web server and open
`index.html` through it. For a quick local try:

```sh
git clone https://github.com/SubGroove/rtstreamviewer.git
cd rtstreamviewer
python3 -m http.server -d www 8000
# then open http://localhost:8000/
```

The page can't be opened directly as a file (`file://`): browsers don't run module
scripts from there.

Everything outside `www/` (tests, tools, notes and `.git`) stays off the web server.
Deploy `www/` alone, not the whole checkout.

### Hosting on the SeedLink server

When the page is served from the same host as the SeedLink server, it connects to that
server without being told where it is (`ws://` or `wss://` plus the page's host and
`/seedlink`), and uses that host's fdsnws-station service, if any, for channel details.

- **ringserver**: copy `www/` into its `web_root`, for example
  `cp -r rtstreamviewer/www /var/www/ringserver/streamviewer` with
  `web_root = "/var/www/ringserver"`,
  and open `http://host:port/streamviewer/`.
- **ringserver-nt** has a copy of the page built in; turn it on with
  `stream_viewer = true` in its `[http]` section. See its documentation for serving
  `www/` in place of the built-in copy and for setting defaults in its
  configuration.

### GitHub Pages

Publishing a release on GitHub deploys `www/` to the repository's GitHub Pages site,
<https://subgroove.github.io/rtstreamviewer/> (`.github/workflows/pages.yml`, which
can also be run by hand from the Actions tab).
The copy gets a `defaults.toml` that views EarthScope's server
(`wss://rtserve.earthscope.org/seedlink`) with its station service. In a fork, set
the repository's **Settings → Pages → Source** to **GitHub Actions** once first.

### Viewing other servers

To view a server other than the one the page came from, change the address on its card
in the **Data sources** panel (⋯, then **Change address…**), or press **Add server** to
view it beside the first, or put it in the URL (`?server=wss://host/seedlink`, then
`server2=…` for a second one) or in `defaults.toml`.

When the page is served from another origin and the SeedLink server speaks only v3,
the stream list comes from that server's `/streams/json`, which needs CORS headers
there (for ringserver, `[http] headers = ["Access-Control-Allow-Origin: *"]`).

## Defaults

With no URL parameters the page connects to its own host, selects no streams and
shows 5 minutes. To change what it opens with, put a `defaults.toml` file beside
`index.html` in `www/`. Its keys are the [URL parameters](#url-parameters); lists are arrays and
on/off options are `true` or `false`:

```toml
server = "wss://rtserve.earthscope.org/seedlink"
streams = ["IU_*_00_B_H_Z", "II_PFO_00_B_H_Z"]
depth = "PT10M"
phases = true
filter = "hp0.1"

# a second server, viewed beside the first
server2 = "wss://seedlink.example.org/seedlink"
streams2 = ["XX_*"]
```

The icons are set the same way, for example `favicon = "my-logo.png"` for both the
browser tab and the header, or `icon = ""` for no icon in the header.

The page reads the plain part of TOML (comments, `key = value`, strings, numbers,
booleans and arrays, which may span lines). Anything else, such as a table header, is
reported with its line number in the page and the console, and the file is then not
used. A page's own URL overrides the defaults one parameter at a time. Each tab
keeps the changes made to its view, also over the defaults, so a change to
`defaults.toml` still shows for what was never changed; **Reset viewer to defaults** in the settings
goes back to the defaults. To select every
stream, labeled copies included, use `streams = ["*", "*:*"]` (a wildcard does not
match the `:` of a label).

## Styling

To restyle the page, put an `rtstreamviewer.css` file beside `index.html` in `www/`; the
page loads it after its own styles, so its rules win. The colours are CSS custom
properties set at the top of `index.html` (the light theme under `:root`, the dark under
`:root[data-theme=dark]`).

The trace colour palettes offered in the settings are listed, in order, by
`--palettes`; the first is the default. Each palette is a list of colours for the light
theme and one for the dark. To change one or add another:

```css
:root { --palettes: classic, sunset, ink; }
[data-colors=sunset] {
  --colors-light: #d1495b, #edae49, #00798c;
  --colors-dark: #ff8fa0, #ffd280, #5fd3e6;
}
```

Data overlapping what a stream already sent is drawn in `--plot-overlap`, which should differ
from every palette's colours.

A palette's name is letters, digits, `-` and `_`; the settings show it capitalised. To
make a site palette the default without listing it first, set `colors` in
`defaults.toml`.

## Use

- The **Data sources** panel on the left has a card for each server. Its head shows a
  status dot (green and pulsing while streaming, amber while connecting, red on an
  error), the name the server reports (v4 `INFO ID`; the HELLO reply for v3) over its
  host, the SeedLink version and how many of its streams are selected. Click a card
  to open it: it shows the server's address, boxes to narrow its stream list, the list
  and the selection. One card is open at a time.
- **Add server** adds a card: type a WebSocket address, or pick **This server** or a
  well-known one, and press **Connect**. Streams selected on any number of servers
  are viewed together; when there is more than one, each trace is marked with its
  server's number, as on the card (hover over it for the host). The ⋯ menu on a card changes its address, shows its credentials, makes
  it use SeedLink v3, refreshes its stream list or removes it. Removing a server or
  changing its address takes its traces away; the other servers keep streaming. If
  a server can't be reached its card says why, with **Try again**; the selection is
  kept for when a server that has those streams is connected.
- The status bar at the bottom left shows the overall state: Connected, then
  Connecting, Loading history and Streaming once data is viewed.
- The **Net**, **Sta**, **Loc** and **Chan** boxes narrow the card's stream list to the
  streams their codes match. A code matches whole; `*` stands for any run of characters,
  `?` for one and `[ZNE]` for one of a set. An empty box matches anything, and `--` in Loc
  an empty location. A three-character Chan, such as `BHZ`, `BH?` or `BH[ZNE]`, stands for
  its band, source and subsource codes (`B_H_Z`); any other is used as written. Where the
  server lists labeled copies, a **Label** choice follows Chan: **No label** (the default:
  streams without one), one of the server's labels, **Any label**, or **With and without**,
  which adds two tiles. Each box suggests the server's codes that fit the others. **Reset**
  empties the boxes.
- The list shows the streams by station. Tick a stream, a station (its streams listed) or
  **All listed**; ticks are kept when the codes change, so they can be gathered over
  several searches. Click a station's name to show or hide its channels. A list of fewer
  than 5 stations shows them from the start; **Stream list** in the settings changes the
  number. Streams already selected are marked **added**. Idle streams (no data in the last
  10 minutes) are greyed out, and **Hide idle** hides them, except those selected.
- **Will add**, under the list, shows exactly what **Add** (or Enter in a box) adds to the
  selection, and how many streams. With nothing ticked that is everything the codes match,
  by the pattern they make, such as `II_*_*_B_H_?`. Streams ticked are written as patterns,
  such as `IU_ANMO_00_B_H_?`, where a pattern matches them and nothing else on the server's
  list (but streams already selected). **Clear ticks** starts over.
- **Selected on this server** has a tile for each stream ID or pattern added. A pattern's
  tile shows how many streams it matches, and an amber tile names something the server
  doesn't list (an ID is requested anyway). **×** removes a tile and **Clear all** removes
  them all. Patterns are matched again whenever the server's list is loaded, so one may
  take in streams the server lists later.
- Add the streams to view and press **View selected**, at the foot of the panel. While the window's history
  loads, a bar above the traces shows how far the streams have filled toward their
  latest data. It goes away once they all have, or once those still loading have sent
  nothing for 10 seconds (streams the server no longer holds, or does not send).
- **View selected** is dimmed until the selection differs from the streams viewed.
  Changing the selection and pressing it again keeps the streams still
  selected, with their data, spectrograms and helicorders, and their feeds carry on
  where they left off. Streams no longer selected are taken away, and new ones load
  the window's history as above. Changing a server's SeedLink version or credentials
  starts that server's streams again.
- Each trace is labeled with its FDSN source ID, for example `FDSN:IU_ANMO_00_B_H_Z`,
  in the upper left of its plot.
- Labeled copies of a stream (for example small low-latency packets beside 512-byte
  records) are listed under the same channel with a tag such as **LL**. Hover over the
  tag to see the server's description. Copies can be viewed side by side; a labeled
  trace is titled with its label, for example `FDSN:XX_STA__E_H_Z :LL`. Each label is
  read on its own SeedLink connection, because packets don't say which copy they came
  from. Labels need SeedLink v4 and a server that lists them, such as ringserver-nt.
  In a selection and the URL, a labeled copy is `NET_STA_LOC_B_S_SS:LABEL`, so `*:LL`
  matches every LL copy.
- **Time range**, in the bar above the traces, sets how much history is shown. Shortening it trims the traces at
  once; lengthening it keeps them shown while the longer history loads. **Plot height**
  sets the height of each trace. **Auto**, the default, fits the streams viewed to the
  screen, from S up to XL, and scrolls when they would be smaller than S; S, M, L and
  XL are fixed heights. A spectrogram strip is as tall as its trace. **Spectrograms**
  adds a spectrogram strip under every trace; see [below](#spectrograms).
- **Filter**, in the same bar, filters every trace: None (the default), HP 0.1 Hz
  (removes drift), HP 1 Hz (above the ocean microseisms), LP 0.1 Hz (long periods),
  BP 0.02–0.1 Hz (surface waves of distant earthquakes), BP 0.5–2 Hz (teleseismic P)
  or BP 1–10 Hz (local and regional earthquakes). Each is a causal 4th-order
  Butterworth filter. The samples as recorded are kept, so a change applies at once to
  the history held, and None shows them again. A corner too high for a stream's sample
  rate (0.45 of it or above) is left out; a trace that can't be filtered at all is
  shown as recorded, marked **unfiltered** after its name. Spectrograms are always of
  the data as recorded. The readout notes "(filtered)".
  The slider above the list sets any other range, by the lowest and highest frequency
  passed, written below it on either side of the list; a preset moves its handles, and any
  other range shows in the list as **Custom**. It goes from 0.01 Hz up to the highest Nyquist
  frequency of the streams viewed, and a handle at its end of the slider sets no limit on
  that side, making a high-pass or a low-pass. The traces follow as a handle is dragged;
  the arrow keys move a handle, too.
- Any number of streams can be viewed. Only the traces on screen are drawn, but each
  stream's data is held in memory (roughly 0.5 MB per stream), so the count of selected
  streams (at the panel's foot) turns amber above 500. Servers that accept pipelined commands (ringserver-nt)
  connect many streams quickly; with others each station's commands take a round trip.
- **Pause scrolling**, in the same bar, holds the view for a closer look; data keeps
  arriving meanwhile. While paused, hold Shift and drag to pan (on a touch screen, drag
  with two fingers), and zoom with the mouse wheel or a pinch, from about a second to the 1.5 windows of data held. **Resume**, or a
  double-click on the traces, returns to live.
- **A closer look.** Click a trace to see two minutes around that time at full
  resolution, or drag along it to choose the stretch of time (up to an hour), whether
  scrolling or paused. The selection is shaded on the trace and opens in a panel over the
  view, with the time and value under the pointer (on a touch screen, under a tap).
  **◀** and **▶** step by the length shown. What the traces hold is shown at once; the rest
  is asked of the server ("Loading…"). The panel opens with the view's filter; its own
  **Filter** and slider change what it shows at once, while it stays open, without changing the
  view. **Spectrogram** adds a spectrogram below the waveform, on the same time axis, and
  stays on for the next closer look until the page is reloaded.
  Drag along the panel's plot to zoom to that time, or zoom about the pointer with the mouse
  wheel or a pinch, from a second to an hour. Drag with the middle mouse button, or with
  Shift held or two fingers, to pan. A double-click (or double tap) or the `r` key goes back
  to the time selected, and Esc gives up a drag. The shading on the trace follows the time
  shown. The view can move over the data the trace holds (1.5 Time ranges).
  While zoomed or panned, **◀** and **▶** move the view within the same limits. Esc, **✕** or a press
  elsewhere closes it. [Helicorders](#helicorders) open the same panel.
- **Full screen.** The `f` key fills the screen with the traces alone, or the helicorder
  shown, hiding the controls around them; at Plot height Auto the traces grow to fill it.
  `f` or Esc goes back. With a closer look open, the first Esc leaves full screen and
  the next closes it.
- The arrow on the panel's edge (or the `[` key) slides the Data sources panel out of the
  way and back; while it is hidden, the arrow sits at the window's edge with the count
  of streams selected. On a narrow screen such as a phone the panel is a drawer over
  the traces. It closes when **View selected** is pressed, on a tap on the traces or on Esc.
  On touch screens the list's
  rows and the buttons are larger.
- **Credentials…**, in a card's ⋯ menu, takes a user and password (`AUTH USERPASS`),
  or a token alone (`AUTH JWT`), for that server; **Sign in** reloads its list with
  them. Credentials are kept only while the page is open, never in the URL.

After a lost connection the page reconnects by itself and resumes each station after
the last packet it received.

The time axis under the traces shows the browser's local time, labelled with its zone
(for example **Local (MST)**), over UTC; at the first tick of a new day each row shows
the date instead.

### Settings

The **⚙** button at the right of the header (or the `]` key) opens the settings panel; the button, `]`, Esc
or a press outside it closes it. On the traces or a helicorder that press does nothing else; elsewhere, as in the
stream list, it also acts as usual.
The settings change at once, without reconnecting.

- **Theme** is Light, Dark or Device (following the device's light or dark
  preference), remembered by the browser.
- **Trace colours** chooses a palette for the waveforms and helicorder lines: Classic
  (the default), Ink (black and grey), Yellow blue (dark blue and gold on the light
  theme, yellow and blue on the dark) and Viridis (steps along the viridis scale, as the
  spectrograms use, easy to tell apart with the common colour vision deficiencies),
  each in a light and a dark version.
  A site can change them or add its own ([Styling](#styling)).
- **One colour for all waveforms** (on by default) draws every trace in the palette's first
  colour; off, the traces take its colours in turn. Helicorder lines always do.
- **Demean** (off by default) removes the mean of the data in view. **Detrend** (off by
  default) removes the best-fit line through the data in view, and with it the mean.
- **Per-waveform scale** (on by default) gives each trace its own amplitude scale; without
  it, traces share the largest range, each centred on its own data.
- **Smoothing** (off by default) moves the traces continuously rather than a pixel at a
  time, at some cost in CPU.
- **Delay** (off by default) has the view trail the clock by about as long as data takes
  to arrive, so new data is already drawn when it scrolls into view rather than
  appearing at the right edge in chunks.
- **Readout** (off by default): hovering over a trace shows a crosshair across all
  traces, with the local and UTC time and the trace's sample value there (demeaned or detrended
  when that is on). On a touch screen, touch and hold.
- **Phase arrivals** marks predicted earthquake arrivals; see below.
- **Copy link**, at the top, copies a link to the view, to bookmark or share; where the
  browser refuses the clipboard, the link is shown to copy by hand.
- **Help and documentation**, near the bottom (or the `?` key), opens a description of
  every feature, section by section, with a list of the keys. Esc, **✕** or a press
  outside it closes it.
- **Log SeedLink to the browser console** (off by default), near the bottom, is for finding
  connection problems. It logs the connections to the servers, the commands sent (`>`) and
  the replies (`<`), and the disconnections to the browser's developer console. Of the
  data it logs only how many packets each connection received, every 10 seconds.
  Passwords and tokens are masked. It acts at once; reload the page to log from the first
  connection.
- **Reset viewer to defaults**, at the bottom, forgets the changes this tab kept and starts again
  from the [defaults](#defaults).

### Overlapping data

When a stream sends data for times it has already sent, the first data received is drawn as
usual and the later data over it in magenta, on the traces and in a closer look. Bright
magenta is later data that differs; where the two agree the colours blend. Hovering
gives both values. Causes include a datalogger's clock stepping back, two sources feeding
one stream, and records sent twice.

After a lost connection a server can send some data again, and that is coloured too. A longer
**Time range** also reads the data shown again, but there only data that differs is coloured.
Spectrograms and helicorders show the first data only.

### Spectrograms

**Spectrograms**, in the bar above the traces, adds a spectrogram strip under every trace. The
spectrogram button to the right of a trace (a small heat map) turns its own strip on or
off. A strip shows 0 Hz to the Nyquist frequency. Its colour range is set from the trace's own levels and
follows them. Gaps in the data are blank. Switching a strip on fills it from the
history already loaded, without reconnecting. The **Spectrogram** button in a closer look
shows one of the time selected. All are of the data as recorded, whatever the filter.

### Helicorders

The helicorder button to the right of a trace (two lines of trace, one with a quake) opens
the stream's helicorder in a tab in the header (or goes to it); **×** on the tab closes it, and **Waveforms** returns to the
traces. A helicorder's controls are in a bar at its top, where the traces' are.

A helicorder is drawn in the manner of a drum recorder: a stack of lines, each a fixed
stretch of time, the oldest at the top and the newest, still filling, at the bottom,
in the trace palette's colours in turn, each labelled with its start time in local time on the
left and UTC on the right. Each line is demeaned and all share one scale, set so the
typical line fills its spacing; a large event is clipped two lines either side.

- **Span** (1 to 24 hours, 24 by default), **Lines** (5 minutes to an hour, 30
  minutes by default) and **Filter** (the same choices and slider as the traces') apply to every
  helicorder. A helicorder keeps no samples, so it is filtered as its data arrives, and a
  new filter loads it again, its history included (with the slider, just after a handle is
  released); **−** and **+** change the gain, and
  **Auto** returns to the automatic scale. Hovering shows the local and UTC time
  under the pointer, below the plot at the right.
- When it is opened it shows at once the history the traces hold (1.5 Time ranges),
  and asks the server for the rest of its span for that stream alone ("Loading
  history…"), as far back as the server's buffer reaches. It takes the same records as
  the traces as they arrive, and keeps filling while other tabs are shown. It keeps an
  envelope rather than the samples, a few MB per stream for a day.
- **A closer look.** Click a line to see two minutes around that time at full
  resolution, or drag along the lines to choose the stretch of time (up to an hour).
  The selection is shaded on the lines and opens in the same panel as on the traces
  ([above](#use)), with the helicorder's filter. There, zooming out and panning reach any
  time the helicorder shows, up to an hour at once, and what is missing is asked of the server.
  With **Phase arrivals** on, click an earthquake listed below the helicorder for a closer
  look at its P and S arrivals.
- The **Waveforms** tab stays at the left while the helicorder tabs scroll sideways,
  and the arrow keys move between the tabs. The helicorders open are kept with the view.

### Phase arrivals

**Phase arrivals** (off by default, in the settings panel) marks the predicted arrivals of
recent earthquakes on the traces: a red line labeled **P** for the first P and a green
one labeled **S** for the first S (ak135 model; P includes Pn, Pdiff and PKP, S
includes Sn, Sdiff and SKS). An event is marked at a station when it is large enough
for the distance: by default magnitude 2.5 or more within 2°, 4 within 20°, 5 within
100°, and 6 beyond, where the Earth's core shadows the direct P and S waves.
**Marked at each station**, in the settings, changes these distances and magnitudes
(`eventdist` and `eventmag` in a link or `defaults.toml`).
Hovering over a mark names the event, its origin time, distance and depth in a pop-up
at the pointer, or in the readout when **Readout** is on. On a touch screen, touch and
hold.

The same marks appear on helicorders, as a short tick across the line at each
arrival (labeled when the lines are far enough apart), and in the closer
look, as on the traces. Hovering over a mark there names the event in the same kind of
pop-up (on a touch screen, a tap in the closer look).

While any marks are in view, a banner at the bottom of the Waveforms view or the
helicorder shown lists their earthquakes, newest first: magnitude, place, origin time
(UTC), depth and distance (a range when several stations mark it). It shows about four
at a time and scrolls for more, and it disappears when no mark is in view. Under a
helicorder, clicking an earthquake opens a closer look from just before its P to after its S.

- **Station service (optional)**, in each server's card in the Data sources panel, is the
  fdsnws-station service that gives that server's channels' coordinates (text format,
  `level=channel`), asked when its streams are first viewed. It isn't needed for
  streaming, only for phase arrivals and for the trace names' tooltips. For the first server
  it is the page's own host (`/fdsnws/station/1/query`) by default; others have none,
  except that choosing **EarthScope** as a server's address also sets EarthScope's
  `https://service.earthscope.org/fdsnws/station/1/query`. **This server**,
  **EarthScope** and **None** fill it in; a host or base URL is completed to the query
  path. Hovering over a trace's name then shows its coordinates, sensor, scale and
  sample rate.
- **Event service** gives the earthquakes, by default USGS's GeoJSON feed of the past
  day (`all_day.geojson`). A URL with `/fdsnws/event/` in its path is taken as an
  fdsnws-event service and asked for events since 1.5 Time ranges and 30 minutes ago,
  or while a helicorder is open, its span, a line and 30 minutes ago (text format,
  from the smallest magnitude marked, 2.5 by default). Events are asked for only while
  Phase arrivals is on.
- **Event refresh** is how often the events are asked for again, every 60 seconds by
  default and at least that, at most once a day (86400 seconds). While they are asked
  for, the settings show how long ago they were last received, and **Refresh** there
  asks for them again now.
- A line under each service says what it returned or why it failed (a station
  service's in its card, the event service's in the settings). Services on other sites
  must send CORS headers, as EarthScope's and USGS's do.

## URL parameters

URL parameters set up the view when the page opens, and are then removed from the
address bar. The tab keeps the view from then on, so a reload brings it back; each
tab keeps its own, and a new tab starts from the [defaults](#defaults). To bookmark or
share a view, use **Copy link** in the settings, which makes a link with these
parameters. A link with parameters replaces the view the tab kept.

```text
?server=wss://host/seedlink&streams=IU_ANMO_00_B_H_Z,II_PFO_00_B_H_Z&depth=PT10M
```

| Parameter       | Value                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| `server`        | SeedLink WebSocket URL; the page's own host at `/seedlink` by default    |
| `streams`       | comma-separated `NET_STA_LOC_B_S_SS[:LABEL]`, with `*` and `?` wildcards |
| `server2`, …    | more servers, viewed beside the first, numbered from 2 without gaps      |
| `streams2`, …   | the streams of server 2, …, as for `streams`                             |
| `proto2`, …     | `3` to use SeedLink v3 with server 2, …                                  |
| `stationws2`, … | station service of server 2, …; none when absent                         |
| `depth`         | time range, an ISO 8601 duration, 10 s to 24 h; `PT5M` by default        |
| `height`        | `s`, `m`, `l` or `xl` for a fixed plot height; Auto when absent          |
| `demean`        | `1` to remove the mean                                                   |
| `detrend`       | `1` to remove the trend                                                  |
| `individual`    | `0` for one amplitude scale shared by all traces                         |
| `smooth`        | `1` for smooth scrolling                                                 |
| `delay`         | `1` to trail the clock by the data's latency                             |
| `readout`       | `1` for the crosshair and readout                                        |
| `proto`         | `3` to use SeedLink v3 even when v4 is offered                           |
| `spectro`       | `all`, or comma-separated stream keys with a spectrogram                 |
| `heli`          | comma-separated stream keys with a helicorder tab                        |
| `tab`           | the stream key of the helicorder shown; the traces when absent           |
| `helispan`      | helicorder span, an ISO 8601 duration, 10 min to 7 days; `PT24H` by default |
| `heliline`      | helicorder line length, 1 min to 6 h, at most 1000 lines; `PT30M` by default |
| `filter`        | the traces' filter: `hpF`, `lpF` or `bpF1-F2`, F in Hz, e.g. `bp1-10`    |
| `helifilter`    | the helicorders' filter, as for `filter`; none when absent               |
| `phases`        | `1` to mark predicted P and S arrivals                                   |
| `stationws`     | the first server's fdsnws-station query URL; empty for none              |
| `eventws`       | GeoJSON feed or fdsnws-event URL; empty for none                         |
| `eventrefresh`  | seconds between event requests, 60 to 86400                              |
| `eventdist`     | three distances in degrees, the event bands' edges; `2,20,100` by default |
| `eventmag`      | least magnitude marked in each band and beyond; `2.5,4,5,6` by default   |
| `colors`        | trace palette: `classic` (the default), `ink`, `yellow-blue`, `viridis`  |
| `onecolor`      | `0` for the traces to take the palette's colours in turn                 |
| `openstations`  | a stream list of fewer stations shows their channels; `5` by default, `0` for never |
| `debug`         | `1` to log the exchanges with the SeedLink servers to the browser console |
| `favicon`       | image URL for the browser tab, relative to the page; empty for none      |
| `icon`          | image URL for the header's icon; `favicon` when absent, empty for none   |

The on/off parameters take `1` or `0`. A duration outside its range is taken as the
default; an `eventrefresh` outside it as the nearest end of the range.

In `spectro`, `heli` and `tab`, a stream key is the stream ID for the first server and
`N/ID` for server N, for example `heli=IU_ANMO_00_B_H_Z,2/XX_STA__H_H_Z`. A URL naming
any server (`server` or `server2` and on) lists every server it shows: servers after
the first in `defaults.toml` are then not added.

In `streams`, `*`, `?` and `[...]` sets (`[ZNE]`, `[0-9]`, `[!Z]`) are wildcards matched
against the whole stream ID on the server's list, each time it is loaded:
`streams=IU_*_00_B_H_Z` views every IU `00` BHZ. A pattern without a label selects no
labeled copies; `*:LL` selects the LL ones. Patterns that match nothing are named in
the message line. Each ID and pattern shows as a tile under **Selected on this server** on the server's
card.

A link holds only what differs from the [defaults](#defaults), so when
`defaults.toml` turns something on, a parameter may be written as `0` or empty
(`streams=` for none) to override it.

## Files

- `www/`: the page, the only folder to serve.
- `www/index.html`, `www/viewer.js`: the page: the Data sources panel, options, URL state.
- `www/icon.svg`: the favicon and header icon, ringserver-nt's trace in a screen, unless `favicon` or
  `icon` names another.
- `www/lib/`: modules that know nothing of this page:
  - `seedlink.js`: SeedLink v3 and v4 over WebSocket, stream discovery, sessions that
    reconnect and resume;
  - `mseed.js`: miniSEED 2 and 3 decoding (int16, int32, float32, float64, Steim 1
    and 2);
  - `worker.js`: runs the sessions and decoding off the page's thread;
  - `trace.js`: samples and their min/max envelope;
  - `plot.js`: canvas traces, time axis, readout, pan and zoom;
  - `filter.js`: the Butterworth filters and their slider's scale;
  - `spectrogram.js`: spectrograms;
  - `helicorder.js`: helicorders, and the closer look;
  - `fdsn.js`: channel details from fdsnws-station, earthquakes from GeoJSON feeds
    and fdsnws-event, and which events are marked at which stations;
  - `defaults.js`: reads `defaults.toml`;
  - `traveltime.js`: first P and S travel times, generated by
    `tools/make-traveltimes.py`.
- `test/`: tests. The miniSEED records in `test/data/` come from libmseed's test
  suite, with `reference.jsonl` holding what libmseed reads from each.
- `tools/make-traveltimes.py`: generates `www/lib/traveltime.js`.
- `DESIGN.md`: how it works.

## Development

There is no build step: edit the files and reload the page.

Run the tests with Node 24 or later:

```sh
node --test test/
```

`test/bench.html` benchmarks drawing (`www/lib/plot.js`) with synthetic traces. It sits
outside `www/`, so serve the repository root to open it (`python3 -m http.server`, then
`http://localhost:8000/test/bench.html`; the page is then at `/www/`).

To regenerate the travel-time tables (needs [ObsPy](https://www.obspy.org/)):

```sh
python3 tools/make-traveltimes.py
```

### Zenodo

The repository is turned on in [Zenodo](https://zenodo.org/)'s GitHub integration:
publishing a release on GitHub archives its source there as a new version of the same
record, with a DOI of its own; the badge at the top of this file links to the latest.
The record's metadata comes from `CITATION.cff`, which GitHub also shows as **Cite this
repository**; Zenodo adds the version (the release's tag) and date. Records can't be
deleted, so make sure `AGENT_VERSION` in `www/viewer.js` matches the tag before
publishing a release. `CITATION.cff` gives the DOI of all versions,
[10.5281/zenodo.25175394](https://doi.org/10.5281/zenodo.25175394).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

Copyright 2026 Chad Trabant
