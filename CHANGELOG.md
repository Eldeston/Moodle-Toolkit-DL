# Changelog

All notable changes to **Moodle-Toolkit-DL** are documented here.

## Versioning Policy
- **Major (`vX.0.0`):** Breaking architecture or CLI/API changes.
- **Minor (`v1.X.0`, e.g., `v1.1.0`):** Support for a newly encountered or discovered Moodle version.
- **Patch (`v1.0.X`, e.g., `v1.0.1`):** New features, improvements, and bug fixes.

## [1.1.0] — 2026-12-23
### Major Release — **The Swartz System**
Official naming (**The Swartz System** — a student-first Moodle learning-materials organizer), modular folder architecture, Safe Defaults, and full documentation overhaul:
- **Modular `src/` organization:** Grouped sibling modules cleanly into `src/core/` (`types`, `paths`, `env`, `logger`), `src/moodle/` (`cookies`, `client`, `mobile`, `html`, `scanner`, `moodle-zip`), and `src/archive/` (`naming`, `obsidian`, `manifest`, `profiles`, `downloader`, `cleanup`, `zip`) while keeping `src/index.ts`, `src/cli.ts`, and `src/server.ts` 100% backwards-compatible.
- **Reset to Safe Defaults (`getSafeDefaultSettings()` & GUI button):** One-click reset to zero-loss, lowest-request defaults (`verbosity: 'full'`, read-only duplicate badges, no destructive dedupe/rewrites, `skipKnownModules: true`, `Bulk ZIP: true`, polite `concurrency: 3`, `force: false`).
- **Sophisticated Documentation Overhaul:** Rewrote `README.md` and `docs/ARCHITECTURE.md` with architecture diagrams, least-request pipeline breakdown, multi-site isolation, `.audits/` offline replay guide, and security invariants.
- Added offline test #56 verifying `getSafeDefaultSettings()` → **56/56**.

## [1.0.25] — 2026-12-23
### Added & Fixed
- **Full Moodle 32-char Course Bulk-ZIP Matching & `mod_url` Extraction (`src/moodle-zip.ts`, `src/scanner.ts`, `src/downloader.ts`):**
  - `findModuleInMoodleZip()` now matches Moodle's 32-character truncated ZIP folder names (`SHORT_NAME_LENGTH`) via prefix + untruncated inner filename stem matching, eliminating fallback GETs on long resource titles.
  - Extracts `mod_url` external links directly from `URL_<Title>_.<id>/index.html` inside the Course Bulk ZIP (0 `/mod/url/view.php` GETs).
  - Saves lightweight `.audits/raw-html/course-<id>/zip-inventory.json` (entry paths & sizes only) and records `zipExtracted` + `zipMissed` counters in `SyncSummary` and `.audits/requests.json` (`runs[]`) so ZIP hit rates can be inspected 100% offline.
- **Duplicate Site Profile Prevention (`src/profiles.ts`, `src/gui/index.html`):**
  - `upsertProfile()` now deduplicates by normalized `baseUrl` when saving a profile without an explicit `id`, and the GUI resets `editingProfileId` after saving so editing a site never creates duplicate entries.

## [1.0.24] — 2026-12-23
### Added
- **Smart Incremental Threshold for Course Bulk ZIP (`src/scanner.ts`, `src/downloader.ts`):**
  - Course Bulk ZIP (`downloadcontent.php`) now triggers on first sync, `--force`, or when **`>= 3`** static modules/files are new or missing — automatically skipping full course ZIP downloads during routine incremental syncs with 0–2 new items.
- **Per-Sync Request Telemetry (`src/manifest.ts`, `src/downloader.ts`, `src/server.ts`, `src/cli.ts`):**
  - Records each individual run's exact request delta (`get`, `post`, `total`), `courseZipsUsed`, `folderZipsUsed`, `force`, `skipKnown`, and `bulkZip` inside `.audits/requests.json` (`runs[]`, last 30 runs, zero secrets/URLs) and prints per-run totals in CLI & GUI console logs for reliable performance comparisons.
- Added offline test #55 → **55/55**.

## [1.0.23] — 2026-12-23
### Added
- **Least-Request Folder Bulk-ZIP Support (`src/moodle-zip.ts`, `src/client.ts`, `src/downloader.ts`):**
  - Automatically chooses the **least-request path** for every file in priority order: (1) local reuse / unchanged skip (0 requests) → (2) Course Bulk ZIP (`downloadcontent.php`, 1 request/course) → (3) Folder Bulk ZIP (`/mod/folder/download_folder.php?id=<cmid>`, 1 request/folder whenever `>= 2` files in a `mod_folder` need downloading; deduplicated across concurrent workers) → (4) individual file GET fallback (for single-file folders or disabled endpoints).
  - Verified 3-way byte-for-byte parity (Normal vs Folder Bulk-ZIP vs Course Bulk-ZIP) in offline test #54 → **54/54**.

## [1.0.22] — 2026-12-23
### Added
- **Moodle Built-in "Download Course Content" Bulk-ZIP Support (`src/moodle-zip.ts`, `src/client.ts`, `src/scanner.ts`, `src/downloader.ts`, GUI & CLI):**
  - Pure-Node ZIP reader (`parseZipBuffer`) with Zip-Slip path guards and decompression size caps (zero new npm dependencies).
  - Auto-detects Moodle's `/course/downloadcontent.php` bulk-ZIP endpoint from `course.html` (0 extra requests).
  - When **Bulk ZIP** (`useCourseZip`, enabled by default; `--no-course-zip` to disable) is active on a supported site, fetches 1 bulk course ZIP per course and extracts static `page` HTML, `folder` files, and `resource` binaries directly from the ZIP with **0 individual activity/file GETs**, while seamlessly falling back to normal polite fetching for dynamic items (assignment feedback, forums, quizzes).
- **Upfront Site Profile Edit/Rename (`src/gui/index.html`):**
  - Added an **Edit** button next to **`+ Site`** at the top of the **Connect** card so you can rename the active site label or vault folder right at the start.
- Added offline test #53 verifying 1-request bulk-ZIP extraction with 0 individual activity/file GETs → **53/53**.

## [1.0.21] — 2026-12-23
### Fixed
- **Duplicate course folders on course rename / short alias (`src/downloader.ts`, `src/manifest.ts`):**
  - `syncCourses()` now tracks each synced course's previous top-level folder names (from existing audits and manifest entries) and purges superseded files, old `<Folder> Index.md` files, legacy `_audit.json`, and empty previous course directories when a course is renamed or given a short alias (including under `--force`).
  - `loadSiteProbeCache()` automatically migrates legacy root `.moodle-archiver-site-cache.json` into `.audits/site-cache.json` on load.
- **CLI preference hydration (`src/cli.ts`):**
  - `cleanup`, `dry-run`, and `sync` now restore all saved `naming` fields (`courseAliases`, `folderTemplate`, `verbosity`, `shortenWeekLabels`, `customTemplate`, etc.) from `.audits/settings.json` unless explicitly overridden by CLI flags.
- **Real-world Moodle HTML → Markdown curveballs (`src/html.ts`):**
  - Word `<p class="CodeBlock">` paragraphs (even single-line commands like `npm init -y` and multi-line code blocks wrapped inside Word 1×1 shaded layout `<table>` boxes) now unwrap and merge into clean, language-tagged fenced code blocks instead of splitting mid-block or rendering as 1-column tables.
  - Real HTML data tables (including standard `<th>` tables and Word `MsoTableGrid` tables) now convert into clean GFM Markdown tables (`| Col | ... |`), and `isCodeLikeLine()` no longer mistakes GFM table rows for ASCII trees.
  - Unwraps `<strong>`/`<em>` nested inside `<code>` so `<code><strong>public/index.html</strong></code>` renders as `` `public/index.html` `` instead of `` `**public/index.html**` ``.
- Added offline regression test #52 → **52/52**.

## [1.0.20] — 2026-12-23
### Added
- **Offline Raw-HTML Markdown Re-rendering (`scanCourseFromRawHtml()` in `src/scanner.ts`, `cleanExistingArchive()` in `src/cleanup.ts`, GUI & CLI):**
  - `Clean & Reformat` now replays cached Moodle HTML/JSON snapshots from `<outDir>/.audits/raw-html/course-<id>/` through the live `scanCourse()` HTML→Markdown pipeline with **0 Moodle HTTP requests** (including multi-chapter `book-<id>-ch-<chId>.html` capture).
  - Re-renders existing Markdown files (`page`, `assign`, `forum`, `book`, `quiz`, `lesson`, `workshop`, `label`) in place whenever parser or cleanup improvements change the output, keeping `manifest.json` and per-course audit hashes/sizes/dates in sync so subsequent syncs still issue 0 extra downloads.
  - Reports `markdownRerendered` count in GUI, CLI `clean`, and server logs; verified with server-closed offline replay test (`51/51`).

## [1.0.19] — 2026-12-23
### Added
- **Centralized `.audits/` metadata directory (`src/manifest.ts`, `src/cleanup.ts`, `src/profiles.ts`, `.gitignore`):**
  - Stores all tool metadata inside `<outDir>/.audits/` (`manifest.json`, `site-cache.json`, `requests.json`, `settings.json`, `courses/<Course>.audit.json`) so Obsidian vaults stay completely free of `_audit.json` / `.moodle-archiver-*.json` clutter and ZIP exports exclude `.audits/` automatically.
  - Transparently reads legacy root `.moodle-archiver-*.json` and `<Course>/_audit.json` files and migrates them cleanly into `.audits/` on save.
- **Exact raw Moodle HTML snapshots in `.audits/raw-html/course-<id>/` (`src/scanner.ts`, `src/manifest.ts`):**
  - Captures exact fetched Moodle HTML pages (`course.html`, `state.json`, `page-<id>.html`, `forum-<id>.html`, `forum-<id>-d-<discId>.html`, `assign-<id>.html`, `folder-<id>.html`, `book-<id>.html`, `lesson-<id>-p-<n>.html`, `workshop-<id>.html`, `quiz-<id>.html`) with **0 extra HTTP requests** and all live `sesskey` tokens redacted (`[REDACTED]`) for offline inspection and parser debugging.
- Added 1 offline test → **51/51**.

## [1.0.18] — 2026-12-23
### Added
- **Multi-Moodle Site Profiles (`src/profiles.ts`, `.moodle-archiver-profiles.json`, CLI `profiles` + `--profile <id>`, GUI Site Profile switcher):**
  - Supports multiple Moodle sites with **strictly separate Obsidian vaults** (`courses/<site-slug>/` or any custom folder), isolated per-site credentials (`.env.<id>` / `Cookies-<id>.txt`), isolated manifests / `_audit.json` / request history / site probe caches, and **shared toolset defaults** (root `.moodle-archiver-settings.json`, with optional per-site override).
  - Switching profiles in the GUI (`POST /api/profiles/select`) cleanly resets the in-memory `MoodleClient`, `CookieJar`, courses, and scan state (blocked `409` while syncing).
- **Flat-Archive Auto-Updater / Migration System (`detectFlatArchive()`, `migrateFlatCoursesToSiteFolder()`, CLI `profiles migrate`, GUI `Organize into Site Folder`):**
  - Detects legacy flat archives pulled directly into `courses/` (with no site parent folder) and migrates course folders, `Moodle Archive Index.md`, `.moodle-archiver-manifest.json` (rewriting `savedPath` for 0-re-download re-sync), `.moodle-archiver-site-cache.json`, `.moodle-archiver-requests.json`, and `.obsidian/` cleanly into `courses/<site-slug>/` with **0 Moodle HTTP requests** — promoting existing `.moodle-archiver-settings.json` to shared root defaults.
  - Triggers automatically whenever a new site profile is added while a flat `courses/` archive is present.
- **Cross-origin manifest safety guard (`src/downloader.ts`):** Refuses to sync a different Moodle `baseUrl` into an `outDir` whose `.moodle-archiver-manifest.json` already belongs to another site.
- **Opt-in week shortening & multi-week `X+n` support (`src/naming.ts`, CLI `--shorten-weeks`, GUI checkbox):** Moved `Week XX` → `WXX` shortening to an explicit opt-in (`shortenWeekLabels`, default `false`), supporting arbitrary multi-week chains (`Week 3 & Week 6`, `Weeks 3, 4 & 5`, `Week 3-6`) and respecting `naming.separator`, plus a live custom-template typo guardrail (`validateCustomTemplate()`).
- **Unified Path & Filename Schema Builder + per-course Short Alias with auto-shorten (`src/naming.ts`, `src/gui/index.html`, `src/server.ts`):**
  - Replaced legacy GUI dropdowns (`File Name Source`, `Course Label`, `Index Padding`, `Separator`, and legacy layered checkboxes) with paired **Folder Schema** (`folderTemplate`) and **Filename Schema** (`customTemplate`) inputs, inline token modifiers (`{course_short}`, `{orig}`, `{index:3}`, `:short`, `:40`), clickable `+ Add` token chips, and one-click presets.
  - Added per-course custom **Short Alias** inputs (`courseAliases`) right inside the GUI Courses list with a one-click **`Shorten`** button (`POST /api/naming/shorten-course` / `suggestShortCourseAlias()`) that strips year/term/degree boilerplate while protecting proper nouns and acronyms (`NVidia`, `PyTorch`, `CUDA`, `AI`).
- **Real-world Moodle 4.5 & Word-paste curveball fixes (`src/scanner.ts`, `src/html.ts`):**
  - Fixed doubled forum posts caused by nested `article.forum-post-container > .forumpost` matching in Moodle 4.5, and stripped `Number of replies: N` chrome from forum posts.
  - Removed redundant bottom `.modified` (`Last modified: ...`) footers from `mod_page` bodies since the date is already in the top header.
  - Collapsed redundant leading subfolders inside `mod_folder` when the subfolder name duplicates the parent `mod_folder` activity name (e.g. `01 Technical Demonstration/Technical Demonstration/` → `01 Technical Demonstration/`).
  - Upgraded `htmlToMarkdown()` to merge consecutive Word-pasted monospace `<p>` paragraphs into fenced `<pre><code>` blocks, and upgraded `cleanMarkdownBodyText()` to convert Word fake bullets (`·         Item`) into tight `- Item` lists, tighten loose `1.     Item` numbered lists, and fence double-spaced unfenced HTML/JSON/JS/tree code blocks.
- Added 4 offline tests → **50/50**.

## [1.0.17] — 2026-12-23
### Added
- **4-Level Path Verbosity Naming Schema (`NamingVerbosity`: `full` | `balanced` | `compact` | `minimal`, CLI `--verbosity`, GUI `Path Verbosity` selector):**
  - **`full`** (default): Unchanged full course/section/file titles (120-char cap).
  - **`balanced`**: Strips redundant parent course/week prefixes from child filenames and applies clean word-boundary caps (`64`/`80` chars, index label `48` chars).
  - **`compact`**: Shortens `Week XX` → `WXX - ` (always separated by `" - "` for readability), uses course `shortname` for course folders, applies conservative academic abbreviations (`Intro`, `Lec`, `Assign`, `Assess`, `Tut`, `Wkshp`, `Slides`, `Doc`, `Sem`, etc.) while protecting `CODE_DATA_EXTENSIONS`, and caps segments (`44`/`56` chars, index label `32` chars).
  - **`minimal`**: Applies all `compact` rules plus drops filler words and tightens word-boundary caps (`28`/`40` chars, index label `24` chars) for shortest Windows-friendly paths — while `<Section> Index.md` keeps displaying full original Moodle titles.
- **Lossless 0-request offline reformatting via `_audit.json` metadata (`src/cleanup.ts`, `src/manifest.ts`, `src/downloader.ts`):**
  - Persists `courseShortName`, `sectionTitle`, `subsectionTitle`, `orderIndex`, and `isMetaFile` in `_audit.json` so `cleanExistingArchive()` (GUI **Format & Clean Local Files (Offline)** / CLI `cleanup`) can reformat existing archives across any verbosity level or naming setting **in either direction** (`full` ↔ `balanced` ↔ `compact` ↔ `minimal`) with **0 Moodle HTTP requests**, updating `* Index.md` links (preserving ` · *<Date>*` and duplicate badges) and syncing `formatSignature` so subsequent live re-syncs skip unchanged files.

### Improved
- **Windows long-path (`> 260 chars`) resilience (`src/paths.ts`, `src/manifest.ts`, `src/cleanup.ts`, `src/downloader.ts`, `src/zip.ts`, `src/obsidian.ts`):** Added `toLongFsPath()` and `stripLongPathPrefix()`, normalized `isPathInside()` around `\\?\` / `\\?\UNC\`, and routed all directory walks, renames, ZIP reads/writes, and manifest/audit I/O through `toLongFsPath()` on Windows.
- **Enhanced custom filename templates & clickable GUI presets (`src/naming.ts`, `src/gui/index.html`):** Added `{week}` (`{week_no}` / `{week no.}`), `{file}` (alias for `{title}`), and `{date}` (`YYYY-MM-DD`) tokens with smart empty-token collapsing (e.g. `{course} - W{week} - {file}` renders `AI101 - W01 - Lecture 1 Slides.pdf` in week sections and cleanly collapses to `AI101 - Course Syllabus.pdf` in non-week sections), plus one-click preset buttons and a 4th non-week sample in the live preview.
- Added 3 offline tests → **46/46**.

## [1.0.16] — 2026-12-23
### Added
- **Moodle creation/upload/modified dates across Index files, Markdown exports & metadata (`src/html.ts`, `src/scanner.ts`, `src/obsidian.ts`, `src/downloader.ts`, `src/manifest.ts`):**
  - Added `normalizeMoodleDate()` and `formatMoodleDateShort()` supporting ISO 8601, HTTP `Last-Modified`, Moodle long dates (`Tuesday, 15 September 2026, 2:15 PM`), and Moodle short numeric dates (`Uploaded 14/09/26, 10:30`).
  - Extracts Moodle dates with **0 extra HTTP requests** from `/course/view.php` (`.resourcelinkdetails`, `.activity-info`, `<time datetime>`), expanded activity pages (`.modified`, `<time datetime>`, `.activity-dates`, forum post timestamps, assignment `Opened` / `Graded on` / `Last modified`, quiz attempt timestamps), and HTTP `Last-Modified` headers.
  - Attaches ` · *<Date>*` (e.g. ` · *14 Sep 2026*`) to every dated file in `<Section> Index.md`, adds ` · *Updated <Date>*` to the Moodle source header of all Markdown-converted files (`page`, `book`, `forum`, `assign`, `folder`/`forum` `Description.md`, `lesson`, `workshop`, `label`), and persists `moodleDate` in `.moodle-archiver-manifest.json` and per-course `_audit.json`.
- **Recorded duplicate metadata in `_audit.json` (`CourseAuditFile.duplicates` & `suppressedLabels`):**
  - Persists per-course `duplicates` groups (`kept`, `duplicates`, `sha1`, `action`) and `suppressedLabels` (from `dedupeSectionLabels`) in `_audit.json` during both live sync and offline `cleanExistingArchive()`.

### Improved
- **Zero-extra-download & request optimizations on re-sync (`src/scanner.ts`, `src/downloader.ts`, `src/cleanup.ts`):**
  - **Dedupe-aware `skipKnownModules`:** `tryRehydrateKnownModule()` now verifies the canonical `duplicateOf` target on disk when `dedupeFiles` is enabled, avoiding unnecessary module re-fetches for folders/workshops whose duplicate files were intentionally deduplicated.
  - **Zero-re-download date backfill:** Already-archived binary files automatically derive `moodleDate` from existing manifest/`_audit.json` `lastModified` or course-page DOM dates without re-downloading.
  - **Same-URL local reuse / dedupe:** Multiple items in a course referencing the same normalized URL reuse or link the already-downloaded file locally with **0 extra HTTP GETs**.
  - **Streaming SHA-1 & metadata preservation:** `streamDownloadWithRetry()` hashes binary downloads on the fly (zero extra disk reads) and `syncCourses()` preserves `fileSha1` and `moodleDate` across `skipped` and `migrated` audit entries.
  - Updated `cleanExistingArchive()` index link rewriter to preserve ` · *<Date>*` suffixes alongside duplicate badges.
- Added 3 offline tests → **43/43**.

### Fixed
- **ZIP streaming `MaxListenersExceededWarning` on `ServerResponse` (`src/zip.ts`):** `writeChunk()` now removes its `'drain'`, `'error'`, and `'close'` listeners once each backpressure wait settles (instead of leaving `'error'` listeners attached on every drain during large GUI ZIP exports).

## [1.0.15] — 2026-12-22
### Added
- **Offline cleanup for existing local files (`src/cleanup.ts`, CLI `cleanup`, GUI `POST /api/archive/cleanup`):** Apply configured cleanup rules (`cleanMarkdownBody`, `cleanHeadingUnderscores`, `cleanGluedPrefixes`, `dedupeFiles`) directly to already-archived courses on disk with **0 Moodle HTTP requests** — including bottom-up glued-prefix folder/file renames, automatic `* Index.md` link rewriting, manifest/`_audit.json` updates, and a `--dry-run` / **Preview Local Cleanup** mode.
- **Dynamic cleanup information-loss warnings (`describeCleanupRisks`, GUI `#cleanup-risk-warning`, CLI `[Cleanup Warning]`):** Whenever any opt-in cleanup option is enabled, both the GUI and CLI display an explicit warning noting the risk of formatting changes / information loss and listing exactly what will get formatted.
- **End-of-run kept-duplicate summary (`DuplicateGroupReport` in `SyncSummary`, CLI/GUI logs & JSONL run logs):** After scanning/syncing or running offline cleanup, explicitly logs every detected duplicate group showing **which canonical file was kept** and which duplicates matched it.
- **Optional per-file download size cap (`--max-file-mb <n>`, GUI `Max MB`, default `0` = unlimited):** Enforced both via `Content-Length` pre-check (cancelling the response body immediately without wasting bandwidth) and via a streaming byte-limit guard for chunked transfers; oversized files are cleanly skipped (`skippedLarge`) instead of failing.
- **Live `new` & `updated` counts in GUI sync progress & completion banner (`src/downloader.ts`, `src/server.ts`, `src/gui/index.html`):** Sync progress events now track `newCount`, `updatedCount`, `migratedCount`, `skippedCount`, and `failedCount` separately so the small progress text matches the console logs 1-to-1.
- **Prominent Obsidian Vault recommendation** across the GUI navigation bar, Quick Guide, CLI post-run tips, and `README.md`.
- Added 3 offline tests → **40/40**.

### Improved
- **GUI navigation & ergonomics (`src/gui/index.html`):** Added a quick step-navigation bar (`1. Site & Auth` · `2. Courses` · `3. Naming & Cleanup` · `4. Sync & ZIP` · `Quick Guide`) with smooth scroll offsets, side-by-side **Content & Duplicate Cleanup** + **Formatting & Risk Notice** layout (eliminating vertical scroll bloat and layout jumps), inline **Preview / Format & Clean Local Files (Offline)** controls, and a **Purge Pulled Courses** button (`POST /api/archive/purge` / CLI `purge`) that deletes pulled course folders, `_audit.json`, `Moodle Archive Index.md`, and `.moodle-archiver-manifest.json` while preserving request-optimization metadata (`.moodle-archiver-site-cache.json`, `.moodle-archiver-requests.json`, `.moodle-archiver-settings.json`, and `.obsidian/`).
- **Request & I/O optimizations (`src/server.ts`, `src/downloader.ts`):**
  - GUI `/api/sync` now validates a `lastScansSignature` hash of `naming + filters + cleanup + linkFormat + includeHtmlSnapshots`: reuses the dry-run scan with **0 extra scan requests** when settings match, and automatically re-scans if settings changed after dry-run.
  - Per-course duplicate analysis reuses cached `fileSha1` from manifest entries when `sizeBytes` matches, avoiding redundant full-file hashing on large repeat syncs.

## [1.0.14] — 2026-12-21
### Added
- **Configurable Content & Duplicate Cleanup settings (`CleanupSettings`, persisted in `.moodle-archiver-settings.json`, CLI + GUI):**
  - **`markDuplicates` (`--mark-duplicates` / `--no-mark-duplicates`, default ON):** Read-only per-course SHA-1 duplicate detection that adds `*(same file as <Section>)*` notes in `<Section> Index.md` without deleting any files or making extra HTTP requests.
  - **`cleanMarkdownBody` (`--clean-markdown`, default OFF):** Cleans `\u00A0` (NBSP), blank-line trailing spaces, loose Turndown `-   ` bullets, and escaped `**1\. ` dots while preserving fenced code blocks, inline code spans, and intentional 2-space hard line breaks.
  - **`cleanHeadingUnderscores` (`--clean-headings`, default OFF):** Replaces underscores with spaces in generated `# Headings` while preserving code/data filenames (`.csv`, `.ipynb`, etc.), URLs, paths, and inline backticks.
  - **`cleanGluedPrefixes` (`--clean-prefixes`, default OFF):** Fixes glued academic prefixes like `Week 01What` → `Week 01 What` (strictly scoped to `Week|Module|Unit|Section|Lecture|Lab|Part|Chapter|Topic`; never splits camelCase such as `iPhone`, `macOS`, or `useState`).
  - **`dedupeFiles` (`--dedupe`, default OFF):** Within each course only, keeps the canonical copy of byte-identical non-code files (deterministic tie-breaker: earliest Moodle section → shallower folder → earlier display order) and links later section indexes to it. Protects `CODE_DATA_EXTENSIONS` (`.ipynb`, `.py`, `.csv`, `.json`, `.zip`, etc.) so notebooks never break, skips re-downloading on repeat syncs, and restores files locally from the canonical copy (0 HTTP requests) if disabled later.
  - **`dedupeSectionLabels` (`--dedupe-labels`, default OFF):** Within the same section, suppresses copy-pasted Label notes that duplicate a Forum post (≥90% word containment, ≥80% bigram containment, ≥120 chars, and zero unique extra URLs or embedded files), noting the match in `<Section> Index.md`.
- Added 4 offline tests covering all 6 settings and safety guardrails → **37/37**.

## [1.0.13] — 2026-12-21
### Fixed
- **Obsidian-hostile `#` / `^` characters in filenames (`src/paths.ts`, `src/obsidian.ts`):** `sanitizeSegment()` now replaces `#` and `^` with spaces (e.g., `02 Lecture Slide#1.pdf` → `02 Lecture Slide 1.pdf`) so filenames can never be parsed as Markdown/Obsidian heading anchors (`#1.pdf`) or block references (`^`). Also percent-encodes `#` in `encodeMarkdownPath()` as defense-in-depth. Existing `#` filenames upgrade/rename locally in-place on the next sync.

## [1.0.12] — 2026-12-21
### Fixed
- **Obsidian Graph View orphaned links (`&` and `,` in filenames):** `encodeMarkdownPath()` in `src/obsidian.ts` now uses `encodeURI` (+ `%28`/`%29` for parentheses) instead of `encodeURIComponent`. Obsidian's link resolver runs JS `decodeURI()`, which did not decode `%26` (`&`) or `%2C` (`,`), causing files like `07 Academic Research & Journals.md` and `01 I4Creativity - ... (deadline 9 January 2027, 23-59).md` to appear unlinked in Graph View.
- **Duplicate forum headings & authors (`src/scanner.ts`):** `expandForum()` now strips redundant nested header chrome and suppresses duplicate H2/H3 headings and repeated `*By Author*` lines when the post body repeats the discussion subject/author.
- **Removed unformatted `<details>` block from `<Course> Index.md`:** Replaced raw HTML `<details>` with a clean pure-Markdown **Sections** table (including `↳` subsection rows), making both Live Preview and Obsidian Graph View clean and hierarchical.
- **Raw URL titles on `mod_url` activities:** Applied `readableLinkLabel()` in `expandLink()` when a Moodle URL activity's title is a raw `http(s)://...` URL.

### Added
- **Moodle source links on ALL exported Markdown files (`src/html.ts`, `src/scanner.ts`):** Added `withMoodleSourceLink()` so every `Assessment Instructions.md`, `Graded Feedback.md`, `Description.md`, `Lesson.md`, `Workshop.md`, Page `.md`, Book chapter `.md`, Forum discussion `.md`, and Label `Notes/*.md` includes a clickable `[Open <Type> on Moodle](url)` reference under its heading.
- Added offline test #33 → **33/33**.

## [1.0.11] — 2026-12-21
### Added
- **Explicit document/note format-upgrade logging (`src/downloader.ts`, `src/server.ts`, `src/cli.ts`):** Both the rotating run logs and CLI/GUI console now explicitly note `item.format-upgraded` (`from -> to`), `item.updated` (content changed), and `item.saved` (new item) for inline Markdown docs, notes, links, and binary files.
- **ZIP naming schema & share-safe personal-data opt-out (`src/zip.ts`, `src/server.ts`, `src/cli.ts`, `src/gui/index.html`):**
  - Configurable ZIP naming template (`--zip-name` / GUI `ZIP Export` bar, default `Moodle-Archive-{date}`, auto-saved in `.moodle-archiver-settings.json`, tokens `{name}`, `{course}`, `{date}`, `{datetime}`). Plain labels automatically append `-{date}`.
  - `--exclude-personal` / GUI **Exclude personal progress (keep deadlines)** strips `Graded Feedback.md`, `Feedback/` attachments, quiz attempts, grades, submission status/dates, and relative `Time remaining` lines in-memory when streaming the ZIP — keeping all course materials and assignment deadlines intact while leaving local disk files untouched.
- **Direct Moodle links on every index (`src/scanner.ts`, `src/obsidian.ts`):** Captures `sectionurl` from Moodle AJAX state (with `#section-N` fallback) and links every root, course, section, and subsection index directly to its live Moodle page for easy side-by-side comparison.
- Added 2 offline tests → **32/32**.

### Changed
- **Cleaner, scannable Markdown indexes & deadline tables (`src/obsidian.ts`):**
  - Compact 5-column deadline tables (`Assessment | Due | Status | Grade | Files`) with shortened dates (`10 Nov 2026, 2:59 PM`) grouped by course in the root index.
  - Course indexes now present a clean **Sections** table (`# | Section | Items | Moodle`) + collapsible `<details>` full file tree instead of a giant flat bullet wall.
  - Section & subsection indexes include breadcrumb navigation and group contents by human category (`Assessments`, `Files & Slides`, `Pages, Books & Notes`, `Forums & Discussions`, `External Links`, `Not Downloaded`).
- **Dual-audience `README.md`:** Rewrote setup and instructions with a friendly zero-coding **Quick Start for Students** (GUI walkthrough, Obsidian setup, SSO/Cookies.txt FAQ, share-safe ZIP guide) alongside the full **Power Users & CLI Reference**.

## [1.0.10] — 2026-12-21
### Added
- **Clean ZIP export (`src/zip.ts`):** Zero-dependency streaming ZIP packager available via CLI (`moodle-archiver zip` or `sync --zip` / `--zip-out`) and GUI (**Export ZIP** button / `POST /api/archive/zip`). Automatically excludes `_audit.json`, `.moodle-archiver-*.json`, `.obsidian/`, `.part`/`.tmp`, and root-level archive `.zip` files while keeping course dataset zips intact.
- **Empty descriptor callout notes (`src/obsidian.ts`):** Courses, sections, and subsections without a Moodle description now show a clean Obsidian/GFM `> [!NOTE]` block above `---` instead of a blank gap.
- **OLED Pure Black GUI theme (`src/gui/index.html`):** Replaced the navy-blue background and gradients with pure `#000000` OLED black and neutral dark charcoal surfaces.
- Added 2 offline tests → **30/30**.

### Changed
- **No leading underscores on exported content files:** Renamed `_Assessment Instructions.md` → `Assessment Instructions.md`, `_Graded Feedback.md` → `Graded Feedback.md`, `_Description.md` → `Description.md`, `_Lesson.md` → `Lesson.md`, and `_Workshop.md` → `Workshop.md`. Existing `_`-prefixed files upgrade cleanly and are purged on next sync.
- **Empty boilerplate forums (e.g. duplicate empty Announcements):** Forums with 0 discussions and only Moodle's default `"General news and announcements"` text are noted cleanly in `<Folder> Index.md` instead of creating empty duplicate folders.
- **Calm, concise notice copy:** Toned down the over-the-top liability wall of text in `README.md`, `src/cli.ts`, and `src/gui/index.html` while keeping the fail-closed confirmation gates intact.

### Fixed
- **Orphaned renamed `* Index.md` files & ghost folders:** `purgeCourseStaleAndDuplicates()` now removes stale `<Old Folder> Index.md` files not in the active index set so renamed section folders collapse cleanly with zero orphaned files.
- **Colon-without-space cleaning:** Fixed `cleanHumanErrorNoise()` so titles like `Week:5 Deep Learning` and `Week 7:Computer Vision` clean to `Week - 5 Deep Learning` / `Week 7 - Computer Vision` instead of falling back to `_`.

## [1.0.9] — 2026-12-21
### Added
- **Enhanced filename, folder, label & URL cleaning (`src/naming.ts`, `src/scanner.ts`):**
  - `cleanHumanErrorNoise()` now also formats `Title: Subtitle` → `Title - Subtitle`, `23:59` → `23-59`, mid-title `?` and `·`/`•`/`–`/`—` → ` - `, strips `!!` / unbalanced trailing `(` or `[`, and converts underscores to spaces on **folders and human documents** while **preserving snake_case** on code & dataset extensions (`.ipynb`, `.py`, `.csv`, `.json`, `.zip`, `.js`, `.ts`, etc.) so scripts and notebook imports never break.
  - Applied `cleanHumanNoise` to folder/section names (`formatFolderSegment`) as well as files.
  - Added `buildCleanLabelTitle()` / `trimAtWordBoundary()` so label `Notes/*.md` files prefer headings/bold phrases and trim cleanly on word boundaries without chopping words or parentheses.
  - Added `readableLinkLabel()` so raw-URL links export as `mongodb.com - try download compass.url` instead of `https___www.mongodb.com_try_download_compass.url`.
- **Auto-saved customization preferences (`src/manifest.ts`, `src/server.ts`, `src/cli.ts`, `src/gui/index.html`):**
  - Automatically saves non-secret customization settings (`naming`, `filters`, `linkFormat`, `includeHtmlSnapshots`, `concurrency`, `skipKnownModules`) to `<outDir>/.moodle-archiver-settings.json` (git-ignored) and restores them across GUI & CLI runs (CLI flags still override saved defaults).
- **Format-change comparison, in-place local upgrades & duplicate purging (`src/downloader.ts`):**
  - Computes a deterministic `formatSignature` (naming + `linkFormat`) and compares against the prior archive before syncing (`dry-run` reports `formatChanged` and `migratedItems`).
  - When customization settings change, existing files on disk are **upgraded/renamed locally in-place** (0 HTTP re-downloads; Windows case-only renames handled safely; `originalFilename` persisted in manifest & `_audit.json`), and format-switched generated files (e.g. `.url` ↔ `.html`) cleanly replace their previous paths.
  - Automatically purges superseded old paths, legacy generated files (`_Index.md`, `_Section Summary.md`, `_Course Summary.md`), dead summary manifest keys, verified **byte-identical** collision copies (`file (2).ext` matching `file.ext` by size + SHA-1), and empty leftover directories inside synced courses — while never touching distinct files or unrelated user files.
- Added 3 offline tests → **28/28** (and isolated GUI tests to temp `outDir` folders).

## [1.0.8] — 2026-12-21
### Added
- **Request-reduction optimizations:**
  - Eliminated duplicate `GET /my/` (277 KB) on password login by returning `userHint` directly from `MoodleClient.loginWithPassword()`.
  - **Inline `mod_folder` extraction:** parses `.foldertree` links directly from `/course/view.php` when Moodle displays folder contents inline (0 extra HTTP requests per inline folder).
  - **Opt-in `--skip-known` / GUI `Skip known` toggle:** skips re-expanding already-archived static modules (`folder`, `page`, `url`, `book`, `lesson`, `workshop`) verified on disk via `_audit.json`, rehydrating their items for complete `<Folder> Index.md` files while still checking `assign`, `forum`, `quiz`, and any newly added items (~50–75% fewer requests on repeat syncs).
- Added 3 offline tests → **25/25**.

### Fixed
- **Dotted/dated filename extension bug:** `splitStemAndExt()` and `decodeContentDispositionName()` now require file extensions to contain at least one ASCII letter (fixing files like `... - 10.10.2026` losing `.pdf`), and `formatLayeredFileName()` preserves dotted Moodle titles (e.g., `Intro to Node.js` + `.pptx`).
- **Parentheses in Markdown index links:** `encodeMarkdownPath()` now encodes `(` / `)` as `%28` / `%29` so folder/file names containing `(copy)`, `(PWA)`, `(Task 1)`, or truncated `(dead` never break CommonMark / Obsidian links.
- **`/api/sync` scan-phase concurrency guard:** reserves `state.syncing` and `AbortController` *before* scanning courses (so near-simultaneous sync clicks get `409` cleanly and Cancel works during scanning), and avoids reusing an unexpanded `--fast` dry-run scan for a full sync.
- **No standalone `_Course Summary.md`:** matches `_Section Summary.md` (already merged into `<Course> Index.md` above `---`), with automatic cleanup of stale `_Course Summary.md` files on sync.
- **Graceful GUI shutdown (`SIGINT`/`SIGTERM`)** in `src/cli.ts` closes the server and run logger cleanly.
- **Logger `cookieNames` preservation:** logs safe cookie names on `login.ok` without redacting the names array (cookie values/headers remain strictly redacted).
- Synced offline test counts across `README.md`, `docs/ARCHITECTURE.md`, `AGENTS.md`, and `SKILL.md`.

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
