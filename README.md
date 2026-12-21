# Moodle-Toolkit-DL (Moodle Archiver)

Back up your Moodle courses into clean, organized folders — ready to browse in **Obsidian** *(highly recommended)*, **File Explorer**, or export as a **shareable `.zip`**.

> [!TIP]
> **Highly Recommended — Open Your Archive in [Obsidian](https://obsidian.md/):** Point Obsidian's **Open folder as vault** at your `courses/` folder for instant sidebar navigation, clickable `<Folder> Index.md` outlines, compact deadline tables, and Graph View. All links use standard Markdown (zero `[[wikilinks]]`), so the archive also works in VS Code and GitHub.

Works on **Moodle 4.x / 4.5+** sites **even when your university has disabled Mobile Web Services**, using either a friendly local Web Dashboard (no coding required) or a full command-line interface.

> [!CAUTION]
> **Usage Note:** This is a personal backup utility for archiving Moodle courses you already have access to. Live commands (`probe`, `courses`, `dry-run`, `sync`) send normal HTTP requests to your Moodle server, so keep concurrency modest (`3–5`), use **Skip known** (`--skip-known`) on repeat syncs, keep private files (`.env`, `Cookies.txt`, `courses/`, `logs/`) out of Git/cloud shares, and follow your institution's guidelines. Live CLI commands ask for confirmation (`yes` / `--yes`), and the local GUI confirms once per browser session before connecting. Provided as-is under the [MIT License](LICENSE), unaffiliated with Moodle HQ.

---

## Quick Start for Students (No Coding Needed)

You only need to run **two commands** once to open the visual Dashboard in your browser.

### Step 1: Install Node.js (one-time)
1. Download and install **Node.js (v22 or newer, LTS)** from [nodejs.org](https://nodejs.org/).
2. Install `pnpm` by opening **Terminal** (macOS/Linux) or **PowerShell** (Windows) and running:
   ```powershell
   npm install -g pnpm
   ```

### Step 2: Download & Set Up This Tool
1. Download this repository (click **Code → Download ZIP** and unzip it, or run `git clone <repo-url>`).
2. Open **PowerShell** or **Terminal** inside the unzipped `Moodle-DL` folder and run:
   ```powershell
   pnpm install
   ```

### Step 3: Launch the Local Dashboard
Run this command in the same folder:
```powershell
pnpm run gui
```
Now open your browser and go to: **`http://127.0.0.1:4310`**

*(Everything runs privately on your own computer. Press `Ctrl+C` in the terminal whenever you want to close the dashboard.)*

### Step 4: Archive Your Courses (5 Simple Steps in the Dashboard)
1. **Moodle Site:** Paste your university's Moodle address (e.g. `https://moodle.example.edu`) and click **Probe** to verify the connection.
2. **Sign In:** Log in with your Moodle username & password (stays in memory only — never saved), **or** paste browser cookies if your school uses Microsoft/Google Single Sign-On (see FAQ below).
3. **Select Courses:** Click **Load Enrolled Courses** and tick the courses you want to back up.
4. **Customize Names & Filters (Optional):** Choose how files and folders are named — your choices **auto-save** for next time!
   - **Clean human noise:** Tidies messy professor filenames (`Copy of`, `(1)`, `Week_2_Slides.pptx` → `Week 2 Slides.pptx`, `Title: Sub` → `Title - Sub`) while keeping code/dataset files (`.ipynb`, `.py`, `.csv`, `.zip`) untouched so scripts never break.
   - **Changed your mind later?** Next time you sync, existing files are **renamed locally in-place** (no re-downloading!) and stale duplicates are cleaned up automatically.
5. **Preview, Sync, or Export ZIP:**
   - **Run Dry-Run:** Preview every file before downloading anything. Tick **Fast dry-run** for a quick 2-request-per-course check.
   - **Skip known:** Tick this on **repeat syncs** — it skips re-scanning static folders, pages, and links already on disk (cuts server requests by ~50–75%) while still checking assignments, grades, forums, and newly uploaded files.
   - **Start Sync:** Downloads everything into your `courses/` folder and builds clean Markdown index files.
   - **Export ZIP:** Packages your archived courses into a clean `.zip` (e.g. `Moodle-Archive-2026-12-21.zip`) **without** any `_audit.json` or internal tool files. Tick **Exclude personal progress (keep deadlines)** if you want to share the ZIP with a classmate without including your grades, submission dates, feedback files, or quiz attempts.

### Step 5: Open in Obsidian (Highly Recommended)
1. Install [Obsidian](https://obsidian.md/) (free).
2. Click **Open folder as vault** and choose your `courses/` folder.
3. Open **`Moodle Archive Index.md`** — every course, section, and subsection has a clean named index with:
   - Direct **[Open on Moodle]** links on every course & section for quick side-by-side comparison.
   - A compact **Assessments & Deadlines** table.
   - Categorized sections (`Assessments`, `Files & Slides`, `Pages, Books & Notes`, `External Links`, etc.).
   - Standard Markdown links only (works equally well in GitHub, VS Code, Typora, and Obsidian).

### Common Questions & Troubleshooting
- **My school uses Microsoft / Google / SSO login — username & password doesn't work!**
  1. Sign in to Moodle in Chrome, Edge, or Firefox as normal.
  2. Export your Moodle cookies using a standard browser extension (Netscape `Cookies.txt` format) — or copy the `Cookie:` header from DevTools Network tab.
  3. Switch to the **Cookies.txt / Header** tab in the Dashboard and paste it in.
- **I want to send a course backup to a classmate — will they see my grades?**
  Not if you tick **Exclude personal progress (keep deadlines)** before clicking **Export ZIP**! That strips `Graded Feedback.md`, `Feedback/` attachments, quiz attempts, submission statuses/dates, and grades from the ZIP while keeping all course materials and due dates — without touching your own local files.
- **Something didn't download or looks weird — how do I check why?**
  Every run writes a private, secret-redacted log file under `./logs/` (keeping the newest 4 runs by default). Run with `--debug` to also capture redacted HTML/JSON snapshots for troubleshooting.
- **Can other websites access the local Dashboard?**
  No. The server binds strictly to `127.0.0.1` and blocks foreign `Host` headers (DNS rebinding), cross-origin requests, and non-JSON `POST`s with `403`/`415`. Always open it at `http://127.0.0.1:4310` or `http://localhost:4310`.

---

## Power Users & CLI Reference

### 1. Private `.env` Configuration (Optional)
Copy [`.env.example`](.env.example) to `.env` (git-ignored) to store default URLs, folders, log settings, and optional auth:
```powershell
Copy-Item .env.example .env
```
Prefer `MOODLE_COOKIES_FILE=./Cookies.txt` over storing a raw password on disk. Passwords and cookie values are never exposed over `/api/status`.

### 2. CLI Commands Cookbook
```powershell
# 1. Inspect any Moodle site (version, login type, Mobile API vs AJAX)
pnpm run dev -- probe --url https://moodle.example.edu

# 2. Launch the OLED-black local Web GUI (default: http://127.0.0.1:4310)
pnpm run gui -- --url https://moodle.example.edu --out .\courses

# 3. List enrolled courses
pnpm run dev -- courses --url https://moodle.example.edu --login
pnpm run dev -- courses --url https://moodle.example.edu --cookies .\Cookies.txt

# 4. Fast 2-request-per-course dry-run (safest check)
pnpm run dev -- dry-run --fast --url https://moodle.example.edu --login --out .\courses

# 5. Full dry-run for specific courses (counts attachments, deadlines & format upgrades)
pnpm run dev -- dry-run --url https://moodle.example.edu --login --course 12,34 --out .\courses

# 6. Full sync with clean naming & polite concurrency (settings auto-save!)
pnpm run dev -- sync --url https://moodle.example.edu --login --course 12,34 --out .\courses `
  --clean-names --index-folders --index-files --concurrency 4

# 7. Fast repeat sync (~50-75% fewer requests) + share-safe ZIP export
pnpm run dev -- sync --url https://moodle.example.edu --login --course 12,34 --out .\courses `
  --skip-known --zip --zip-name "AI-Course-{date}" --exclude-personal

# 8. Package an already-downloaded archive into a clean ZIP (100% offline, 0 Moodle requests)
pnpm run dev -- zip --out .\courses --zip-name "For-Classmate-{date}" --exclude-personal

# 9. Clean already-archived local files offline (0 Moodle requests; add --dry-run to preview)
pnpm run dev -- cleanup --out .\courses --clean-markdown --clean-headings --clean-prefixes --dry-run
```

### 3. CLI Options Reference

| Flag | Default | Description |
| --- | --- | --- |
| `--url <url>` | `MOODLE_URL` in `.env` | Moodle base URL |
| `--out <dir>` | `./courses` | Output folder (git-ignored) |
| `--cookies <file>` | — | Netscape `Cookies.txt` file |
| `--cookie-header <str>` | — | Raw `Cookie` header string (e.g. `MoodleSession=...`) |
| `--login` | off | Prompt interactively for username & hidden password |
| `--username <user>` | — | Pre-fill username for `--login` |
| `--env-file <file>` | `./.env` | Load settings from a specific `.env` file |
| `--course <id[,id...]>` | all enrolled | Comma-separated or repeated course IDs |
| `--concurrency <n>` | `5` | Parallel downloads (`1–24`; keep `3–5` polite) |
| `--max-file-mb <n>` | `0` (off) | Optional per-file download size limit in MiB (`0` = unlimited; oversized files are skipped cleanly) |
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
| `--clean-names` | off | Clean copy-paste noise, colons & underscores on docs/folders (protects code/data `snake_case`) |
| `--mark-duplicates` / `--no-mark-duplicates` | on | Add read-only `*(same file as <Section>)*` notes in section indexes for identical files (deletes nothing) |
| `--clean-markdown` | off | Clean Markdown body noise (NBSP, blank-line trailing spaces, loose lists, `**1\. `) while keeping code blocks & 2-space hard breaks |
| `--clean-headings` | off | Replace underscores in generated `# Headings` (skips code/data filenames & inline backticks) |
| `--clean-prefixes` | off | Insert missing space after glued academic prefixes (`Week 01What` → `Week 01 What`; never splits camelCase) |
| `--dedupe` | off | Within each course, keep earliest-section copy of identical non-code files (PDFs/slides/docs) and link later indexes to it (protects `.ipynb`/`.py`/`.csv`/`.json`/`.zip`) |
| `--dedupe-labels` | off | Within the same section, suppress Label notes that duplicate a Forum post (≥90% match, ≥120 chars, no unique extra links/files) |
| `--only <types>` / `--skip <types>` | all / none | Filter content types (`resource`, `folder`, `assign`, `page`, `url`, `quiz`, `book`, `forum`, `lesson`, `workshop`, `summaries`, `labels`, `descriptionLinks`) |
| `--match <text>` / `--exclude <text>` | — | Filter items by title, type, or path substring |
| `--fast` | off | Skip activity page expansion during `dry-run` (2 requests/course) |
| `--dry-run` | off | Preview changes without modifying disk (used with the offline `cleanup` command) |
| `--skip-known` | off | Skip re-expanding static modules already verified on disk (still checks `assign`, `forum`, `quiz`, and new items) |
| `--force` | off | Re-download items even if already recorded in manifest/`_audit.json` |
| `--zip` | off | Package `outDir` as a clean `.zip` after `sync` (excludes audit metadata) |
| `--zip-name <template>` | `Moodle-Archive-{date}` | ZIP filename schema (`{name}`, `{course}`, `{date}`, `{datetime}`) |
| `--zip-out <file>` | `./<zip-name>.zip` | Explicit output path for `zip` or `sync --zip` |
| `--exclude-personal` | off | Strip grades, submission status/dates, feedback files, and quiz attempts from the exported ZIP (keeps deadlines) |
| `--log-dir <dir>` | `./logs` | Folder for rotating JSONL run logs (git-ignored) |
| `--log-files <n>` | `4` | Max run log files to keep (`min: 1`, default: `4`) |
| `--log-level <level>` | `info` | `debug`, `info`, `warn`, or `error` |
| `--debug` | off | Shortcut for `--log-level debug` (saves redacted HTML/JSON snapshots) |
| `--yes` / `--accept-live-notice` | off | Acknowledge live-site confirmation prompt in non-interactive shells |
| `--port <port>` | `4310` | Local loopback port for GUI server |

---

## Content Support Matrix

| Moodle Item | Exported As | Notes |
| --- | --- | --- |
| Course, section & subsection summaries | Merged into `<Folder> Index.md` (above `---`) | Empty descriptions show a clean `[!NOTE]` callout; nested `mod_subsection` preserved |
| Labels / text & media areas | `Notes/*.md` | Word-boundary titles; embedded links & `/pluginfile.php/` assets captured |
| Files (`resource`) | Original binary file (or `.html` if uploaded HTML) | Automatically unwraps Embed/Frame/Popup wrapper pages; MIME extension sniffing |
| Folders (`folder`) | Activity subfolder + `Description.md` | Parses inline `.foldertree` with 0 extra requests when shown inline |
| Assignments (`assign`) | `Assessment Instructions.md`, `Graded Feedback.md`, `Brief/`, `Feedback/` | Deadlines, submitted indicator, grade & feedback; **excludes student's own uploaded submission files** |
| Pages (`page`) & Books (`book`) | `.md` (+ optional `.html` snapshot) | Numbered chapters for books |
| URL links (`url`) | `.url` shortcut or `.html` redirect | Strictly `http:` / `https:` only (`javascript:` / `file:` blocked) |
| Quizzes (`quiz`) | `Overview.html` + `Attempt N.html` | Saved when reviewable attempts exist (excluded in share-safe ZIP) |
| Forums (`forum`) | `Description.md` + discussion `.md` (+ optional `.html`) | Capped at 40 threads; empty boilerplate forums noted without creating empty folders |
| Lessons (`lesson`) & Workshops (`workshop`) | `Lesson.md` / `Workshop.md` + attachments | Follows same-origin `pageid=` links with cycle guard |
| Form / poll modules (`feedback`, `choice`, `survey`, `questionnaire`) | Noted **unlinked** in `<Folder> Index.md` | Not fetched or downloaded |

---

## Development & Offline Verification

All automated tests run **100% offline** using synthetic fixtures and local loopback servers (`127.0.0.1:0`):

```powershell
pnpm run typecheck   # Strict TypeScript check (tsc --noEmit)
pnpm test            # 40 offline unit/integration tests (node:test)
pnpm run build       # Compile to dist/ and copy GUI asset
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module responsibilities, HTTP/SSE API routes, data flow, and the security model.

---

## License & Upstream Credits

This standalone Node.js / TypeScript implementation is clean-room code released under the **[MIT License](LICENSE)**.

Inspired by and respectfully crediting the open-source Moodle archiving community:
- [C0D3D3V/Moodle-DL](https://github.com/C0D3D3V/Moodle-DL) (GPL-3.0)
- [marcelreppi/moodle-buddy](https://github.com/marcelreppi/moodle-buddy) (AGPL-3.0)
- [BBBaden-Moodle-userscripts/Download-All-Files](https://github.com/BBBaden-Moodle-userscripts/Download-All-Files) (MIT)
