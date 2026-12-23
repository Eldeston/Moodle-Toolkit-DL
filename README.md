# The Swartz System

> *A student-first Moodle learning-materials organizer — built not for stealing, but to help students sort, navigate, and preserve their own coursework cleanly.*

[![Version](https://img.shields.io/badge/version-1.1.0-blue.svg)](CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6.svg)](tsconfig.json)
[![Tests](https://img.shields.io/badge/tests-56%2F56%20offline-success.svg)](test/core.test.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](package.json)

**The Swartz System** is a standalone Node.js / TypeScript CLI and local web dashboard (`127.0.0.1`) that turns messy Moodle 4.x / 4.5+ course pages into clean, structured, **Obsidian-ready** study vaults — even on university Moodle servers where **Mobile Web Services are disabled** (`enablewebservices=0`, `enablemobilewebservice=0`).

> [!IMPORTANT]
> **Live-Site Safety & Responsible Use:** Every live CLI command (`probe`, `courses`, `dry-run`, `sync`) prompts for explicit confirmation before contacting a real Moodle server, and the local GUI sends zero requests until you confirm the entry modal.
> - Use **only** on courses you are legitimately enrolled in and follow your institution's acceptable-use policy.
> - Keep concurrency modest (`3–5`), enable **Skip known** and **Bulk ZIP** (or click **Reset to Safe Defaults**), and use `cleanup` for offline formatting changes so you never re-fetch unchanged coursework.
> - Never commit or share `.env*`, `Cookies*.txt`, `.moodle-archiver-profiles.json`, `courses/`, `.audits/`, or `logs/`.

---

## Core Design Principles

1. **Least-Request by Default:** Never hammer your school's server. The sync engine follows a strict request-minimization cascade:
   - `0` requests — unchanged manifest skip, same-URL local donor copy, dedupe-aware `skipKnownModules`, and **100% offline** reformatting/re-rendering from `.audits/raw-html/`.
   - `1` request/course — Moodle's native **Course Bulk ZIP** (`/course/downloadcontent.php`) on first sync, `--force`, or `>= 3` new static modules.
   - `1` request/folder — Moodle's native **Folder Bulk ZIP** (`/mod/folder/download_folder.php`) whenever `>= 2` files in a `mod_folder` need downloading.
   - `1` request/file — polite fallback for single-file folders, dynamic assignment feedback, and forums.
2. **Zero-Loss Safe Defaults:** One-click **Reset to Safe Defaults** configures full titles, read-only duplicate badges (zero deletion), `Skip known` ON, `Bulk ZIP` ON, polite concurrency (`3`), and `Force` OFF.
3. **Strict Local Security & Privacy:** Binds strictly to `127.0.0.1` with Host/Origin/Sec-Fetch-Site/JSON guards, keeps passwords in memory only, redacts live `sesskey` tokens before saving raw HTML snapshots, and never commits credentials, cookies, or course files.
4. **Obsidian-Native GFM Vaults:** Generates clean `<Folder> Index.md` hierarchies using **standard GitHub Flavored Markdown links only** (zero `[[wikilinks]]`), with course/section/subsection summaries, Moodle upload/modified dates, and assessment deadline tables.

---

## Key Capabilities (`v1.1.0`)

| Area | What It Does |
| --- | --- |
| **Moodle 4.5+ Support** | Works with Mobile API disabled via session cookies + internal AJAX (`core_courseformat_get_state`) + Cheerio DOM fallback, including recursive `mod_subsection` nesting. |
| **Multi-Moodle Site Profiles** | Manage multiple institutions with strictly isolated Obsidian vaults (`courses/<site-slug>/`), isolated credentials/manifests, cross-origin sync protection, shared toolset defaults, and 0-request flat-archive auto-migration. |
| **Hybrid Bulk-ZIP Sync** | Pure-Node ZIP reader (zero external dependencies) with Zip-Slip guards. Automatically uses `downloadcontent.php` (handling Moodle's `_.<contextid>` 32-char folder truncation & `mod_url` extraction) and `download_folder.php`. |
| **Centralized `.audits/` & Offline Replay** | Keeps vaults spotless by storing `manifest.json`, `site-cache.json`, `requests.json` (with per-run `runs[]` telemetry), `settings.json`, per-course audits, and sesskey-redacted `raw-html/course-<id>/` snapshots inside `<outDir>/.audits/`. |
| **Unified Schema Builder** | Customize folders (`{course_short}/{index} {section}`) and filenames (`{index} {file}`, `{orig}`, `{week}`, `{date}`, `:short`, `:N` modifiers) with per-course short aliases, acronym protection (`NVidia`, `PyTorch`, `CUDA`), and Windows `> 260` char long-path safety. |
| **Real-World HTML → Markdown** | Handles Word `<p class="Code">` / `<p class="CodeBlock">` inside 1×1 shaded layout tables, converts real HTML & `MsoTableGrid` tables into GFM tables, deduplicates nested Moodle 4.5 forum posts, and separates `Assessment Instructions.md` from `Graded Feedback.md` (excluding student uploads). |
| **Clean Shareable ZIP Export** | Pure-Node streaming ZIP writer excluding `.audits/` and optional `--exclude-personal` scrubbing (omits personal grades/feedback while keeping deadlines & briefs). |

---

## Quick Start

### Prerequisites
- **Node.js `>= 22`** and **pnpm** (`corepack enable` or `npm i -g pnpm`)

```powershell
pnpm install
pnpm run build
```

### 1. Launch the Local Web GUI (Recommended)
```powershell
pnpm run gui
# Opens strictly on http://127.0.0.1:4310 (zero requests sent until you confirm the gate modal)
```
Inside the dashboard:
1. **Connect:** Pick or add a **Site Profile** (`+ Site` auto-migrates any legacy flat `courses/` folder with 0 requests), enter your Moodle URL, and click **Probe**.
2. **Sign In:** Import a browser `Cookies.txt` (recommended) or sign in with your Moodle username & password (memory-only).
3. **Courses:** Select courses and set optional per-course **Short Aliases** (with one-click **Shorten**).
4. **Settings:** Click **Reset to Safe Defaults** for zero-loss, lowest-request defaults — or customize your folder/filename schema, verbosity, and cleanup options with live preview.
5. **Dry-Run & Sync:** Preview exact item counts first, then sync with **Bulk ZIP** and **Skip known** enabled.

### 2. CLI Workflow
```powershell
# 1. Probe a Moodle site (public metadata only; cached in .audits/site-cache.json)
pnpm run dev -- probe --url https://moodle.example.edu

# 2. List enrolled courses
pnpm run dev -- courses --url https://moodle.example.edu --cookies .\Cookies.txt

# 3. Read-only dry-run (--fast = 2 requests/course)
pnpm run dev -- dry-run --url https://moodle.example.edu --cookies .\Cookies.txt --fast

# 4. Sync courses (Bulk ZIP enabled by default; polite concurrency 3–5)
pnpm run dev -- sync --url https://moodle.example.edu --cookies .\Cookies.txt --concurrency 3 --skip-known

# 5. Reformat, clean, or re-render Markdown from .audits/raw-html/ (100% offline, 0 requests)
pnpm run dev -- cleanup --out .\courses\my-site

# 6. Export a clean shareable ZIP (excludes .audits/ and personal grades)
pnpm run dev -- zip --out .\courses\my-site --exclude-personal --zip-name "Term-Archive-{date}"
```

---

## Project Structure

```text
.
├── src/
│   ├── index.ts                 # Public library barrel (re-exports all modules)
│   ├── cli.ts                   # CLI entrypoint
│   ├── server.ts                # Local loopback HTTP/SSE GUI server (127.0.0.1)
│   ├── gui/index.html           # Zero-CDN single-page dashboard
│   ├── core/                    # Shared primitives & safety
│   │   ├── types.ts             # Shared interfaces
│   │   ├── paths.ts             # Windows path sanitization, \\?\ long-path & containment
│   │   ├── env.ts               # .env loader
│   │   └── logger.ts            # Rotating JSONL run logs & secret redaction
│   ├── moodle/                  # Moodle networking, HTML & Bulk-ZIP parsing
│   │   ├── cookies.ts           # CookieJar & Netscape Cookies.txt parser
│   │   ├── client.ts            # HTTP/AJAX/Bulk-ZIP Moodle client
│   │   ├── mobile.ts            # Optional Mobile Web Services check
│   │   ├── html.ts              # Moodle/Word HTML → GFM Markdown + date parser
│   │   ├── scanner.ts           # AJAX/DOM course scanner & offline raw-HTML replay
│   │   └── moodle-zip.ts        # Pure-Node ZIP reader & Course/Folder Bulk-ZIP parser
│   └── archive/                 # Vault organization, sync & cleanup pipeline
│       ├── naming.ts            # Schema builder, verbosity, aliases & Safe Defaults
│       ├── obsidian.ts          # Standard GFM <Folder> Index.md hierarchy builder
│       ├── manifest.ts          # Centralized .audits/ metadata & request telemetry
│       ├── profiles.ts          # Multi-site profiles & flat-archive auto-migrator
│       ├── downloader.ts        # Concurrent sync engine & least-request ZIP routing
│       ├── cleanup.ts           # 0-request offline Clean & Reformat + purge
│       └── zip.ts               # Pure-Node clean shareable ZIP writer
├── test/core.test.ts            # 56 offline unit & loopback integration tests
├── docs/ARCHITECTURE.md         # Technical architecture & security reference
└── modules/                     # Optional upstream Git submodules (reference only, zero runtime dep)
```

---

## Verification & Development

```powershell
pnpm run typecheck   # Strict TypeScript check
pnpm test            # 56/56 100% offline tests (zero external network calls)
pnpm run build       # Compiles dist/ and copies dist/gui/index.html
```

---

## License & Attribution

Root source code (`src/`, `test/`, `docs/`) is clean-room TypeScript released under the **MIT License**.
Optional upstream reference submodules under `modules/` carry their own licenses and are never imported or bundled at runtime:
- `modules/moodle-dl` (C0D3D3V/Moodle-DL) — GPL-3.0
- `modules/moodle-buddy` (marcelreppi/moodle-buddy) — AGPL-3.0
- `modules/download-all-files` (BBBaden-Moodle-userscripts/Download-All-Files) — MIT
