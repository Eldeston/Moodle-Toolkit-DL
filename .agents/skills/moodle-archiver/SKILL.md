---
name: moodle-archiver
description: >-
  Probe, authenticate, dry-run, sync, and launch the local GUI for the root
  Node.js/TypeScript Moodle Archiver tool. Use when grabbing courses from Moodle
  4.x/4.5+ sites (especially when Mobile Web Services are disabled), checking
  dry-run item counts, importing browser Cookies.txt sessions, or launching the
  local web dashboard GUI.
---

# The Swartz System (Moodle Archiver — Node.js / TypeScript, v1.1.0)

Use this skill for the root tool in `C:\Users\fremf\OneDrive\Desktop\Moodle-DL`.
It works **even when `enablewebservices=0` and `enablemobilewebservice=0`** by using Moodle's normal session cookies + internal AJAX endpoint (`core_courseformat_get_state`) with Cheerio DOM fallback.

## Quick Commands (run from workspace root)

> **Confirmation Gate:** Every live CLI command (`probe`, `courses`, `dry-run`, `sync`) prompts for `yes` before contacting Moodle (non-interactive runs fail closed unless `--yes` is passed after explicit user confirmation). `gui` sends zero Moodle requests on startup and confirms once inside the browser `#confirm-gate` modal.

- **Private `.env` config:** Copy `.env.example` → `.env` (git-ignored) to store defaults and credentials. Prefer `MOODLE_COOKIES_FILE=./Cookies.txt` over storing a raw password.
- **Generated outputs:** Real syncs store all tool metadata inside `<outDir>/.audits/` (`manifest.json`, `site-cache.json`, `requests.json`, `settings.json`, `courses/<Course>.audit.json`, and sesskey-redacted `raw-html/course-<id>/` snapshots; Obsidian-ignored, git-ignored, ZIP-excluded) and write clean Obsidian-ready standard GFM `<Folder> Index.md` files (root, course, section, and subsection — zero `[[wikilinks]]`).

```powershell
# 1. Probe any Moodle site (no login required)
pnpm run dev -- probe --url https://moodle.example.edu

# 2. Launch the local Web GUI (binds strictly to 127.0.0.1:4310)
pnpm run gui -- --url https://moodle.example.edu --out .\courses

# 3. List enrolled courses (via Cookies.txt or interactive --login)
pnpm run dev -- courses --url https://moodle.example.edu --cookies .\Cookies.txt
pnpm run dev -- courses --url https://moodle.example.edu --login

# 4. Dry-run (read-only count + breakdown; never downloads or touches manifest)
pnpm run dev -- dry-run --url https://moodle.example.edu --cookies .\Cookies.txt --out .\courses
pnpm run dev -- dry-run --url https://moodle.example.edu --login --course 12,34 --out .\courses

# 5. Full sync (incremental manifest & raw HTML snapshots saved in .\courses\.audits\)
pnpm run dev -- sync --url https://moodle.example.edu --login --course 12,34 --out .\courses --concurrency 5

# 6. Offline Clean & Reformat (re-renders Markdown from .audits/raw-html/ + applies schema/cleanup, 0 Moodle requests)
pnpm run dev -- cleanup --out .\courses
```

## Offline HTML→Markdown Debugging & Vault Audit Workflow
After one full sync (with **Skip known static modules** off for that pass), every fetched Moodle page is saved verbatim (with `sesskey` redacted) in `<outDir>/.audits/raw-html/course-<id>/` (alongside lightweight `zip-inventory.json` when Course Bulk ZIP is used).
- To test HTML→Markdown parser fixes or reformat filenames/schemas with **0 Moodle requests**, run `pnpm run dev -- cleanup --out .\courses\<site>` (replays `.audits/raw-html/` via `scanCourseFromRawHtml()` and falls back to shared parent `settings.json`).
- Inspect `<outDir>/.audits/requests.json` (`runs[]`) for per-sync `get`/`post`/`total`, `courseZipsUsed`, `folderZipsUsed`, `zipExtracted`, and `zipMissed` telemetry without needing extra live syncs.
- To audit all synced `.md` files for broken links or formatting artifacts without cluttering context, run a short scratch `.mjs` script in `<artifactDir>/scratch/`.

## Options Reference
- `--profile <id>` / `profiles list|add|remove|migrate` — Manage multiple Moodle sites with strictly separate vaults & credentials while sharing Naming/Cleanup toolset defaults (auto-migrates legacy flat `courses/` into `courses/<site-slug>/` with 0 requests).
- `--course <id,id>` — Sync or dry-run only specific course IDs.
- `--yes` / `--accept-live-notice` — Acknowledge the live-site confirmation gate (non-interactive runs only, after explicit user confirmation).
- `--zip` / `--zip-name <tpl>` / `--zip-out <file>` / `--exclude-personal` — Package into a clean `.zip` with date-aware naming and optional personal-progress opt-out (keeps deadlines; works offline via `zip` command).
- `cleanup` command (`--dry-run`, `--clean-markdown`, `--clean-headings`, `--clean-prefixes`, `--dedupe`) — Apply cleanup rules directly to existing local files in `--out` (100% offline, 0 Moodle requests).
- `--max-file-mb <n>` — Optional per-file download size cap in MiB (`0` = unlimited).
- `--env-file <file>` — Load defaults/credentials from a specific `.env` file (default: `./.env`).
- `--fast` — Skip per-activity expansion during `dry-run` for a faster preview (2 requests/course).
- `--skip-known` — Skip re-expanding static modules (`folder`, `page`, `url`, `book`, `lesson`, `workshop`) already archived on disk (honors `duplicateOf` canonical files when `--dedupe` is enabled; still checks `assign`, `forum`, `quiz`, and newly added items).
- `--course-zip` / `--no-course-zip` — Least-request Bulk-ZIP sync (default: ON for `sync`): uses Moodle's Course Bulk ZIP (`downloadcontent.php`, on first sync / `--force` / `>= 3` new static modules) and Folder Bulk ZIP (`download_folder.php`, when `>= 2` files in a folder need downloading). In the GUI, **Reset to Safe Defaults** sets zero-loss Full naming + `Skip known` ON + `Bulk ZIP` ON + `concurrency: 3`.
- `--link-format url|html` — Export Moodle URL resources as Windows `.url` shortcuts (default) or `.html` redirects.
- `--html-snapshots` — Also save standalone `.html` snapshots alongside `.md` pages, books, and forums.
- `--name-source site|original` — Use Moodle display title (default) or server `Content-Disposition` filename as-is.
- `--verbosity full|balanced|compact|minimal` — Naming compactness from most verbose (`full`, default) to shortest Windows paths (`minimal`; `compact`/`minimal` use course shortname and abbreviate academic words while protecting code/data files).
- `--shorten-weeks` — Opt-in shortening of `Week XX` (and multi-week ranges like `Week 3 & Week 5`) → `WXX` using the active separator.
- `--index-folders` / `--no-index-folders` — Prefix sections, subsections, and activity folders with Moodle display order (default: on).
- `--index-files` — Prefix individual files inside folders with Moodle display order.
- `--pad <2|3>` — Zero-padding width for order indices (default: `2`).
- `--prefix-course` — Prepend course label to filenames.
- `--course-label fullname|shortname|custom` — Choose label source for course prefix / `{course}` token.
- `--custom-course <str>` — Custom label when using `--course-label custom`.
- `--separator <str>` — Separator between layered filename parts (default: `" - "`).
- `--template <tpl>` — Unified filename template (`{course}`, `{course_short}`, `{section}`, `{subsection}`, `{week}`, `{week no.}`, `{index}`, `{index:3}`, `{title}`, `{file}`, `{orig}`, `{date}`, plus inline modifiers `:short` / `:N`; per-course short aliases configurable in GUI).
- `--clean-names` — Clean copy-paste noise (`Copy of`, `(1)`, `(2)`, `_copy`, `final_final`).
- `--mark-duplicates` / `--no-mark-duplicates` — Add read-only duplicate badges in section indexes (default: on).
- `--clean-markdown` / `--clean-headings` / `--clean-prefixes` — Opt-in Markdown body, `# Heading` underscore, and glued academic prefix (`Week 01What`) cleanups.
- `--dedupe` / `--dedupe-labels` — Opt-in per-course non-code file deduplication (keeps earliest section, protects code/data files) and same-section Label-vs-Forum duplicate suppression.
- `--only <types>` / `--skip <types>` — Filter content types (matches GUI checkboxes: `resource`, `folder`, `assign`, `page`, `url`, `quiz`, `book`, `forum`, `lesson`, `workshop`, `summaries`, `labels`, `descriptionLinks`).
- `--force` — Re-download items even if already recorded in the manifest / `_audit.json`.
- `--port <n>` — Override local GUI port (default: `4310`).
- `--log-dir <dir>` — Directory for rotating JSONL run logs (default: `./logs`, git-ignored).
- `--log-files <n>` — Number of rotating run log files to keep (min `1`, default `4`).
- `--log-level <level>` — `debug` | `info` | `warn` | `error` (default: `info`).
- `--debug` — Shortcut for `--log-level debug` (also saves redacted HTML/JSON snapshots).

## Build & Verify
```powershell
pnpm run typecheck
pnpm test   # 56/56 offline tests
pnpm run build
```

## Security & Live-Site Safety Rules
- **Warn before any live request:** Before running `probe`, `courses`, `dry-run`, or `sync` against a real Moodle website, explicitly warn the user that live HTTP requests will be sent to their institution's server (and may appear in IT logs or trigger rate-limiting). Keep tests 100% offline.
- Never log, commit, or persist passwords, `MoodleSession` values, `Cookies.txt`, or `courses/`.
- Passwords entered via `--login` or the GUI stay strictly in memory for the login POST and are discarded immediately after capturing the session cookie.
- For sites that *do* enable the Mobile Web Service API, `moodle-course-sync` (`modules/moodle-dl`) remains available as a secondary option.
- The local GUI server rejects foreign `Host`, cross-site `Origin` / `Sec-Fetch-Site`, and non-JSON `POST` requests (`403` / `415`). Open it only via `http://127.0.0.1:<port>` or `http://localhost:<port>`.
