#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { MoodleClient } from './client.js';
import { CookieJar } from './cookies.js';
import { syncCourses } from './downloader.js';
import { loadEnvFile, readEnvConfig } from './env.js';
import {
  DEFAULT_LOG_FILES,
  DEFAULT_LOG_LEVEL,
  clampLogFiles,
  createRunLogger,
  parseLogLevel,
  type RunLogLevel,
  type RunLogger,
} from './logger.js';
import { DEFAULT_REQUEST_WINDOW_DAYS, addRequestHistoryDelta } from './manifest.js';
import { DEFAULT_CONTENT_FILTERS, DEFAULT_NAMING_SETTINGS } from './naming.js';
import { formatBytes } from './paths.js';
import { scanCourse } from './scanner.js';
import { startGuiServer } from './server.js';
import type { ContentFilters, CourseScanResult, CourseSummary, NamingSettings } from './types.js';

interface ParsedArgs {
  command: string;
  url: string;
  outDir: string;
  cookiesPath?: string;
  cookieHeader?: string;
  username?: string;
  envFile?: string;
  login: boolean;
  courseIds: number[];
  concurrency: number;
  linkFormat: 'url' | 'html';
  includeHtmlSnapshots: boolean;
  fast: boolean;
  force: boolean;
  acceptLiveNotice: boolean;
  port: number;
  naming: NamingSettings;
  filters: ContentFilters;
  match?: string;
  exclude?: string;
  logDir: string;
  logFiles: number;
  logLevel: RunLogLevel;
}

function printHelp(): void {
  console.log(`Moodle Archiver (Node.js / TypeScript)

Usage:
  moodle-archiver <command> [options]

Commands:
  probe       Inspect a Moodle site (version, login type, API vs AJAX availability)
  courses     List enrolled courses (requires --cookies or --login)
  dry-run     Scan selected courses and report exact item counts without downloading
  sync        Download courses into --out with incremental manifest tracking
  gui         Launch the local web dashboard GUI (binds strictly to 127.0.0.1)

Options:
  --url <url>             Moodle base URL (required unless MOODLE_URL is set in .env)
  --out <dir>             Output folder (default: ./courses)
  --cookies <file>        Path to Netscape Cookies.txt file
  --cookie-header <str>   Raw Cookie header string (e.g. "MoodleSession=...")
  --login                 Prompt interactively for Moodle username & password
  --username <user>       Username for --login (password is always prompted safely)
  --env-file <file>       Load defaults/credentials from a specific .env file (default: ./.env)
  --course <id[,id...]>   One or more course IDs (repeatable or comma-separated)
  --concurrency <n>       Parallel downloads (default: 5, max: 24)
  --link-format <fmt>     url | html (default: url)
  --html-snapshots        Also save standalone .html snapshots alongside .md pages/books
  --name-source <mode>    site | original (default: site)
  --index-folders         Prefix sections, subsections, and activity folders (default: on)
  --no-index-folders      Disable folder indexing prefixes
  --index-files           Prefix individual files with Moodle order (e.g. "01 Slides.pdf")
  --pad <2|3>             Zero-padding width for indices (default: 2)
  --prefix-course         Prepend course name/shortname to filenames
  --course-label <mode>   fullname | shortname | custom (default: fullname)
  --custom-course <str>   Custom label when --course-label custom
  --separator <str>       Separator between layered filename parts (default: " - ")
  --template <tpl>        Custom template ({course}, {section}, {subsection}, {index}, {title})
  --clean-names           Clean copy-paste noise ("(1)", "(2)", "Copy of", repeated dashes/spaces)
  --only <types>          Download only listed types (comma-separated: resource,folder,assign,page,url,quiz,book,forum,lesson,workshop,summaries,labels,descriptionLinks)
  --skip <types>          Exclude listed types (comma-separated)
  --match <text>          Keep only items whose title, type, or path contains <text>
  --exclude <text>        Exclude items whose title, type, or path contains <text>
  --fast                  Skip per-activity expansion during dry-run (faster preview)
  --force                 Re-download items even if already recorded in manifest
  --yes                   Acknowledge the live-site request notice (non-interactive runs)
  --port <port>           Local port for GUI server (default: 4310)
  --log-dir <dir>         Directory for rotating run logs (default: ./logs)
  --log-files <n>         Number of run log files to keep (min: 1, default: 4)
  --log-level <level>     Log level: debug | info | warn | error (default: info)
  --debug                 Shortcut for --log-level debug (also saves redacted HTML/JSON snapshots)
  -h, --help              Show this help message
`);
}

function parseArgs(argv: string[]): ParsedArgs {
  const envCfg = readEnvConfig();
  const args: ParsedArgs = {
    command: 'help',
    url: envCfg.url ?? '',
    outDir: path.resolve(envCfg.outDir ?? path.join(process.cwd(), 'courses')),
    cookiesPath: envCfg.cookiesFile ? path.resolve(envCfg.cookiesFile) : undefined,
    cookieHeader: envCfg.cookieHeader,
    username: envCfg.username,
    login: false,
    courseIds: envCfg.courseIds ? [...envCfg.courseIds] : [],
    concurrency: envCfg.concurrency ?? 5,
    linkFormat: envCfg.linkFormat ?? 'url',
    includeHtmlSnapshots: Boolean(envCfg.includeHtmlSnapshots),
    fast: false,
    force: false,
    acceptLiveNotice: false,
    port: envCfg.port ?? 4310,
    naming: { ...DEFAULT_NAMING_SETTINGS },
    filters: { ...DEFAULT_CONTENT_FILTERS },
    logDir: path.resolve(envCfg.logDir ?? path.join(process.cwd(), 'logs')),
    logFiles: envCfg.logFiles ?? DEFAULT_LOG_FILES,
    logLevel: envCfg.logLevel ?? DEFAULT_LOG_LEVEL,
  };

  const explicitCourses: number[] = [];
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) {
    args.command = rest.shift()!.toLowerCase();
  }

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    const next = () => rest[++i] ?? '';
    switch (token) {
      case '-h':
      case '--help':
        args.command = 'help';
        return args;
      case '--url':
        args.url = next();
        break;
      case '--out':
        args.outDir = path.resolve(next());
        break;
      case '--cookies':
        args.cookiesPath = path.resolve(next());
        break;
      case '--cookie-header':
        args.cookieHeader = next();
        break;
      case '--login':
        args.login = true;
        break;
      case '--username':
        args.username = next();
        args.login = true;
        break;
      case '--env-file':
        args.envFile = path.resolve(next());
        break;
      case '--course':
        for (const piece of next().split(',')) {
          const n = Number(piece.trim());
          if (Number.isInteger(n) && n > 0) explicitCourses.push(n);
        }
        break;
      case '--concurrency':
        args.concurrency = Math.max(1, Math.min(24, Number(next()) || 5));
        break;
      case '--link-format': {
        const fmt = next().toLowerCase();
        args.linkFormat = fmt === 'html' ? 'html' : 'url';
        break;
      }
      case '--html-snapshots':
        args.includeHtmlSnapshots = true;
        break;
      case '--name-source':
        args.naming.fileNameSource = next().toLowerCase() === 'original' ? 'original' : 'site';
        break;
      case '--index-folders':
        args.naming.indexFolders = true;
        break;
      case '--no-index-folders':
        args.naming.indexFolders = false;
        break;
      case '--index-files':
        args.naming.indexFiles = true;
        break;
      case '--pad':
        args.naming.indexPadWidth = Number(next()) === 3 ? 3 : 2;
        break;
      case '--prefix-course':
        args.naming.prefixWithCourse = true;
        break;
      case '--course-label': {
        const mode = next().toLowerCase();
        args.naming.courseLabelMode = mode === 'shortname' || mode === 'custom' ? mode : 'fullname';
        break;
      }
      case '--custom-course':
        args.naming.customCourseLabel = next();
        args.naming.courseLabelMode = 'custom';
        break;
      case '--separator':
        args.naming.separator = next();
        break;
      case '--template':
        args.naming.customTemplate = next();
        break;
      case '--clean-names':
        args.naming.cleanHumanNoise = true;
        break;
      case '--only': {
        const allow = new Set(next().split(',').map((s) => s.trim()));
        for (const key of Object.keys(args.filters) as Array<keyof ContentFilters>) {
          args.filters[key] = allow.has(key);
        }
        break;
      }
      case '--skip': {
        for (const raw of next().split(',')) {
          const key = raw.trim() as keyof ContentFilters;
          if (key in args.filters) args.filters[key] = false;
        }
        break;
      }
      case '--match':
        args.match = next().trim().toLowerCase() || undefined;
        break;
      case '--exclude':
        args.exclude = next().trim().toLowerCase() || undefined;
        break;
      case '--fast':
        args.fast = true;
        break;
      case '--force':
        args.force = true;
        break;
      case '-y':
      case '--yes':
      case '--accept-live-notice':
        args.acceptLiveNotice = true;
        break;
      case '--port':
        args.port = Number(next()) || 4310;
        break;
      case '--log-dir':
        args.logDir = path.resolve(next());
        break;
      case '--log-files':
        args.logFiles = clampLogFiles(next());
        break;
      case '--log-level': {
        const parsed = parseLogLevel(next());
        if (!parsed) throw new Error('Invalid --log-level (use debug, info, warn, or error).');
        args.logLevel = parsed;
        break;
      }
      case '--debug':
        args.logLevel = 'debug';
        break;
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  if (explicitCourses.length > 0) {
    args.courseIds = explicitCourses;
  }

  return args;
}

async function promptHidden(promptText: string): Promise<string> {
  if (!input.isTTY) {
    const rl = readline.createInterface({ input, output });
    const answer = await rl.question(promptText);
    rl.close();
    return answer;
  }
  return new Promise<string>((resolve) => {
    output.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        output.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        output.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function createAuthenticatedClient(args: ParsedArgs, logger: RunLogger): Promise<MoodleClient> {
  const envCfg = readEnvConfig();
  if (args.cookiesPath) {
    const jar = await CookieJar.fromNetscapeFile(args.cookiesPath);
    const client = new MoodleClient({ baseUrl: args.url, cookieJar: jar, logger });
    const session = await client.checkSession();
    if (!session.authenticated) {
      throw new Error('Loaded Cookies.txt, but Moodle redirected to login (session expired or invalid).');
    }
    return client;
  }

  if (args.cookieHeader) {
    const jar = CookieJar.fromHeaderString(args.cookieHeader, args.url);
    const client = new MoodleClient({ baseUrl: args.url, cookieJar: jar, logger });
    const session = await client.checkSession();
    if (!session.authenticated) {
      throw new Error('Cookie header rejected (session expired or invalid).');
    }
    return client;
  }

  if (!args.login && envCfg.username && envCfg.password) {
    const client = new MoodleClient({ baseUrl: args.url, logger });
    const res = await client.loginWithPassword(envCfg.username, envCfg.password);
    if (!res.ok) {
      throw new Error(`.env login failed: ${res.message}`);
    }
    return client;
  }

  if (args.login) {
    const client = new MoodleClient({ baseUrl: args.url, logger });
    let username = args.username;
    if (!username) {
      const rl = readline.createInterface({ input, output });
      username = (await rl.question('Moodle Username: ')).trim();
      rl.close();
    }
    const password = envCfg.password && !input.isTTY ? envCfg.password : await promptHidden('Moodle Password: ');
    const res = await client.loginWithPassword(username, password);
    if (!res.ok) {
      throw new Error(res.message);
    }
    return client;
  }

  throw new Error(
    'Authentication required: configure .env (MOODLE_USERNAME/MOODLE_PASSWORD or MOODLE_COOKIES_FILE), or pass --cookies / --login.',
  );
}

async function resolveSelectedCourses(client: MoodleClient, courseIds: number[]): Promise<CourseSummary[]> {
  const all = await client.listCourses();
  if (courseIds.length === 0) return all;
  return courseIds.map(
    (id) =>
      all.find((c) => c.id === id) ?? {
        id,
        fullname: `Course ${id}`,
        viewUrl: `${client.baseUrl}/course/view.php?id=${id}`,
      },
  );
}

async function requireLiveSiteConfirmation(targetUrl: string, command: string, preAccepted: boolean): Promise<void> {
  const extra =
    command === 'dry-run'
      ? '\n  Note: A full dry-run still sends HTTP GET requests to activity pages (use --fast for 2 requests/course).'
      : command === 'gui'
        ? '\n  Note: Dashboard actions (Probe, Sign In, Dry-Run, Sync) send real HTTP requests to your Moodle site.'
        : '';

  console.warn(
    `\n[IMPORTANT] Live Moodle Site Confirmation & Liability Notice\n` +
      `  Target:  ${targetUrl}\n` +
      `  Command: ${command}\n` +
      `  This is solely a student convenience tool containing no Moodle data or access-control bypasses.\n` +
      `  It sends real HTTP requests to your institution's server (may be logged or rate-limited by IT).\n` +
      `  You are solely responsible for how you use it and for complying with institutional policies & law.\n` +
      `  The author, maintainers, and contributors accept NO liability for legal, academic, or other damages.` +
      `${extra}\n`,
  );

  if (preAccepted) return;

  if (!input.isTTY) {
    throw new Error(
      'Confirmation required before contacting a live Moodle site or launching the GUI. Re-run interactively or pass --yes.',
    );
  }

  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question('Type "yes" to acknowledge and continue: ')).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      throw new Error('Cancelled by user.');
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const envFlagIdx = rawArgv.indexOf('--env-file');
  const explicitEnvPath = envFlagIdx >= 0 ? rawArgv[envFlagIdx + 1] : undefined;
  await loadEnvFile(explicitEnvPath);

  const args = parseArgs(rawArgv);

  if (args.command === 'help') {
    printHelp();
    return;
  }

  if (args.command === 'probe') {
    if (!args.url.trim()) throw new Error('Moodle URL required: pass --url https://moodle.example.edu or set MOODLE_URL in .env.');
    await requireLiveSiteConfirmation(args.url, 'probe', args.acceptLiveNotice);
    const logger = createRunLogger({ dir: args.logDir, maxFiles: args.logFiles, level: args.logLevel, label: 'probe' });
    try {
      const client = new MoodleClient({ baseUrl: args.url, logger });
      const info = await client.probe();
      console.log(`Site:            ${info.siteName} (${info.baseUrl})`);
      console.log(`Reachable:       ${info.reachable ? 'yes' : 'no'}`);
      console.log(`Moodle version:  ${info.moodleVersion ?? 'unknown'}`);
      console.log(`Login type:      ${info.loginType ?? 'unknown'}`);
      console.log(`Web services:    ${info.enableWebServices ? 'enabled' : 'disabled'}`);
      console.log(`Mobile API:      ${info.enableMobileWebService ? 'enabled' : 'disabled'}`);
      console.log(`Recommended:     ${info.recommendedMode}`);
      for (const note of info.notes) {
        console.log(`  - ${note}`);
      }
      const rolling = await addRequestHistoryDelta(args.outDir, client.stats, DEFAULT_REQUEST_WINDOW_DAYS);
      console.log(
        `Requests sent:   ${client.stats.get} GET, ${client.stats.post} POST (${client.stats.total} total) | ${DEFAULT_REQUEST_WINDOW_DAYS}d rolling: ${rolling.total} | Moodle ${info.moodleVersion ?? 'unknown'} | Mobile API: ${info.enableMobileWebService ? 'enabled' : 'disabled'}`,
      );
      if (logger.filePath) console.log(`Log file:        ${logger.filePath}`);
      return;
    } finally {
      logger.close();
    }
  }

  if (args.command === 'gui') {
    const logger = createRunLogger({ dir: args.logDir, maxFiles: args.logFiles, level: args.logLevel, label: 'gui' });
    const { url } = await startGuiServer({
      port: args.port,
      defaultUrl: args.url,
      outDir: args.outDir,
      logger,
      logFiles: args.logFiles,
      logLevel: args.logLevel,
    });
    console.log(`Moodle Archiver GUI running at ${url}`);
    console.log(`Output folder: ${args.outDir}`);
    if (logger.filePath) console.log(`Log file: ${logger.filePath} (keeping up to ${args.logFiles}, level: ${args.logLevel})`);
    console.log('No requests are sent to Moodle until you confirm the agreement modal inside the browser GUI.');
    console.log('Press Ctrl+C to stop.');
    return;
  }

  if (args.command === 'courses') {
    if (!args.url.trim()) throw new Error('Moodle URL required: pass --url https://moodle.example.edu or set MOODLE_URL in .env.');
    await requireLiveSiteConfirmation(args.url, 'courses', args.acceptLiveNotice);
    const logger = createRunLogger({ dir: args.logDir, maxFiles: args.logFiles, level: args.logLevel, label: 'courses' });
    try {
      const client = await createAuthenticatedClient(args, logger);
      const courses = await client.listCourses();
      if (courses.length === 0) {
        console.log('No enrolled courses found.');
        return;
      }
      for (const c of courses) {
        console.log(`[${c.id}] ${c.fullname}${c.category ? ` (${c.category})` : ''}`);
      }
      const rolling = await addRequestHistoryDelta(args.outDir, client.stats, DEFAULT_REQUEST_WINDOW_DAYS);
      console.log(
        `Requests sent: ${client.stats.get} GET, ${client.stats.post} POST (${client.stats.total} total) | ${DEFAULT_REQUEST_WINDOW_DAYS}d rolling: ${rolling.total}`,
      );
      if (logger.filePath) console.log(`Log file: ${logger.filePath}`);
      return;
    } finally {
      logger.close();
    }
  }

  if (args.command === 'dry-run' || args.command === 'sync') {
    if (!args.url.trim()) throw new Error('Moodle URL required: pass --url https://moodle.example.edu or set MOODLE_URL in .env.');
    const isDryRun = args.command === 'dry-run';
    await requireLiveSiteConfirmation(args.url, args.command, args.acceptLiveNotice);
    const logger = createRunLogger({ dir: args.logDir, maxFiles: args.logFiles, level: args.logLevel, label: args.command });
    try {
      const client = await createAuthenticatedClient(args, logger);
      const selected = await resolveSelectedCourses(client, args.courseIds);
      if (selected.length === 0) {
        console.log('No courses selected or found.');
        return;
      }

      const scans: CourseScanResult[] = [];
      for (const course of selected) {
        console.log(`Scanning [${course.id}] ${course.fullname}...`);
        const scan = await scanCourse(client, course, {
          expandActivities: !args.fast,
          linkFormat: args.linkFormat,
          includeHtmlSnapshots: args.includeHtmlSnapshots,
          naming: args.naming,
          filters: args.filters,
        });
        scans.push(scan);
      }

      let selectedKeys: string[] | undefined;
      if (args.match || args.exclude) {
        selectedKeys = scans
          .flatMap((s) => s.items)
          .filter((it) => {
            const hay = `${it.title} ${it.moduleType} ${it.relativePath}`.toLowerCase();
            if (args.match && !hay.includes(args.match)) return false;
            if (args.exclude && hay.includes(args.exclude)) return false;
            return true;
          })
          .map((it) => it.key);
      }

      const summary = await syncCourses(client, scans, {
        outDir: args.outDir,
        dryRun: isDryRun,
        concurrency: args.concurrency,
        force: args.force,
        linkFormat: args.linkFormat,
        includeHtmlSnapshots: args.includeHtmlSnapshots,
        naming: args.naming,
        selectedKeys,
        onProgress: (ev) => {
          if (ev.phase === 'item-done') {
            console.log(`  [${ev.completed}/${ev.total}] Saved: ${ev.savedPath}`);
          } else if (ev.phase === 'item-skip') {
            console.log(`  [${ev.completed}/${ev.total}] Skipped (unchanged): ${ev.item?.title}`);
          } else if (ev.phase === 'item-error') {
            console.error(`  [${ev.completed}/${ev.total}] FAILED: ${ev.item?.title} — ${ev.error}`);
          }
        },
      });

      console.log('');
      console.log(isDryRun ? '=== DRY RUN SUMMARY (nothing downloaded, manifest untouched) ===' : '=== SYNC SUMMARY ===');
      for (const report of summary.courses) {
        const types = Object.entries(report.byModuleType)
          .map(([k, v]) => `${k}: ${v}`)
          .join(', ');
        console.log(
          `Course [${report.courseId}] ${report.courseName} [${report.source}]: ${report.totalItems} items (${report.newItems} new, ${report.modifiedItems} modified, ${report.unchangedItems} unchanged), ${report.sectionCount} sections / ${report.subsectionCount} subsections, known size: ${formatBytes(report.knownBytes)}`,
        );
        if (types) console.log(`  Breakdown: ${types}`);
        for (const w of report.warnings) console.log(`  Warning: ${w}`);
      }
      if (!isDryRun) {
        console.log(
          `Done in ${(summary.durationMs / 1000).toFixed(1)}s — downloaded: ${summary.downloaded}, skipped: ${summary.skipped}, failed: ${summary.failed}, written: ${formatBytes(summary.bytesWritten)}`,
        );
      }
      const rolling = await addRequestHistoryDelta(args.outDir, client.stats, DEFAULT_REQUEST_WINDOW_DAYS);
      console.log(
        `Requests sent: ${client.stats.get} GET, ${client.stats.post} POST (${client.stats.total} total) | ${DEFAULT_REQUEST_WINDOW_DAYS}d rolling: ${rolling.total}`,
      );
      if (logger.filePath) console.log(`Log file: ${logger.filePath}`);
      if (summary.failed > 0) process.exitCode = 1;
      return;
    } finally {
      logger.close();
    }
  }

  throw new Error(`Unknown command "${args.command}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
