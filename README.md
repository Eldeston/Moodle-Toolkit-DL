# Moodle-Toolkit-DL

Standalone **Node.js / TypeScript** Moodle course archiver (CLI + local web GUI) built for **Moodle 4.x / 4.5+** sites — including campuses where Mobile Web Services are disabled.

> [!CAUTION]
> **CRITICAL WARNING — INTENDED USE, SOLE USER RESPONSIBILITY & NO LEGAL LIABILITY**
>
> This repository is **solely a general-purpose convenience tool** designed to help students organize and back up course materials they are already authorized to access. It contains **no Moodle content, no institutional data, and no code to bypass authentication, paywalls, rate limits, CAPTCHAs, or access controls**.
>
> **THE REPOSITORY, ITS AUTHOR, MAINTAINERS, AND CONTRIBUTORS ARE NOT LIABLE FOR ANY LEGAL DAMAGES** — or any direct, indirect, incidental, disciplinary, academic, or financial consequences — resulting from your use or misuse of this tool. How you use it is entirely up to you: if you use it in violation of your institution's policies or applicable law, **that responsibility rests solely on you**. By running this software, you assume **100% of the risk**.
>
> **Worst-case scenarios you must understand before running anything:**
> - **IT monitoring & disciplinary action:** This tool sends **real automated HTTP requests** to your institution's Moodle server during `probe`, `courses`, `dry-run`, `sync`, and GUI actions. University IT staff may log, flag, or investigate automated traffic as unauthorized scraping or suspicious activity — potentially leading to **account suspension, network bans, or academic/policy violations**.
> - **Rate-limiting, IP bans & CAPTCHAs:** Running high concurrency or repeated scans can trigger `HTTP 429` rate limits, `HTTP 403` WAF/Cloudflare blocks, CAPTCHAs, or temporary/permanent IP bans affecting your normal browser access.
> - **Even a full `dry-run` sends HTTP requests:** It downloads zero binary files, but it still sends HTTP `GET` requests to course and activity pages to count attachments, deadlines, and feedback. Use `--fast` for a **2-request-per-course** check.
> - **Session expiry, incomplete archives & data loss:** Mid-sync session expiry, dynamic/custom Moodle themes, third-party plugins (H5P/SCORM/Panopto/Echo360/SharePoint), broken professor links, or interrupted transfers can result in **missing, outdated, or unarchived files**. Never rely on this tool as your sole copy of deadlines, grades, or required coursework.
> - **Credential & privacy exposure:** `.env`, `Cookies.txt`, `courses/`, `.moodle-archiver-manifest.json`, and `_audit.json` may contain **plaintext credentials, live session cookies, grades, and copyrighted course materials**. Never commit, publish, or share them. You are solely responsible for complying with copyright law and your institution's acceptable-use policy.
> - **No warranties / no affiliation:** This software is provided **"AS IS"** without warranty of any kind (see [LICENSE](LICENSE)). It is **not affiliated with, endorsed by, or supported by Moodle HQ or any university**.
> - **Mandatory confirmation gates:** Live CLI commands (`probe`, `courses`, `dry-run`, `sync`) fail closed until you type `yes` (or pass `--yes`); the GUI sends zero Moodle requests on startup and requires a single confirmation modal per browser session before entering.

---

## Features Overview (v1.0.0)

- **Works without Mobile Web Services:** Authenticates via standard Moodle session cookies (`login/index.php` in-memory login or Netscape `Cookies.txt` / raw `MoodleSession`) and calls Moodle's internal AJAX endpoint (`core_courseformat_get_state`), with Cheerio DOM fallback.
- **Site Probe (`probe`):** Detects site name, Moodle version (`/UPGRADING.md`), login type, and whether Mobile API or AJAX-session mode is recommended.
- **Optional Mobile API Adapter (`src/mobile.ts`):** Included for Moodle campuses that *do* enable Web Services (`enablewebservices=1`, `enablemobilewebservice=1`).
- **Private `.env` Configuration:** Load defaults and optional credentials from a git-ignored `.env` file (see [`.env.example`](.env.example)). Passwords are never returned by `/api/status`.
- **Layered Naming & Order Customization (with Live Preview):**
  - File name source: **As named on Moodle (`site`)** vs. **Original server filename (`original`)**
  - Folder indexing: zero-padded Moodle display order on sections, subsections (`mod_subsection`), and activity folders
  - File indexing: optional zero-padded order prefix on individual files
  - Course prefixing: `fullname`, `shortname`, or `custom` label with configurable separator (`" - "`, `"_"`, `" "`)
  - Optional custom template: `{course}`, `{section}`, `{subsection}`, `{index}`, `{title}`
  - **Human-error noise cleaner (`--clean-names` / GUI toggle):** Strips copy-paste artifacts (`Copy of`, `Copy (2) of`, `(1)`, `(2)`, `[1]`, `- copy`, `_copy`, `final_final`, repeated separators) while preserving meaningful labels like `Lecture 1` and `2026`.
- **Obsidian-Ready Standard Markdown Indexes (No Wikilinks):**
  - `<outDir>/Moodle Archive Index.md` — Links to all archived courses + unified **All Assessments, Submissions & Deadlines** table.
  - `<Course>/<Course> Index.md` — Course summary merged at top → `---` ruler → **Assessments & Deadlines** table → full hierarchical **Course Outline**.
  - `<Section>/<Section> Index.md` & `<Subsection>/<Subsection> Index.md` — Section/subsection summary merged at top → `---` ruler → contents outline.
  - Strictly **standard GitHub Flavored Markdown** links (`[Title](encoded/relative/path.ext)`), zero `[[wikilinks]]`.
- **Per-Course Audit Mapping (`<Course>/_audit.json`):** Maps every item's stable key, source URL, local path, status (`downloaded` / `skipped` / `failed`), size, hash, ETag, and `Last-Modified` so incremental syncs work even if the root manifest is deleted or a course folder is moved.
- **Built-in Safety Guards:**
  - Streaming `.part` atomic writes (prevents half-written videos/PDFs and RAM spikes on large files; 3-minute download timeout).
  - Expired-session / login-page `text/html` guard (never overwrites a binary file with a login page).
  - `Content-Type` extension sniffing when filenames lack extensions.
  - Invisible/zero-width Unicode stripping and double-extension cleanup (`.pdf.pdf` → `.pdf`, `report .pdf` → `report.pdf`).
  - Rate-limit (`429` + `Retry-After`), WAF/CAPTCHA (`403`), auth (`401`), and maintenance (`503`) detection with circuit-breaker alerts after repeated blocks.
  - Embed & inline `/pluginfile.php/` capture (`<a>`, `<iframe>`, `<embed>`, `<object>`, `<video>`, `<source>`) + broken `draftfile.php` warnings.
- **Local Web GUI (`gui`):** Zero-CDN dark dashboard bound strictly to `127.0.0.1:4310` with confirmation gate, site probe, tabbed sign-in (including **Use .env**), course picker, layered naming settings with real-time sample preview, searchable/checkable dry-run table, live SSE progress bar, cancel button, and a collapsible **side Console Dashboard**.

---

## Connection Modes & Probe Flags

When you run `probe` or sign in, the tool reports these flags from Moodle's public config:

| Flag / Mode | What It Means |
| --- | --- |
| **Web services: Disabled** | Admins turned off Moodle's external REST API (`/webservice/rest/server.php`). Token-based apps/scripts cannot log in — **this tool still works** using your regular browser session. |
| **Mobile API: Disabled** | Official Moodle mobile app access is turned off (`enablemobilewebservice: 0`). You won't be able to use the Moodle phone app or Mobile-API-only tools. |
| **`ajax-session` (default)** | Signs in with a normal session cookie and calls Moodle's internal course AJAX endpoint (`core_courseformat_get_state`). Works on Moodle 4.x/4.5+ even when Web Services & Mobile API are disabled. |
| **`dom-fallback`** | Automatically scrapes rendered course HTML if the internal AJAX call fails or isn't supported (e.g. older Moodle 3.9–3.11 themes). |
| **`mobile-api`** | Official REST token mode (adapter in `src/mobile.ts`), available only when admins enable **both** Web Services and Mobile API. |

---

## Content Support Matrix

| Moodle Item | Exported As | Notes |
| --- | --- | --- |
| Course summary | Merged into `<Course>/<Course> Index.md` + `_Course Summary.md` | Converted to Markdown |
| Section & subsection summaries | Merged into `<Folder> Index.md` (above `---`) | No standalone `_Section Summary.md`; nested `mod_subsection` folders preserved |
| Labels / text & media areas | `Notes/*.md` | Embedded links & `/pluginfile.php/` assets captured |
| Files (`resource`) | Original binary file | Respects `site` vs `original` naming & MIME sniffing |
| Folders (`folder`) | Activity subfolder + `_Description.md` | Preserves internal folder structure |
| Assignments (`assign`) | `_Assessment Instructions.md`, `_Graded Feedback.md`, `Brief/`, `Feedback/` | Includes **deadlines**, **submitted indicator**, **grade**, and feedback comments; **excludes student's own uploaded submission files** |
| Pages (`page`) | `.md` (+ optional `.html` snapshot) | Rich editor styling preserved if HTML snapshots enabled |
| Books (`book`) | Chapter `.md` files (+ optional `.html`) | Numbered chapters inside book folder |
| URL links (`url`) | `.url` shortcut or `.html` redirect | Strictly `http:` / `https:` only (`javascript:` / `file:` blocked) |
| Quizzes (`quiz`) | `Overview.html` + `Attempt N.html` | Only saved when reviewable attempts exist |
| Forums (`forum`) | `_Description.md` + discussion thread `.md` (+ optional `.html`) | Capped at 40 threads per forum for politeness |
| Lessons (`lesson`) | `_Lesson.md` | Follows same-origin `pageid=` links with cycle guard |
| Workshops (`workshop`) | `_Workshop.md` + attachments | Captures instructions and `mod_workshop` files |
| Embedded links / files in descriptions | `Links/` (`.url`/`.html`) & `Embedded/` (binary files) | Skips `/theme/`, `/user/`, `/core_admin/`; warns on `draftfile.php` |
| Form / poll modules (`feedback`, `choice`, `survey`, `questionnaire`) | Noted **unlinked** in `<Folder> Index.md` | Not fetched or downloaded |

*(Not yet implemented: `yt-dlp` external video stream downloading, interactive H5P/SCORM package playback.)*

---

## Quick Start

### 1. Install
```powershell
pnpm install
```
*(On Windows, run package-installing `pnpm` commands outside any restricted sandbox.)*

### 2. Optional: Configure `.env`
```powershell
Copy-Item .env.example .env
```
Edit `.env` (git-ignored) with your defaults. Prefer `MOODLE_COOKIES_FILE=./Cookies.txt` over storing your raw password on disk whenever possible.

### 3. Launch the Local Web GUI
```powershell
pnpm run gui -- --url https://moodle.example.edu --out .\courses
```
Launch the GUI, then open `http://127.0.0.1:4310` and accept the single confirmation modal to enter the dashboard (no Moodle requests are sent before you confirm):

> [!NOTE]
> The local server only answers its own dashboard page. Requests with a foreign `Host` header (DNS rebinding), a cross-site `Origin` / `Sec-Fetch-Site`, or a non-JSON `POST` body are rejected with `403` / `415`, so other websites open in your browser cannot drive the GUI. Open it via `http://127.0.0.1:<port>` or `http://localhost:<port>` only.

### 4. CLI Usage
```powershell
# Inspect site (no login required; still prompts for live-site confirmation)
pnpm run dev -- probe --url https://moodle.example.edu

# List enrolled courses
pnpm run dev -- courses --url https://moodle.example.edu --login
pnpm run dev -- courses --url https://moodle.example.edu --cookies .\Cookies.txt

# Fast 2-request-per-course dry-run (safest check)
pnpm run dev -- dry-run --fast --url https://moodle.example.edu --login --out .\courses

# Full dry-run for specific courses (counts attachments, deadlines & feedback)
pnpm run dev -- dry-run --url https://moodle.example.edu --login --course 12,34 --out .\courses

# Full sync with custom layered naming
pnpm run dev -- sync --url https://moodle.example.edu --login --course 12,34 --out .\courses `
  --name-source original --index-folders --index-files --prefix-course --clean-names --concurrency 4
```

---

## CLI Options Reference

| Flag | Default | Description |
| --- | --- | --- |
| `--url <url>` | required (or `MOODLE_URL` in `.env`) | Moodle base URL |
| `--out <dir>` | `./courses` | Output directory (git-ignored in this repo) |
| `--cookies <file>` | — | Netscape `Cookies.txt` file |
| `--cookie-header <str>` | — | Raw `Cookie` header string (e.g. `MoodleSession=...`) |
| `--login` | off | Prompt interactively for username & hidden password |
| `--username <user>` | — | Pre-fill username for `--login` |
| `--env-file <file>` | `./.env` | Load settings/credentials from a specific `.env` file |
| `--course <id[,id...]>` | all enrolled | Comma-separated or repeated course IDs |
| `--concurrency <n>` | `5` | Parallel file downloads (`1–24`; keep `3–5` polite) |
| `--link-format <url\|html>` | `url` | Export links as Windows `.url` shortcuts or `.html` redirects |
| `--html-snapshots` | off | Save standalone `.html` snapshots alongside `.md` pages/books/forums |
| `--name-source <site\|original>` | `site` | Use Moodle display title or server filename as-is |
| `--index-folders` / `--no-index-folders` | on | Prefix sections, subsections, and activity folders with Moodle order |
| `--index-files` | off | Prefix individual files inside folders with Moodle order |
| `--pad <2\|3>` | `2` | Zero-padding width (`01` vs `001`) |
| `--prefix-course` | off | Prepend course name/shortname to filenames |
| `--course-label <fullname\|shortname\|custom>` | `fullname` | Label source for course prefix / `{course}` token |
| `--custom-course <str>` | — | Custom course label when using `--course-label custom` |
| `--separator <str>` | `" - "` | Separator between layered filename parts |
| `--template <tpl>` | — | Custom template (`{course}`, `{section}`, `{subsection}`, `{index}`, `{title}`) |
| `--clean-names` | off | Clean copy-paste noise (`Copy of`, `(1)`, `(2)`, `_copy`, `final_final`) |
| `--only <types>` | all | Include only comma-separated content types (matches GUI checkboxes) |
| `--skip <types>` | none | Exclude comma-separated content types (e.g. `--skip forum,quiz`) |
| `--match <text>` | — | Keep only items whose title, type, or path contains `<text>` |
| `--exclude <text>` | — | Exclude items whose title, type, or path contains `<text>` |
| `--fast` | off | Skip activity page expansion during `dry-run` (2 requests/course) |
| `--force` | off | Re-download items even if already recorded in manifest/`_audit.json` |
| `--yes` / `--accept-live-notice` | off | Acknowledge live-site confirmation prompt in non-interactive shells |
| `--port <port>` | `4310` | Local loopback port for GUI server |
| `--log-dir <dir>` | `./logs` | Folder for rotating JSONL run logs (git-ignored) |
| `--log-files <n>` | `4` | Max run log files to keep (`min: 1`, default: `4`) |
| `--log-level <level>` | `info` | `debug`, `info`, `warn`, or `error` |
| `--debug` | off | Shortcut for `--log-level debug` (also saves redacted HTML/JSON snapshots for diagnostics) |

---

## Development & Offline Verification

All automated tests run **100% offline** using synthetic fixtures and a local loopback server (`127.0.0.1:0`):

```powershell
pnpm run typecheck   # Strict TypeScript check (tsc --noEmit)
pnpm test            # 20 offline unit/integration tests (node:test)
pnpm run build       # Compile to dist/ and copy GUI asset
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module responsibilities, HTTP/SSE API routes, data flow, and security notes.

---

## Workspace Layout

```text
.
├── README.md                        # User documentation & safety warnings (this file)
├── CHANGELOG.md                     # Release notes & versioning policy
├── LICENSE                          # MIT License
├── AGENTS.md                        # Root AI workflow rules
├── docs/ARCHITECTURE.md             # Technical architecture & API reference
├── .env.example                     # Safe template for private .env config
├── .agents/skills/
│   ├── moodle-archiver/SKILL.md     # Skill for the root Node.js/TS tool
│   └── moodle-course-sync/SKILL.md  # Legacy skill for Mobile-API sites
├── src/                             # Core TS library, CLI, HTTP/SSE server & GUI HTML
├── test/core.test.ts                # 100% offline node:test suite
└── courses/                         # Git-ignored download destination
```

## License, Inspiration & Attribution
Clean-room TypeScript implementation (**MIT**, see [LICENSE](LICENSE)). This tool has **zero runtime or build dependency** on any external Moodle downloader repository and bundles no third-party source code.

Design and protocol patterns were inspired by these open-source projects (each remains under its own original license):
- [C0D3D3V/Moodle-DL](https://github.com/C0D3D3V/Moodle-DL) — **GPL-3.0** (Python Mobile API archiver, assignment/summary organization ideas)
- [marcelreppi/moodle-buddy](https://github.com/marcelreppi/moodle-buddy) — **AGPL-3.0** (TypeScript browser extension, resilient Moodle DOM parsing patterns)
- [BBBaden-Moodle-userscripts/Download-All-Files](https://github.com/BBBaden-Moodle-userscripts/Download-All-Files) — **MIT** (`core_courseformat_get_state` AJAX endpoint & `mod_subsection` nesting ideas)
