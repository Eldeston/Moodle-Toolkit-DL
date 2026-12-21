# Changelog

All notable changes to **Moodle-Toolkit-DL** are documented here.

## Versioning Policy
- **Major (`vX.0.0`):** Breaking architecture or CLI/API changes.
- **Minor (`v1.X.0`, e.g., `v1.1.0`):** Support for a newly encountered or discovered Moodle version.
- **Patch (`v1.0.X`, e.g., `v1.0.1`):** New features, improvements, and bug fixes.

## [1.0.7] — 2026-12-21
### Changed
- **No standalone `_Section Summary.md`:** Section and subsection summaries are now solely merged at the top of their `<Section> Index.md` / `<Subsection> Index.md` above the `---` ruler. Embedded files and external links inside summaries are still extracted.
- Existing stale `_Section Summary.md` files next to section/subsection indexes are automatically cleaned up on the next sync.

## [1.0.6] — 2026-12-21
### Fixed
- **DOM ↔ AJAX section summary ID mismatch:** `parseCourseDom()` previously preferred `data-sectionid` (which on Moodle 4.5 can be the section number) over `data-id` (the DB ID returned by `core_courseformat_get_state`), causing `sectionsWithSummary` to drop from `8` → `0` during merge. Now prefers `data-id`, records both IDs, and falls back to `sectionSummariesByNumber`.
- **Uploaded `.html` file resources on `/pluginfile.php/`:** Added `isDirectHtmlFileResource()` in `src/downloader.ts` so genuine `.html`/`.htm` course files (like `W06_Self_Study_Course.html`) are saved instead of being rejected as "unexpected HTML".

## [1.0.5] — 2026-12-21
### Fixed
- **Embedded `mod_resource` downloads ("Expected binary file but received HTML page"):** Moodle serves an HTML wrapper page for files configured as *Embed*, *In frame*, *Pop-up*, or *New window*. Added `extractResourceDownloadUrl()` in `src/downloader.ts` to unwrap same-origin `/pluginfile.php/` URLs (`#resourceobject`, `<object>`, `<embed>`, `<iframe>`, `<source>`, `.resourceworkaround`, `.resourcecontent`) and fetch the actual binary file. Also stops retrying non-login HTML pages that cannot be unwrapped (saves wasted requests) and logs `<title>` + `/pluginfile.php/` link count + debug snapshot on failure.
- **Moodle 4.5 section summary capture:** Added `[data-for="sectioninfo"] .summarytext, [data-for="sectioninfo"] .description` (with closest-section scoping) to `parseCourseDom()` in `src/scanner.ts`. Verified from live logs that Moodle 4.5's `core_courseformat_get_state` omits `summary` (only sends `hassummary`), and all 9 summaries in Course 29 live under `[data-for="sectioninfo"]`.
- **Node 24 `pipeline()` fix:** Stopped passing `undefined` as the 3rd argument to `stream/promises` `pipeline()` when no `AbortSignal` is provided (fixes binary download errors in CLI runs without a signal).
- Added 2 offline tests → **22/22**.

## [1.0.4] — 2026-12-21
### Added
- **Rotating structured run logger (`src/logger.ts`):** writes one JSON Lines log file per CLI run or GUI session under `./logs` (`moodle-archiver-<timestamp>-<label>.log`, git-ignored), keeping **min 1 / default 4** files (configurable via `--log-files <n>` or `MOODLE_LOG_FILES`, `--log-dir` / `MOODLE_LOG_DIR`, `--log-level` / `MOODLE_LOG_LEVEL`, and `--debug`).
- **Explicit fetch & summary diagnostics:** instrumented `client.ts`, `scanner.ts`, and `downloader.ts` to log HTTP requests/redirects/timeouts, login-page redirects, AJAX errors/exceptions, DOM selector hit counts for course/section/subsection summaries, module expansion errors, download retries, and unexpected HTML responses.
- **Debug snapshots:** with `--debug` (`MOODLE_LOG_LEVEL=debug`), saves redacted course HTML and AJAX state JSON snapshots next to the log file for offline troubleshooting of Moodle 4.5 summary parsing.
- **Secret redaction:** URLs, free text, and structured log fields automatically redact `password`, `cookie`, `sesskey`, `token`, `logintoken`, and `MoodleSession`.
- Added offline test for rotation, redaction, and snapshots → **20/20**.

## [1.0.3] — 2026-12-21
### Changed
- **Named Obsidian indexes:** index files are now named after their folder instead of a generic `_Index.md` — `<Course>/<Course> Index.md`, `<Section>/<Section> Index.md`, `<Subsection>/<Subsection> Index.md`, and root `Moodle Archive Index.md`. Unique names make them searchable and distinguishable in Obsidian's quick switcher and tabs. All cross-links updated (still standard GFM links, zero wikilinks).
- Stale legacy `_Index.md` files are removed automatically next to each newly written named index on the next sync.

## [1.0.2] — 2026-12-20
### Security
- **Local GUI request guard (`checkLoopbackRequest`)** against CSRF and DNS rebinding. Previously any website open in the same browser could send a CORS-"simple" `POST` (e.g. `text/plain`) to `127.0.0.1:4310`, sign in via `/api/auth/env`, and trigger `/api/sync` with an arbitrary `outDir`, bypassing the client-side `#confirm-gate`. Now every request must carry a loopback `Host` (`127.0.0.1` / `localhost` / `[::1]` + port), a matching `Origin` and same-origin `Sec-Fetch-Site` when present, and every `POST` must be `application/json` (`403` / `415` otherwise).
- **Write containment for stored paths:** `.moodle-archiver-manifest.json` and `_audit.json` entries with unsafe paths (`..`, absolute, drive letters, backslashes, NUL) are dropped on load (`isSafeRelativePath()`), and `toFsPath()` now throws if a resolved write target falls outside `outDir`.

### Fixed
- An unrelated failing GUI request (e.g. `/api/courses`) no longer resets `syncing` / the `AbortController` mid-sync, which previously disabled **Cancel** and allowed a second concurrent sync.

### Tests & Docs
- Added 2 offline tests (GUI request guard, tampered manifest/audit paths) → **19/19**.
- Updated `README.md`, `docs/ARCHITECTURE.md`, `AGENTS.md`, and the `moodle-archiver` skill (security model, test list, invariants, test counts).

## [1.0.1] — 2026-12-20
### Added
- **Rolling 7-day persistent HTTP request counter** (`.moodle-archiver-requests.json`, git-ignored, zero credentials/cookies/URLs): tracks daily `GET`/`POST`/`total` buckets across CLI & GUI restarts and auto-prunes entries older than 7 days (a personal pacing assumption, since Moodle has no built-in default rate limit).
- Displays `7d: <total>` alongside session counts, Moodle version, and Mobile API status in the GUI header pill and CLI summaries.

## [1.0.0] — 2026-12-20
### Initial Release
- **Session-cookie + internal AJAX engine** (`core_courseformat_get_state`) with Cheerio DOM fallback and recursive `mod_subsection` nesting (works when Mobile Web Services are disabled, e.g., Moodle 4.5.4).
- **Optional Mobile API adapter** (`src/mobile.ts`) for campuses with Web Services enabled.
- **One-shot persistent site probe cache** (`.moodle-archiver-site-cache.json`, public metadata only — no credentials or cookies) plus live `GET`/`POST`/total request counter with Moodle version & Mobile API status.
- **Private `.env` loader** (`.env.example` template; prefers `MOODLE_COOKIES_FILE` over plaintext password; never exposes secrets over `/api/status`).
- **Full content support:** `resource`, `folder`, `assign` (separate `_Assessment Instructions.md` with deadlines and `_Graded Feedback.md` with submitted indicator, grade, and feedback; student's own uploaded submission files excluded), `page`, `url`, `quiz` (reviewable attempts), `book`, `forum`, `lesson`, `workshop`, course/section/subsection summaries, labels, embedded `/pluginfile.php/` assets & external links, and unlinked poll/form notes (`feedback`, `choice`, `survey`, `questionnaire`).
- **Layered naming & order customization** with live sample preview (`site` vs `original`, folder/file order indexing, padding, course prefix, custom templates, and `--clean-names` copy-paste noise cleaner).
- **Obsidian-ready standard GFM `_Index.md` hierarchy** (root, course, section, subsection — summary merged at top, `---` ruler, assessments/deadlines table, outline below; zero `[[wikilinks]]`).
- **Per-course `_audit.json`** mapping + root `.moodle-archiver-manifest.json` for resilient incremental syncs.
- **Safety guards:** streaming atomic `.part` downloads, 3-minute download timeout, expired-session/login-page HTML guard, MIME extension sniffing, invisible Unicode & double-extension cleanup, `draftfile.php` warnings, and `429`/`403`/`401`/`503` rate-limit/WAF detection with `Retry-After` backoff and circuit-breaker alert.
- **Full CLI ↔ Local Web GUI parity** (loopback-only `127.0.0.1:4310`, single confirmation gate per browser session, collapsible side Console Dashboard, tooltips & Quick Guide, `--only`/`--skip`/`--match`/`--exclude`/`--fast`/`--force`).
- **Fail-closed live-site confirmation gates & liability disclaimers** across `README.md`, `LICENSE` (MIT), CLI, and GUI.
- **Stock Git submodules** (`.gitmodules` only; zero runtime dependency or bundled upstream code).
- **16/16 offline automated tests** (`node:test`).
