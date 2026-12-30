# Working on rtstreamviewer

Read [DESIGN.md](DESIGN.md) first. It describes the design, the protocols and formats
followed, and why things are done the way they are. [README.md](README.md) is the
user-facing documentation.

## Code

- Plain JavaScript ES modules and HTML: no build step, no dependencies (runtime or
  development), no frameworks. Target current browsers.
- `www/` holds exactly what is served; nothing else goes there. Tests, tools and notes
  live outside it.
- `www/lib/` modules know nothing of the page's controls and import each other
  relatively. Only `www/index.html` and `www/viewer.js` touch the page.
- A new `www/lib/` module must be added to the import map's module list in
  `www/index.html` (see DESIGN.md, "Caching"); a module the worker imports must also
  take the version query as `www/lib/worker.js` does.
- `www/lib/traveltime.js` is generated: change `tools/make-traveltimes.py` and
  regenerate, don't edit it.
- The page loads nothing from other sites unless the user turns on **Phase arrivals** or
  chooses another station service, so it keeps working on networks without internet
  access.
- It must stay usable on phones and touch screens as well as large displays.
- Before finishing a change, run `node --test` (Node 24 or later). For drawing
  changes, also check `test/bench.html` and the page itself in a browser.

## Compatibility

- Don't break compatibility with SeedLink servers: v3 and v4 over WebSocket, as served
  by [ringserver](https://github.com/EarthScope/ringserver) and ringserver-nt, and
  miniSEED 2 and 3 as libmseed reads them (`test/data/reference.jsonl`).
- Where a specification is silent or servers disagree with it, follow what the servers
  in use actually do, and note it in DESIGN.md.
- URL parameters and `defaults.toml` keys are user-facing: keep existing links and
  files working.
- ringserver-nt embeds a copy of `www/`, every file of it, updated by its
  `tools/update-streamviewer.sh`. A file with an extension new to `www/` may need a
  content type in its `build.rs`.

## Documentation

- Keep DESIGN.md current when behavior changes. Write it for future readers, and link
  to public sources, not local paths.
- Keep README.md current for anything a user or operator would see: controls, URL
  parameters, `defaults.toml`, hosting.
- For a meaningful change (one a user, operator or developer would notice), add a
  line under `[Unreleased]` in `CHANGELOG.md`, in the matching
  [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) group. Skip internal
  refactors, test-only changes and typo fixes.

## Commits

- After each change, provide a concise commit message: a short summary line, and a
  body when the reason is not obvious.
- Never commit, push or open a pull request without explicit permission for that
  action.

## Exceptions for development sessions

For rapid development sessions in feature branches, those not named "main" or
"develop", these exceptions apply:

- automatically commit each change
- do NOT add each change to the change log (it will be summarized on merge)
- Never add files that are in .gitignore
