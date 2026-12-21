# Architecture & Technical Reference

Technical overview of **Moodle Archiver** (`src/`), its security/safety model, local GUI server API, and offline test suite.

> [!WARNING]
> All live Moodle requests require explicit user confirmation (interactive CLI prompt / `--yes` flag, and the per-session GUI confirmation modal). Automated tests must never contact a real Moodle website.

---

## High-Level Data Flow

```mermaid
flowchart LR
    A["CLI / Local Web GUI"] --> B["Confirmation Gate"]
    B --> C["MoodleClient (CookieJar + AJAX)"]
    C --> D["scanCourse (AJAX primary + DOM fallback)"]
    D --> E["Naming Pipeline (layered rules + cleaner)"]
    E --> F["syncCourses (dry-run OR streaming .part writer)"]
    F --> G["Manifest (.moodle-archiver-manifest.json) + Per-Course _audit.json"]
    F --> H["Obsidian Index Generator (GFM links only)"]
```

---

## Module Map (`src/`)

| File | Responsibility |
| --- | --- |
| [types.ts](../src/types.ts) | Shared TypeScript interfaces (`SiteProbe`, `CourseSummary`, `CourseSectionNode`, `ArchiveItem`, `NotedFormItem`, `NamingSettings`, `CleanupSettings`, `ContentFilters`, `SyncOptions`, `SyncSummary`, `ArchiveManifest`). |
| [env.ts](../src/env.ts) | Zero-dependency `.env` parser & loader (`loadEnvFile`, `parseEnvContent`, `readEnvConfig`). Never overrides already-set `process.env` vars and never logs secret values. |
| [logger.ts](../src/logger.ts) | Rotating JSONL run logger (`createRunLogger`, `rotateLogs`, `redactUrl`, `redactText`). Keeps min 1 / default 4 log files, redacts passwords/cookies/sesskeys/tokens, and saves redacted HTML/JSON snapshots at `debug` level. |
| [paths.ts](../src/paths.ts) | Windows-safe sanitization (`cleanLabel` strips HTML & invisible/zero-width Unicode, `sanitizeSegment` handles reserved device names/chars/dots/truncation), collision avoidance (`ensureUniqueRelativePath`), `isPathInside` traversal guard, and `\\?\` extended-length path helper. |
| [naming.ts](../src/naming.ts) | Single layered naming pipeline (`resolveNamingSettings`, `cleanHumanErrorNoise`, `formatFolderSegment`, `formatLayeredFileName`, `buildNamingPreview`). Handles `site` vs `original`, folder/file order indexing, padding, course prefix, custom templates, double-extension collapse, and messy-filename preview. |
| [html.ts](../src/html.ts) | Turndown HTML→Markdown converter, dynamic attribute normalizer (`normalizeMoodleHtmlForHash`), standalone HTML snapshot renderer, safe `http(s)` URL validator, and `.url`/`.html` link export builder. |
| [cookies.ts](../src/cookies.ts) | In-memory `CookieJar` supporting `Set-Cookie` headers, Netscape `Cookies.txt` (`#HttpOnly_` aware), and raw `Cookie` headers with domain/path/expiry filtering. |
| [client.ts](../src/client.ts) | `MoodleClient` using Node 24 native `fetch`: manual redirect tracking (persists `Set-Cookie` and strips body headers across chained 301/302/303 hops), `probe()`, `loginWithPassword()`, `checkSession()`, `callAjax()`, `listCourses()`, and `detectAccessWarning()` (`429`/`403`/`401`/`503`/WAF/CAPTCHA). |
| [mobile.ts](../src/mobile.ts) | Optional `MoodleMobileApiClient` adapter for sites with `enablewebservices=1` and `enablemobilewebservice=1`. |
| [scanner.ts](../src/scanner.ts) | Layered scanner: `parseAjaxCourseState()` (`core_courseformat_get_state` + recursive `mod_subsection`), `parseCourseDom()` (summaries, labels, fallback discovery), `parseAssignmentHtml()` (splits instructions+deadlines from graded feedback+grade+submitted indicator, excludes student submission files), `extractEmbeddedAssets()` (inline `/pluginfile.php/`, video/file embeds, `draftfile.php` warning), bounded 3-worker activity expansion (`folder`, `page`, `url`, `quiz`, `book`, `forum`, `lesson`, `workshop`), and unlinked `notedForms` (`feedback`, `choice`, `survey`, `questionnaire`). |
| [manifest.ts](../src/manifest.ts) | Atomic `.tmp` → rename persistence for root `.moodle-archiver-manifest.json` and per-course `<Course>/_audit.json`. Entries with unsafe stored paths (`..`, absolute, drive letters, backslashes) are dropped on load via `isSafeRelativePath()`. |
| [obsidian.ts](../src/obsidian.ts) | Pure generator for clean, scannable standard GFM `<Folder> Index.md` files at root, course, section, and subsection levels (breadcrumb navigation + direct Moodle links + summary or `[!NOTE]` empty-descriptor callout + compact 5-column deadlines table + Sections overview + grouped section categories). Zero wikilinks. |
| [cleanup.ts](../src/cleanup.ts) | 100% offline local archive cleanup engine (`cleanExistingArchive`, `describeCleanupRisks`) supporting Markdown body/heading cleanup, glued-prefix renames with index link rewriting, and per-course duplicate detection/deduplication. |
| [zip.ts](../src/zip.ts) | Zero-dependency streaming ZIP packager (`streamCleanZipArchive`, `createCleanZipFile`, `formatZipFilename`, `sanitizeMarkdownForSharing`). Excludes `_audit.json`, manifests, caches, settings, `.obsidian/`, and supports an `excludePersonal` share-safe mode that strips grades/submission dates/feedback/quiz attempts while keeping deadlines. |
| [downloader.ts](../src/downloader.ts) | `syncCourses()` engine: dry-run reporting, `selectedKeys` filtering, streaming `.part` atomic file writes (3-minute timeout), login-page HTML guard, MIME extension sniffing, `Retry-After` backoff on `429`, repeated-block alert after 3 hits, `_audit.json` hydration/writes, and post-sync `<Folder> Index.md` generation. |
| [server.ts](../src/server.ts) | Local HTTP + SSE server strictly bound to `127.0.0.1`. Every request passes `checkLoopbackRequest()` (Host allow-list, Origin / `Sec-Fetch-Site` check, JSON-only `POST`). Maintains a 400-entry structured console log ring buffer streamed over SSE. |
| [cli.ts](../src/cli.ts) | CLI entry point with fail-closed `requireLiveSiteConfirmation()` gate before `probe`, `courses`, `dry-run`, `sync`, and `gui`. Hidden password prompt when using `--login`. |
| [gui/index.html](../src/gui/index.html) | Zero-CDN dark dashboard with full-screen `#confirm-gate` modal, live warning banner, site probe, tabbed auth, course picker, layered naming + live sample preview, filterable/checkable dry-run table, SSE progress bar, and collapsible side Console Dashboard. |

---

## Local GUI HTTP / SSE API (`src/server.ts`)

| Method & Path | Purpose |
| --- | --- |
| `GET /` | Serves the single-page dashboard HTML (guarded client-side by `#confirm-gate`). |
| `GET /api/status` | Safe server status (`baseUrl`, `outDir`, `probe`, `authenticated`, `hasEnvCredentials`, `naming`, `filters`, `cleanup`, `namingPreview`). Never exposes passwords or cookie values. |
| `GET /api/logs` | Returns the in-memory structured console log buffer. |
| `POST /api/logs/clear` | Clears the console log buffer. |
| `POST /api/probe` | Probes a Moodle URL (public config + `/UPGRADING.md`). |
| `POST /api/auth/login` | Performs form login into the in-memory `CookieJar`. |
| `POST /api/auth/cookies` | Imports Netscape `Cookies.txt` text or raw `Cookie` header into memory and verifies session. |
| `POST /api/auth/env` | Signs in using private `.env` credentials/cookies (server-side only). |
| `POST /api/auth/logout` | Clears in-memory session, client, and cached courses/scans. |
| `GET /api/courses` | Lists enrolled courses via AJAX with DOM fallback. |
| `POST /api/naming/preview` | Updates layered `naming` / `filters` / `cleanup` settings, persists them to `.moodle-archiver-settings.json`, and returns live sample paths. |
| `POST /api/dry-run` | Scans selected courses read-only and returns report + item preview list. |
| `POST /api/sync` | Downloads selected items (`selectedKeys`) into `outDir`, writes `_audit.json` and `<Folder> Index.md` files. |
| `POST /api/sync/cancel` | Aborts the active `AbortController` cleanly (partial manifest/audit preserved). |
| `GET /api/sync/events` | SSE stream emitting `ready`, `console`, `scan`, `progress`, and `done`. |
| `GET /api/archive` | Reads manifest summary (enforces `isPathInside` containment). |
| `POST /api/archive/zip` | Streams a clean `.zip` package of `outDir` (excludes `_audit.json`, manifests, caches, settings, and `.obsidian/`). |
| `POST /api/archive/cleanup` | Runs configured formatting & cleanup rules offline against existing archived files in `outDir` (0 Moodle requests; supports `dryRun` preview). |
| `POST /api/archive/purge` | Deletes pulled course folders, `_audit.json`, `Moodle Archive Index.md`, and `.moodle-archiver-manifest.json` while preserving site probe cache, 7-day request history, saved settings, and `.obsidian/`. |

---

## Security Model

- **Loopback-only GUI:** Bound strictly to `127.0.0.1` (never `0.0.0.0`).
- **Anti-CSRF / anti-DNS-rebinding request guard (`checkLoopbackRequest`):** Binding to loopback alone does not stop other websites in the same browser from sending requests to `127.0.0.1`. Every request is therefore checked before routing:
  - `Host` must be `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` → otherwise `403` (blocks DNS rebinding).
  - `Origin`, when present, must be `http://` + one of those authorities (`null` and foreign origins → `403`).
  - `Sec-Fetch-Site`, when present, must be `same-origin` or `none` → otherwise `403`.
  - Every `POST` must declare `Content-Type: application/json` → otherwise `415`. This forces a CORS preflight for cross-origin callers, which the server never approves (no CORS headers are ever sent).
  - This makes the GUI's `#confirm-gate` impossible to bypass from a third-party page (e.g. a hidden form calling `/api/auth/env` then `/api/sync` with an arbitrary `outDir`).
- **Sync state isolation:** The global error handler never resets `syncing` / the `AbortController`; only `/api/sync` clears them in its own `finally`, so an unrelated failing request cannot orphan a running sync or allow a second concurrent one.
- **No secret persistence:** Interactive/GUI logins stay strictly in memory. `.env`, `Cookies.txt`, `.moodle-archiver-manifest.json`, and `/courses` are git-ignored.
- **No XSS in GUI:** All dynamic table/log/preview rendering uses `textContent` / `createTextNode`.
- **Safe exports:** `.url` / redirect exports allow only `http:` and `https:` protocols. Same-origin guards prevent cross-origin traversal on forum/lesson/pluginfile links.
- **Path-traversal protection:** Every path segment is sanitized, reserved Windows device names are prefixed, and server archive reads verify containment with `isPathInside()`. Stored manifest / `_audit.json` paths are validated on load (`isSafeRelativePath()`), and `toFsPath()` throws if any resolved write target would land outside `outDir` (defense in depth against tampered state files).
- **Fail-closed live confirmation:** Both CLI and GUI block execution until explicitly confirmed.

---

## Offline Test Coverage (`test/core.test.ts`)

40 automated tests (run via `pnpm test`, 100% offline):
1. Path sanitization (HTML tags, reserved names, invalid chars, trailing dots, extension-preserving truncation)
2. Case-insensitive collision avoidance & path traversal guard
3. HTML→Markdown conversion, stable hash normalization, and unsafe URL blocking
4. Netscape `Cookies.txt`, raw `Cookie` header, and `Set-Cookie` parsing
5. `parseAjaxCourseState` recursive `mod_subsection` nesting & visibility filtering
6. `parseCourseDom` section summaries, labels, and modules
7. Dry-run disk-safety, incremental skip, per-course `_audit.json` creation, and standalone recovery
8. Loopback GUI server serving HTML, `/api/status`, `/api/archive`, and `/api/logs`
9. `.env` parser & typed config reader
10. Layered naming pipeline & `cleanHumanErrorNoise`
11. `/api/naming/preview` live endpoint
12. Safety guards (invisible Unicode, double extensions, MIME sniffing, login HTML guard, embeds, `draftfile.php`)
13. `parseAssignmentHtml` (deadlines, instructions/feedback split, grade, submitted indicator, student submission exclusion)
14. Obsidian `<Folder> Index.md` hierarchy (summary + `---` ruler, assessments/deadlines table, unlinked form notes, zero wikilinks)
15. `detectAccessWarning` (`429` + `Retry-After`, `403` WAF/CAPTCHA, `401`, `503` maintenance)
16. One-shot cached `probe()` and accurate `GET`/`POST` request counter (local loopback mock)
17. Rolling 7-day request history accumulation & pruning (no secrets persisted)
18. GUI request guard: foreign `Host` (DNS rebinding), cross-origin / `null` `Origin`, cross-site `Sec-Fetch-Site`, and non-JSON `POST` rejected; legit `127.0.0.1` / `localhost` requests allowed
19. Tampered manifest / `_audit.json` paths dropped on load and `toFsPath()` refuses writes outside `outDir`
20. Rotating file logger (min 1, default 4), secret redaction in URLs/text/objects, and debug snapshot saving
21. Embedded `mod_resource` HTML wrapper unwrapping + loopback binary PDF download
22. Moodle 4.5 `[data-for="sectioninfo"]` summary parsing, `data-id` vs `data-sectionid` merging, and direct `/pluginfile.php/*.html` file resources
23. Dotted/dated Moodle titles (`.2026`, `Node.js`) preserving real server extensions without truncation
24. Inline `mod_folder` extraction and `skipKnownModules` incremental scan optimization (0 redundant `/mod/` requests)
25. Logger `cookieNames` preservation + automatic cleanup of legacy `_Index.md`, `_Course Summary.md`, and `_Section Summary.md`
26. Enhanced noise cleaning (colon/dot/underscore tidying on docs & folders, snake_case protection for code/data files, word-boundary label titles, readable URL labels)
27. Auto-saved customization preferences (`.moodle-archiver-settings.json`, zero secrets) restored across GUI restarts
28. Format-change comparison, in-place local rename/upgrade (0 re-downloads), legacy file purge, verified byte-identical `(2)` duplicate purge, and preservation of distinct/user files
29. Empty descriptor `[!NOTE]` callouts, no leading underscores on content files, stale renamed `* Index.md` orphan purge, empty boilerplate forum omission, and `Week:5` colon cleaning
30. Clean ZIP archive packaging (`createCleanZipFile` + GUI `POST /api/archive/zip`), verifying audit/tool metadata exclusion and valid ZIP structure
31. Explicit `item.saved`, `item.updated`, and `item.format-upgraded` logging for inline documents/notes + Moodle section URL links
32. Date-aware ZIP naming schema (`formatZipFilename`) and `excludePersonal` share-safe mode (strips grades/submission dates/feedback/quiz attempts while keeping deadlines and preserving local files)
33. Obsidian Graph View link encoding (`encodeURI` round-trip through `decodeURI` for `&`/`,`), `withMoodleSourceLink()`, and deduplicated forum discussion headings/authors
