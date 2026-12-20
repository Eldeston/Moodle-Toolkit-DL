# Changelog

All notable changes to **Moodle-Toolkit-DL** are documented here.

## Versioning Policy
- **Major (`vX.0.0`):** Breaking architecture or CLI/API changes.
- **Minor (`v1.X.0`, e.g., `v1.1.0`):** Support for a newly encountered or discovered Moodle version.
- **Patch (`v1.0.X`, e.g., `v1.0.1`):** New features, improvements, and bug fixes.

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
