# The Swartz System — Technical Architecture (`v1.1.0`)

This document describes the modular architecture, least-request sync pipeline, `.audits/` offline replay engine, and security model of **The Swartz System**.

---

## 1. Module Layout

```text
src/
├── index.ts                 # Public library barrel (backwards-compatible re-exports)
├── cli.ts                   # CLI parser, confirmation gates & command dispatcher
├── server.ts                # Loopback HTTP + SSE dashboard server (127.0.0.1)
├── gui/index.html           # Zero-CDN single-page web UI
├── core/
│   ├── types.ts             # Canonical data contracts
│   ├── paths.ts             # Sanitization, collision dedupe, \\?\ long-path & containment
│   ├── env.ts               # .env parser (never leaks secrets)
│   └── logger.ts            # Rotating JSONL run logger & token redaction
├── moodle/
│   ├── cookies.ts           # CookieJar & Netscape Cookies.txt import
│   ├── client.ts            # Session-cookie HTTP, AJAX & Bulk-ZIP downloader
│   ├── mobile.ts            # Mobile Web Services capability check
│   ├── html.ts              # Word/Moodle HTML → GFM Markdown, tables & date normalization
│   ├── scanner.ts           # AJAX + DOM scanner & 100% offline scanCourseFromRawHtml()
│   └── moodle-zip.ts        # Pure-Node ZIP reader + Course/Folder Bulk-ZIP parser
└── archive/
    ├── naming.ts            # Unified schema builder, verbosity, aliases & Safe Defaults
    ├── obsidian.ts          # Standard GFM <Folder> Index.md generator (zero wikilinks)
    ├── manifest.ts          # Centralized .audits/ storage, raw-HTML capture & telemetry
    ├── profiles.ts          # Multi-Moodle site registry & flat-archive auto-migrator
    ├── downloader.ts        # Concurrent sync engine, least-request routing & dedupe
    ├── cleanup.ts           # 0-request offline Clean & Reformat, raw-HTML re-render & purge
    └── zip.ts               # Pure-Node streaming clean ZIP writer
```

---

## 2. Least-Request Sync Pipeline

```mermaid
flowchart TD
    A["Course Scan (course.html + AJAX state)"] --> B{"Known static module on disk?"}
    B -- "Yes (skipKnownModules)" --> C["0 HTTP GETs (rehydrate from .audits/)"]
    B -- "No" --> D{"Course Bulk ZIP eligible?\n(downloadcontent.php & first/force/>=3 new)"}
    D -- "Yes" --> E["1 POST/course -> extract pages, URLs, folders, resources\n+ save zip-inventory.json"]
    D -- "No" --> F{"mod_folder with >=2 pending files?"}
    F -- "Yes" --> G["1 GET/folder -> download_folder.php"]
    F -- "No" --> H["Polite individual GET fallback\n(single files, assign feedback, forums)"]
    C --> I["Write Vault + GFM Indexes + .audits/ + Telemetry"]
    E --> I
    G --> I
    H --> I
```

### Bulk-ZIP Matching Cascade (`src/moodle/moodle-zip.ts`)
Real Moodle 3.10–4.5 `downloadcontent.php` archives wrap activities in `<Type>_<Title>_.<contextid>/` folders truncated to **32 characters** (`zipwriter::SHORT_NAME_LENGTH`), where the numeric suffix is the module's `contextid` rather than `cmid`. `findModuleInMoodleZip()` / `findFileInMoodleZip()` resolves items safely via:
1. Exact `cmid` or `/pluginfile.php/<contextid>/` match.
2. Exact normalized activity title match.
3. Untruncated inner filename stem match (disambiguates identically-prefixed titles).
4. Unambiguous 32-char prefix match; if ambiguous, conservatively falls back to HTTP GET rather than risking a wrong-file swap.

---

## 3. Centralized `.audits/` & Offline Raw-HTML Replay

All archiver metadata lives inside `<outDir>/.audits/` (automatically ignored by Obsidian, Git, and clean ZIP exports):

```text
<outDir>/.audits/
├── manifest.json            # Incremental sync state (hashes, fileSha1, moodleDate, duplicateOf)
├── site-cache.json          # Cached public site probe (Moodle version, Mobile API status)
├── requests.json            # 7-day rolling daily buckets + last 30 per-run telemetry records
├── settings.json            # Auto-saved non-secret Naming/Cleanup/Filter preferences
├── courses/
│   └── <Course>.audit.json  # Per-course item audit, duplicates & suppressedLabels
└── raw-html/
    └── course-<id>/         # Sesskey-redacted course.html, state.json, activity pages & zip-inventory.json
```

- **Legacy compatibility:** All loaders transparently fall back to legacy pre-`v1.0.19` root `.moodle-archiver-*.json` and `<Course>/_audit.json` files and auto-migrate them into `.audits/` on save.
- **0-request offline replay:** `scanCourseFromRawHtml()` replays `<outDir>/.audits/raw-html/course-<id>/` through the exact live `scanCourse()` HTML→Markdown pipeline with **0 network calls**, invoked automatically by `cleanExistingArchive()` (`Clean & Reformat` / CLI `cleanup`).

---

## 4. Multi-Site Vault Isolation

- Site profiles are stored in `.moodle-archiver-profiles.json` (git-ignored) and map each Moodle origin to its own isolated vault (`courses/<site-slug>/`), credentials (`.env.<id>` / `Cookies-<id>.txt`), `.audits/` metadata, and request telemetry while sharing Naming/Cleanup toolset defaults from the parent root by default.
- `syncCourses()` enforces a strict **cross-origin manifest guard** refusing to sync a different Moodle origin into an existing vault.
- `detectFlatArchive()` / `migrateFlatCoursesToSiteFolder()` detects legacy flat `courses/` archives and migrates them into `courses/<site-slug>/` with **0 Moodle requests** (rewriting `savedPath` so subsequent syncs incur 0 re-downloads).

---

## 5. Security & Safety Invariants

- **Loopback-only GUI guard (`checkLoopbackRequest` in `src/server.ts`):** Enforces Host allow-list (`127.0.0.1` / `localhost`), same-origin `Origin` / `Sec-Fetch-Site`, and `application/json`-only `POST` (zero CORS headers).
- **Write containment:** Every disk write passes through `toFsPath()` (throws if resolved outside `outDir`), stored manifest/audit paths are validated via `isSafeRelativePath()`, and ZIP extraction enforces Zip-Slip path checks and a 512 MiB per-entry decompression cap.
- **Secret hygiene:** Passwords stay in memory only; `/api/status` never exposes passwords or cookie values; `redactMoodleSesskey()` strips live CSRF tokens before writing raw HTML snapshots; `syncCourses()` never resets `state.syncing` outside `/api/sync`'s `finally`.
- **Stream listener hygiene:** `src/archive/zip.ts` detaches all paired `'drain'`, `'error'`, and `'close'` listeners once settled.
