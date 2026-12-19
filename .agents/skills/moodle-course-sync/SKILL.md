---
name: moodle-course-sync
description: >-
  Initialize, dry-run, inspect, and download Moodle course files using the local
  Moodle-DL reference module in modules/moodle-dl. Use when setting up Moodle
  login/config, checking how many files are available to download with --dry-run,
  debugging Moodle API responses, or syncing courses into the git-ignored courses/
  folder with nested sections and descriptions preserved.
---

# Moodle Course Sync Workflow

Use this workflow for Moodle sites that **allow** the Moodle Mobile Web Service API (`enablewebservices=1`, `enablemobilewebservice=1`).

> **Note for Moodle sites with Mobile Web Services disabled:** When `enablewebservices=0` and `enablemobilewebservice=0`, `moodle-dl --init` will fail with `enablewsdescription`. Use the root `moodle-archiver` tool (browser session + `core_courseformat_get_state` / DOM fallback) instead.

## Key Paths
- **Executable:** `C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe` (editable-linked to `modules\moodle-dl`)
- **Target Course Folder (git-ignored):** `C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses`
- **Config / DB location:** stored inside `courses/` (`config.json`, `moodle_state.db`). Never print, commit, or share tokens/credentials.

## Step 1: Initialize (First Time Only)
Ensure `courses/` exists, then run `--init` (add `--sso` if the institution uses SSO/OAuth):

```powershell
New-Item -ItemType Directory -Force -Path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses" | Out-Null

# Standard login
& "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe" --init --path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses"

# Or with SSO/OAuth
& "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe" --init --sso --path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses"
```

When prompted, select your target courses and enable: **descriptions**, **links in descriptions**, **submissions**, **forums**, **books**, **quizzes**, **lessons**, and **workshops**.

## Step 2: Dry-Run (Read-Only File Count Check)
Unlike `-wdf` (`--without-downloading-files`), `--dry-run` **does not** modify `moodle_state.db`, download files, or send notifications:

```powershell
& "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe" --dry-run -mplw --path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses"
```

If the API returns unexpected structure, inspect raw responses with:
```powershell
& "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe" --log-responses --path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses"
```

## Step 3: Download Courses
```powershell
& "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\.venv\Scripts\moodle-dl.exe" -mplw --path "C:\Users\fremf\OneDrive\Desktop\Moodle-DL\courses"
```

## Notes
- **Nested subsections:** Local patches in `modules/moodle-dl` nest `mod_subsection` folders under `Parent Section / Subsection` and strip raw HTML tags from folder names.
- **Streaming video:** `ffmpeg` is not installed on `PATH`; pass `-iye` to skip failed `yt-dlp` downloads if needed.
