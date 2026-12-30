# Changelog

All notable changes to rtstreamviewer, the real time stream viewer, are
documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-29

### Added

- Data a stream sends for times it already sent (a clock step, two sources of one stream,
  records sent again) is drawn over the trace in magenta, on the traces and in a closer
  look, instead of being dropped; the readout gives its value too. The colour is
  `--plot-overlap` in the CSS.

### Fixed

- A record reaching past data already held, such as one filling two gaps, no longer loses
  its samples after that data.
- Changing a server's address to another host no longer sends it the credentials entered for
  the old one: they are cleared.
- Spectrograms are no longer changed, or left blank, by data a stream sends for times it
  already sent: they show the first data received.
- Amplitude labels of data far from zero, such as raw counts with a large offset, no longer all
  read the same.
- A connection lost while history loads no longer leaves the rest out, as a gap in a
  helicorder or a closer look: it is asked for again from where it stopped.
- A long stream list on a slow connection no longer fails after 15 seconds while it is still
  arriving.
- NaN or infinite samples in float data are shown as gaps. One could blank a filtered or
  demeaned trace and a helicorder, and spoil a spectrogram's colours for good.
- A stream pattern with a range the wrong way round, such as `BH[Z-N]`, matches nothing instead
  of keeping every stream from being viewed.
- Over SeedLink v3, a miniSEED 2 record whose blockette 1000 is not its first no longer can break
  the connection when it arrives in parts.
- miniSEED 2 streams with a sample rate multiplier of 0 are shown, at the rate libmseed gives them.
- A Time range, helicorder Span or Lines set by a link or `defaults.toml` that is not in its list
  shows there as "2 hours" rather than "PT2H".

## [0.5.0] - 2026-12-25

### Added

- **Log SeedLink to the browser console**, near the bottom of the settings (`debug` in a link
  or `defaults.toml`), logs connections, the commands sent and their replies, the
  packets received every 10 seconds, and disconnections, with passwords and tokens masked.

### Changed

- With the settings open, a press on the traces or a helicorder only closes them: it no
  longer also opens a closer look.
- Turning on spectrograms, or changing the Time range with them on, no longer freezes the
  page when many traces are shown: they fill in progressively, those in view first, and
  are computed faster.

### Fixed

- Streams added to a view some time after the server's stream list was loaded show their
  history for the whole Time range: it could be missing, or stop short of the live data.
- One station with its clock ahead no longer cuts short the history of the streams added
  with it.
- What a server refuses, such as a station the user may not read, stays in the message line
  instead of being cleared as soon as the data starts.
- When a server refuses the credentials on a reconnect, such as an expired token, the server's
  card and the status say so instead of "Connecting…", and **View selected** tries again.
- Spectrograms and filters work for stations whose sample rate varies slightly from record to
  record: the spectrogram stayed all but empty, and the filter started again at every record.

## [0.4.0] - 2026-12-24

### Added

- The `f` key fills the screen with the view shown, the traces or a helicorder; `f` or Esc
  goes back.
- A closer look on the Waveforms view, as on a helicorder: click a trace for two minutes
  around that time, or drag along it for up to an hour.
- The closer look zooms and pans: drag along it to zoom to that time, or use the mouse
  wheel or a pinch; drag with the middle button, Shift or two fingers to pan; double-click
  or press `r` to go back to the time selected. From a helicorder it reaches any time the
  helicorder shows, asking the server for more as needed; from a trace, the data held.
- With **Phase arrivals** on, clicking an earthquake listed below a helicorder opens a
  closer look at its P and S arrivals.
- **Spectrogram**, in the closer look, shows a spectrogram below the waveform.
- The settings show how long ago the earthquakes for **Phase arrivals** were last
  received, with a **Refresh** button to ask for them again now.
- **Will add**, under a server's stream list, shows the IDs and patterns that **Add**
  will add to the selection, and how many streams each matches.
- **Stream list**, in the settings (`openstations` in a link or `defaults.toml`): a list of
  fewer stations than this, 5 by default, shows their channels from the start.
- A slider above each **Filter** list sets any range of frequencies, up to the highest
  Nyquist frequency of the streams viewed, with the range set written below it. The
  presets are still there and move its handles.

### Changed

- Streams are picked by ticking them in the list: single streams, stations or all those
  listed, over several searches if need be. The **Net**, **Sta**, **Loc** and **Chan** boxes
  now only narrow the list, and clicking a station or stream no longer fills them. With
  nothing ticked, **Add** still adds everything the boxes match.
- Streams ticked are added as wildcard patterns, such as `IU_ANMO_00_B_H_?`, where a pattern
  matches no other streams on the server's list, except those already selected.
- Narrowing the stream list no longer opens every station listed, only when they are fewer
  than the **Stream list** setting.
- While scrolling is paused, panning the traces takes Shift and a drag, or two fingers on
  a touch screen; a plain drag now selects time for a closer look.
- Hovering over a phase arrival mark names its earthquake in a pop-up at the pointer:
  on the traces also with **Readout** off, and on a helicorder and in the closer look.
- The time under the pointer on a helicorder shows below the plot, as in the closer look,
  so hovering no longer resizes the helicorder. The closer look's local time has its time
  zone. While dragging, a range is shown only when its ends differ to the second.

### Fixed

- Changing a helicorder's **Span** or **Lines** while its history was loading left a gap
  that was never filled.
- A helicorder opened while the traces' history was loading under live data, after a
  longer **Time range** or added streams, kept a gap.
- Labeled copies added to a running view lost data at every reconnect: their connection
  started again from the present instead of resuming.
- **Lines** too short for a long span (over 1000 lines) are no longer accepted in the page,
  as in a link, where a reload changed them.

## [0.3.0] - 2026-12-14

### Added

- Where a filter starts again (a stream's first data, after a gap), traces are drawn
  faded for as long as the filter rings, about two periods of its lowest corner, and
  the readout notes "filter settling".
- Streams are selected with **Net**, **Sta**, **Loc** and **Chan** boxes on each
  server's card, with wildcards and suggestions of the server's codes. The boxes narrow
  the stream list to the streams they match, and **Add** adds them to the selection.
  Clicking a station or stream in the list fills the boxes. Where the server lists
  labeled copies, a **Label** choice follows Chan: no label, one of the server's
  labels, any label, or with and without.
- A **Selected** section on each card shows a tile for every stream ID and pattern
  selected, a pattern's with the number of streams it matches.
- Stream patterns take `[...]` sets, such as `B_H_[ZNE]`.
- `CITATION.cff` gives the Zenodo DOI of all versions, 10.5281/zenodo.25175394.

### Changed

- **View** is now **View selected**, and is dimmed until the selection differs from
  the streams viewed.
- Each browser tab keeps its own view, so tabs showing different views no longer
  overwrite each other; a reload brings a tab's view back, and a new tab starts from
  the defaults or its link. The theme is still shared by all tabs. A view kept by an
  earlier version is not carried over.
- A helicorder's history now joins its live data without a filter transient
  where they meet: the live data's first stretch is filtered again once the
  history before it arrives. A span or line length change no longer starts the
  filter again either.
- Patterns in a link now stay in the selection as tiles, rather than being replaced
  by the streams they matched once the selection changed.
- Selected streams are marked ✓ in the stream list.

### Removed

- The stream list's checkboxes, **Select shown** and **Clear**: streams are selected
  with the Net, Sta, Loc and Chan boxes and removed with their tiles (or **Clear all**).
- The stream list's filter box, with its regular expressions (`~`): the Net, Sta, Loc
  and Chan boxes filter the list instead.

## [0.2.0] - 2026-12-13

### Added

- With Phase arrivals on, a banner at the bottom of the Waveforms view and of a
  helicorder lists the earthquakes whose P or S marks are in view.
- Releases are archived on Zenodo, each with a DOI, with a DOI badge in the README;
  `CITATION.cff` describes the software for Zenodo and GitHub's "Cite this repository".

### Changed

- A fourth distance band for the earthquakes marked at each station: by default
  magnitude 6 and up beyond 100°, where the core shadow leaves smaller teleseisms
  hard to see. `eventdist` takes three distances and `eventmag` four.

## [0.1.0] - 2026-12-13

Initial version of a real-time stream viewer.

### Added

#### Viewing

- Near real-time viewing of seismic data streams from one or more SeedLink servers
  over WebSocket: SeedLink v3 and v4, miniSEED 2 and 3. Plain HTML and JavaScript
  modules, with no build step and no dependencies. Unless Phase arrivals or an outside
  station service is turned on, the page loads nothing from other sites, so it works on
  networks without internet access.
- A Data sources panel with a card for each server: add, change or remove servers,
  with the streams of all of them viewed together. Each card can be given credentials
  (`AUTH USERPASS` or `AUTH JWT`), kept only while the page is open, or made to use
  SeedLink v3.
- Stream list with glob and regular-expression filters, idle streams greyed out, and
  labeled copies of a stream viewable side by side (SeedLink v4, on a server that lists
  them, such as ringserver-nt).
- History loaded first, then live scrolling, with Pause scrolling to pan and zoom.
- Time range, and plot height Auto (fits the screen) or S, M, L, XL; usable on small and
  touch screens.
- Filters for the traces: high-pass, low-pass and band-pass Butterworth presets.
- Connections resume after a lost connection, and connect again at once after the
  computer sleeps or the network comes back, asking only for the time range shown.
  Records dated far ahead of the clock (a station's clock gone wrong) are left out with
  a message.

#### Settings and analysis

- Settings panel: Light, Dark or Device theme; trace colour palettes (Classic, Ink,
  Yellow blue, Viridis) in one colour or in turn; Demean, Detrend, Per-waveform scale,
  Smoothing, Delay and a Readout crosshair.
- Spectrogram strips under all traces or under chosen ones.
- Helicorders in closable tabs beside the Waveforms tab, with set span, line length,
  filter and gain, and a closer look at full resolution: click or drag along the lines,
  then step with ◀ and ▶, with its own filter.
- Predicted P and S arrivals of recent earthquakes on the traces, helicorders and a
  helicorder's closer look, with station coordinates from fdsnws-station and events
  from a GeoJSON feed or fdsnws-event. The distances and magnitudes deciding which
  events are marked at a station can be changed.
- A help panel describing every feature, and keys for the panels, help and tabs (`[`,
  `]`, `?`, arrow keys).

#### Configuration

- Defaults from a `defaults.toml` file beside the page, overridden one parameter at a
  time by the page's URL. Values must be within limits: `depth` 10 s to 24 h,
  `helispan` 10 min to 7 days, `heliline` 1 min to 6 h (at most 1000 lines),
  `eventrefresh` 60 to 86400 seconds.
- The browser keeps the view across reloads. Copy link makes a link to share it, and
  Reset view goes back to the defaults.
- A site's own styling and palettes from an `rtstreamviewer.css` file beside the page.

#### Deployment

- The served page is the `www/` folder alone, so a checkout can be deployed without
  exposing the rest of the repository.
- Publishing a GitHub release deploys `www/` to GitHub Pages, set up to view
  EarthScope's server.

[Unreleased]: https://github.com/SubGroove/rtstreamviewer/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/SubGroove/rtstreamviewer/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/SubGroove/rtstreamviewer/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/SubGroove/rtstreamviewer/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/SubGroove/rtstreamviewer/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/SubGroove/rtstreamviewer/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/SubGroove/rtstreamviewer/releases/tag/v0.1.0
