# Moodle Workspace — Root Agent Notes

## Workspace Architecture
This root directory (`C:\Users\fremf\OneDrive\Desktop\Moodle-DL`) hosts the **standalone Node.js / TypeScript Moodle Archiver** (CLI + local web GUI). The three upstream open-source repositories live under `modules/` as reference modules:

```text
.
├── AGENTS.md                        # Root AI workflow & workspace rules (this file)
├── .agents/skills/
│   ├── moodle-archiver/SKILL.md     # Primary skill for the Node.js/TS CLI & GUI
│   └── moodle-course-sync/SKILL.md  # Legacy skill for Mobile-API sites (modules/moodle-dl)
├── package.json / tsconfig.json     # Node.js >=22 + TypeScript + pnpm
├── pnpm-workspace.yaml              # Allows esbuild build script for tsx
├── src/                             # Core TS library, CLI, HTTP/SSE server & GUI HTML
│   ├── index.ts, cli.ts, server.ts, gui/index.html
│   ├── core/                        # types.ts, paths.ts, env.ts, logger.ts
│   ├── moodle/                      # cookies.ts, client.ts, mobile.ts, html.ts, scanner.ts, moodle-zip.ts
│   └── archive/                     # naming.ts, obsidian.ts, manifest.ts, profiles.ts, downloader.ts, cleanup.ts, zip.ts
├── docs/ARCHITECTURE.md             # Technical architecture & security reference
├── test/core.test.ts                # Native node:test suite
├── .venv/                           # Python 3.13 venv (editable pointer -> modules/moodle-dl)
├── courses/                         # Git-ignored target folder for downloaded courses
└── modules/
    ├── moodle-dl/                   # C0D3D3V/Moodle-DL (GPL-3.0, Python) — local fixes applied
    ├── moodle-buddy/                # marcelreppi/moodle-buddy (AGPL-3.0, TypeScript extension)
    └── download-all-files/          # BBBaden-Moodle-userscripts/Download-All-Files (MIT, JS userscript)
```

> **License & attribution:** Adapt with proper attribution (never copy without honoring terms). Reference licenses: `moodle-dl` (**GPL-3.0**), `moodle-buddy` (**AGPL-3.0**), `download-all-files` (**MIT**). Root code is clean-room TypeScript (**MIT**).
> **Submodule note:** `modules/*` are stock Git submodules defined in `.gitmodules` (zero runtime dependency on them; not bundled in the npm package).

## Target Moodle 4.5+ Findings (Mobile Web Services Disabled)
- Tested configuration pattern: **Moodle 4.5.4** (includes `mod_subsection`), standard username/password login (`typeoflogin: 1`)
- **Blocker for Mobile API (`moodle-dl`):** `enablewebservices: 0`, `enablemobilewebservice: 0` (`/login/token.php` returns `enablewsdescription`).
- **Solution implemented in `src/`:** Session-cookie auth + Moodle's internal AJAX endpoint (`/lib/ajax/service.php?sesskey=...&info=core_courseformat_get_state`) + Cheerio DOM fallback.

## Toolchain & Commands
- `node`: `v24.21.0`, `pnpm`: `12.28.0` (on Windows, install/modify packages with `BypassSandbox: true`).
- Verify changes with: `pnpm run typecheck`, `pnpm test`, `pnpm run build`.
- Run CLI: `pnpm run dev -- <probe|courses|dry-run|sync|gui> ...`
- Run GUI: `pnpm run gui` (strictly bound to `127.0.0.1:4310`).

## Mandatory Safety Rule — Live Moodle Sites
- **Never send live HTTP requests to a real Moodle website** (including `probe`, `login`, `courses`, `dry-run`, or `sync`) without **explicitly warning the user first** and getting confirmation.
- Keep the **fail-closed confirmation gates** intact: live CLI commands (`probe`, `courses`, `dry-run`, `sync`) require interactive `yes` (or `--yes` in non-interactive shells); the GUI sends zero requests on startup and gates entry once via `#confirm-gate` per browser session.
- Keep all automated tests (`pnpm test`) **100% offline** using synthetic fixtures and local loopback servers.
- Always remind the user that even a full `dry-run` makes HTTP requests to activity pages (use `--fast` for a 2-request-per-course check) and recommend polite concurrency (`3–5`).

## Design & Environment Invariants
- **Obsidian indexes (`<Folder> Index.md`, root `Moodle Archive Index.md`):** Use **standard GitHub Flavored Markdown links only** (`[Title](encoded/relative/path.ext)`) — **zero `[[wikilinks]]`**. Merge course/section/subsection summary at the top, separated from the outline by `---`.
- **Assignments (`assign`):** Separate `Assessment Instructions.md` (with deadlines) and `Graded Feedback.md` (with submitted indicator, grade, and feedback) — no leading underscores on exported content files. **Exclude student's own uploaded submission files**; keep `Brief/` and `Feedback/`.
- **Form / poll modules (`feedback`, `choice`, `survey`, `questionnaire`):** Note them **unlinked** in `<Folder> Index.md` without fetching or downloading them.
- **Safety & secrets:** Never expose passwords or cookie values over `/api/status`; keep `.env`, `.env.*`, `Cookies*.txt`, `.moodle-archiver-profiles.json`, `courses/`, `.audits/`, `logs/`, `moodle-archiver-*.log`, `.moodle-archiver-manifest.json`, `.moodle-archiver-settings.json`, and `_audit.json` private and git-ignored. Always redact live `sesskey` tokens (`[A-Za-z0-9_-]+`) via `redactMoodleSesskey()` before saving raw HTML snapshots.
- **GUI request guard:** Keep `checkLoopbackRequest()` in `src/server.ts` running before every route (Host allow-list, Origin / `Sec-Fetch-Site` check, `application/json`-only `POST`). Never add CORS headers, and any new GUI `fetch` must send `Content-Type: application/json`.
- **Sync state:** Never reset `state.syncing` / `abortController` in the shared error handler; only `/api/sync`'s own `finally` may clear them.
- **Write containment:** All disk writes go through `toFsPath()` (throws outside `outDir`); stored manifest / `_audit.json` paths are filtered by `isSafeRelativePath()` on load.
- **Moodle dates & zero-extra-download re-sync:** Extract `moodleDate` strictly from already-fetched sources (course DOM `.resourcelinkdetails`/`.activity-info`, expanded page `.modified`/`<time datetime>`/`.activity-dates`, HTTP `Last-Modified`, or existing manifest/`_audit.json` `lastModified`). Render ` · *<Date>*` in `<Section> Index.md` and ` · *Updated <Date>*` via `withMoodleSourceLink()` on Markdown exports, keep `cleanExistingArchive()` index link rewrites preserving ` · *<Date>*`, and never re-download archived binary files just to backfill metadata.
- **Dedupe-aware request optimization & metadata:** `tryRehydrateKnownModule()` (`skipKnownModules`) must verify `entry.duplicateOf` on disk when `dedupeFiles` is enabled so deduplicated static modules are not re-fetched; `syncCourses()` must preserve `fileSha1` and `moodleDate` across `skipped`/`migrated` audit entries, reuse same-URL files locally with 0 GETs, and record `duplicates` + `suppressedLabels` in per-course `_audit.json`.
- **Stream listener hygiene:** Whenever awaiting `'drain'` or `'finish'` on a `Writable` / `http.ServerResponse` (e.g. `src/zip.ts`), always detach all paired `'drain'`, `'error'`, and `'close'` listeners via `stream.off(...)` once settled to prevent `MaxListenersExceededWarning` leaks.
- **Centralized `.audits/` & offline raw-HTML replay:** Store all tool metadata (`manifest.json`, `site-cache.json`, `requests.json`, `settings.json`, `courses/<Course>.audit.json`) and sesskey-redacted Moodle HTML snapshots (`raw-html/course-<id>/`) inside `<outDir>/.audits/` (transparent legacy root/`_audit.json` fallback + auto-migration). Use `scanCourseFromRawHtml()` / `pnpm run dev -- cleanup --out <dir>` to iterate on HTML→Markdown parser fixes **100% offline (0 Moodle requests)** instead of re-syncing.
- **Renamed course cleanup & CLI preference hydration:** When a course's target folder changes (e.g. short alias or naming schema change), `syncCourses()` must purge superseded files, old `<Folder> Index.md`, legacy `_audit.json`, and empty previous directories in `previousFolders` (including under `--force`). Any new `NamingSettings` or `CleanupSettings` field added to `SavedPreferences` must be hydrated in **both** `src/server.ts` and `src/cli.ts` (`cleanup`, `dry-run`, `sync`).
- **Real-world Moodle / Word HTML→Markdown invariants (`src/moodle/html.ts`, `src/archive/naming.ts`):** Unwrap 1-column layout `<table>` boxes (Word shaded code/callout boxes) and tables containing `<pre>` blocks rather than turning them into 1-column Markdown tables; convert real multi-column `<table>` / `MsoTableGrid` elements to GFM tables and never let `isCodeLikeLine()` match GFM table rows (`| ... |`); recognize Word `<p class="Code">` and `<p class="CodeBlock">` classes (converting inner `<br>` to `\n` before `.text()`), unwrap `<strong>`/`<em>` inside `<code>`, self-heal bare ` ``` ` fences around pure GFM tables, strip accidental `4+` leading spaces on standalone non-code prose lines, and trim dangling trailing prepositions/articles (`for`, `of`, `and`, `the`, etc.) in `trimStemAtWordBoundary()`.
- **Least-request Bulk-ZIP sync & real Moodle ZIP quirks (`src/moodle/moodle-zip.ts`, `src/moodle/scanner.ts`, `src/archive/downloader.ts`):** Enforce the 4-tier least-request priority: (1) local reuse / unchanged skip (0 req) → (2) Course Bulk ZIP (`downloadcontent.php`, gated on first sync / `--force` / `>= 3` new static modules) → (3) Folder Bulk ZIP (`download_folder.php?id=<cmid>`, gated on `>= 2` pending files per `mod_folder`, deduplicated across concurrent workers) → (4) polite individual GET fallback. Real Moodle `downloadcontent.php` ZIPs name folders `<Type>_<Title>_.<contextid>/` (dot before ID, `contextid` not `cmid`) and truncate at 32 chars (`SHORT_NAME_LENGTH`) — match via `cmid`/`contextid` → exact title → untruncated inner filename stem → unambiguous 32-char prefix (never guess on ambiguous prefixes); preserve `zipMatch.filename` extensions on extensionless `mod_resource` titles; always pass `.${link.ext}` (with leading dot) from `buildLinkExport()` into `formatLayeredFileName()`.
- **Per-run telemetry & offline ZIP inventory (`src/archive/manifest.ts`, `src/moodle/scanner.ts`):** Record per-run deltas (`get`, `post`, `total`, `courseZipsUsed`, `folderZipsUsed`, `zipExtracted`, `zipMissed`) in `.audits/requests.json` (`runs[]`, last 30 runs, zero secrets/URLs) and save lightweight `zip-inventory.json` in `.audits/raw-html/course-<id>/` so Bulk-ZIP misses can be diagnosed 100% offline.
- **Profile deduplication, shared parent settings & Safe Defaults (`src/archive/profiles.ts`, `src/archive/naming.ts`, `src/cli.ts`):** `upsertProfile()` must deduplicate by normalized `baseUrl` when no explicit `id` is provided (and GUI must clear `editingProfileId` after save); CLI `cleanup` must fall back to `path.dirname(args.outDir)` for shared parent vault `settings.json`; keep `getSafeDefaultSettings()` and GUI **Reset to Safe Defaults** aligned on zero-loss naming/cleanup (`verbosity: 'full'`, read-only duplicate badges, no destructive dedupe/rewrites) + lowest-request sync (`skipKnownModules: true`, `useCourseZip: true`, `concurrency: 3`, `force: false`).
- **Toolchain gotchas:**
  - `pnpm` v12 reads `allowBuilds` from `pnpm-workspace.yaml` (not `package.json`'s `pnpm.onlyBuiltDependencies`).
  - Keep VS Code `.venv` terminal auto-activation disabled (`python.terminal.activateEnvironment: false` in `.vscode/settings.json`).
  - On Windows PowerShell 5.1, prefer short scratch `.mjs`/`.py` scripts in `<artifactDir>/scratch/` over complex double-quoted `node -e "..."` / `python -c "..."` one-liners containing backticks or regexes.

## Versioning Policy
- Current release: **`v1.1.0`** — **The Swartz System** (see [CHANGELOG.md](CHANGELOG.md)).
- Bump **minor** (`v1.x.0`, e.g., `v1.1.0`) when adding support for a newly discovered Moodle version.
- Bump **patch** (`v1.0.x`, e.g., `v1.0.1`) for new features, improvements, or bug fixes.

## Documentation & Verification
- User guide & strong live-site warnings: [README.md](README.md)
- Technical architecture, API routes & security model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Always run offline verification after edits: `pnpm run typecheck`, `pnpm test` (56/56), `pnpm run build`.

## Next Roadmap Ideas
- [ ] Run first live `dry-run --fast`, full `dry-run`, and `sync` against enrolled courses (with explicit user confirmation first)
- [ ] Add optional `yt-dlp` hook for embedded external video streams (if `yt-dlp` / `ffmpeg` are installed)
- [ ] Add browser-session / Playwright SSO helper if a campus requires SSO/MFA
- [x] Convert `modules/*` to real `.gitmodules` (kept clean & stock)
- [x] Harden local GUI against CSRF / DNS rebinding and tampered manifest paths (`v1.0.2`)
- [x] Fix course / section / subsection summary (description) capture in the named index files (Moodle 4.5 `[data-for="sectioninfo"]` selector added in `v1.0.5`)
- [ ] Split `src/scanner.ts` (~1.9k lines) into per-activity modules
- [x] Reserve the sync slot before `/api/sync`'s scan phase (`v1.0.8`)
- Never commit or share `.env`, `.env.*`, `config.json`, `Cookies*.txt`, `.moodle-archiver-profiles.json`, `.audits/`, session tokens, `.moodle-archiver-manifest.json`, `_audit.json`, or course credentials.
