#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { cleanExistingArchive, describeCleanupRisks, purgeArchivedCourses } from './archive/cleanup.js';
import { MoodleClient } from './moodle/client.js';
import { CookieJar } from './moodle/cookies.js';
import { syncCourses } from './archive/downloader.js';
import { loadEnvFile, readEnvConfig } from './core/env.js';
import {
  DEFAULT_LOG_FILES,
  DEFAULT_LOG_LEVEL,
  clampLogFiles,
  createRunLogger,
  parseLogLevel,
  type RunLogLevel,
  type RunLogger,
} from './core/logger.js';
import {
  DEFAULT_REQUEST_WINDOW_DAYS,
  addRequestHistoryDelta,
  loadSavedPreferences,
  savePreferences,
} from './archive/manifest.js';
import { DEFAULT_CLEANUP_SETTINGS, DEFAULT_CONTENT_FILTERS, DEFAULT_NAMING_SETTINGS, resolveVerbosity } from './archive/naming.js';
import { formatBytes } from './core/paths.js';
import {
  deleteProfile,
  detectFlatArchive,
  loadProfilesRegistry,
  migrateFlatCoursesToSiteFolder,
  resolveEffectiveSettingsDir,
  upsertProfile,
} from './archive/profiles.js';
import { scanCourse } from './moodle/scanner.js';
import { startGuiServer } from './server.js';
import { DEFAULT_ZIP_NAME_TEMPLATE, createCleanZipFile, formatZipFilename } from './archive/zip.js';
import type { CleanupSettings, ContentFilters, CourseScanResult, CourseSummary, NamingSettings } from './core/types.js';

interface ParsedArgs {
  command: string;
  subcommand?: string;
  profileId?: string;
  profileLabel?: string;
  url: string;
  outDir: string;
  cookiesPath?: string;
  cookieHeader?: string;
  username?: string;
  envFile?: string;
  login: boolean;
  courseIds: number[];
  concurrency: number;
  maxFileSizeMb: number;
  linkFormat: 'url' | 'html';
  includeHtmlSnapshots: boolean;
  fast: boolean;
  dryRunFlag: boolean;
  skipKnown: boolean;
  force: boolean;
  useCourseZip: boolean;
  acceptLiveNotice: boolean;
  port: number;
  naming: NamingSettings;
  filters: ContentFilters;
  cleanup: CleanupSettings;
  match?: string;
  exclude?: string;
  logDir: string;
  logFiles: number;
  logLevel: RunLogLevel;
  zip: boolean;
  zipOut?: string;
  zipName?: string;
  excludePersonal: boolean;
  explicitFlags: Set<string>;
}

function printHelp(): void {
  console.log(`The Swartz System (v1.1.0) — Student-First Moodle Learning-Materials Organizer (Node.js / TypeScript)

Usage:
  moodle-archiver <command> [options]

Commands:
  probe       Inspect a Moodle site (version, login type, API vs AJAX availability)
  courses     List enrolled courses (requires --cookies or --login)
  dry-run     Scan selected courses and report exact item counts without downloading
  sync        Download courses into --out with incremental manifest tracking
  cleanup     Apply configured cleanup rules to existing local files in --out (100% offline, 0 requests)
  purge       Delete pulled course folders & manifest in --out (keeps site probe cache, request history & settings)
  zip         Package archived courses in --out as a clean .zip (no audit/tool metadata, offline)
  profiles    Manage multi-Moodle site profiles (list | add | remove | migrate)
  gui         Launch the local web dashboard GUI (binds strictly to 127.0.0.1)

Options:
  --profile <id>          Use a saved multi-Moodle site profile from .moodle-archiver-profiles.json
  --label <name>          Display label when adding/migrating a site profile
  --url <url>             Moodle base URL (required unless MOODLE_URL is set in .env)
  --out <dir>             Output folder (default: ./courses)
  --cookies <file>        Path to Netscape Cookies.txt file
  --cookie-header <str>   Raw Cookie header string (e.g. "MoodleSession=...")
  --login                 Prompt interactively for Moodle username & password
  --username <user>       Username for --login (password is always prompted safely)
  --env-file <file>       Load defaults/credentials from a specific .env file (default: ./.env)
  --course <id[,id...]>   One or more course IDs (repeatable or comma-separated)
  --concurrency <n>       Parallel downloads (default: 5, max: 24)
  --max-file-mb <n>       Optional per-file download size limit in MiB (default: 0 = unlimited)
  --link-format <fmt>     url | html (default: url)
  --html-snapshots        Also save standalone .html snapshots alongside .md pages/books
  --name-source <mode>    site | original (default: site)
  --verbosity <level>     Naming compactness: full | balanced | compact | minimal (default: full)
  --shorten-weeks         Opt-in: shorten "Week XX" / "Week X & Week Y" to "WXX" / "WXX & WYY" (default: off)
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
  --mark-duplicates       Add read-only duplicate badges in section indexes (default: on; --no-mark-duplicates to disable)
  --clean-markdown        Clean Markdown body noise (NBSP, trailing spaces, loose lists, escaped bold dots)
  --clean-headings        Clean underscores in generated # Headings (skips code filenames & backticks)
  --clean-prefixes        Space glued academic prefixes like "Week 01What" -> "Week 01 What"
  --dedupe                Deduplicate identical non-code files per course (keeps earliest section, links later indexes)
  --dedupe-labels         Suppress same-section Label notes that duplicate a Forum post (>=90% match, no unique links)
  --only <types>          Download only listed types (comma-separated: resource,folder,assign,page,url,quiz,book,forum,lesson,workshop,summaries,labels,descriptionLinks)
  --skip <types>          Exclude listed types (comma-separated)
  --match <text>          Keep only items whose title, type, or path contains <text>
  --exclude <text>        Exclude items whose title, type, or path contains <text>
  --fast                  Skip per-activity expansion during dry-run (faster preview)
  --dry-run               Preview changes without modifying disk (used with the offline cleanup command)
  --skip-known            Skip re-expanding static modules (folder/page/url/book/lesson/workshop) already archived on disk
  --force                 Re-download items even if already recorded in manifest
  --yes                   Acknowledge the live-site request notice (non-interactive runs)
  --zip                   Package the output folder as a clean .zip after sync (excludes audit metadata)
  --zip-out <file>        Output .zip file path (overrides --zip-name location)
  --zip-name <template>   ZIP filename schema: {name}, {course}, {date}, {datetime} (default: Moodle-Archive-{date})
  --exclude-personal      Opt out personal progress/grades/submission dates from ZIP (deadlines are kept)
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
    maxFileSizeMb: 0,
    linkFormat: envCfg.linkFormat ?? 'url',
    includeHtmlSnapshots: Boolean(envCfg.includeHtmlSnapshots),
    fast: false,
    dryRunFlag: false,
    skipKnown: false,
    force: false,
    useCourseZip: true,
    acceptLiveNotice: false,
    port: envCfg.port ?? 4310,
    naming: { ...DEFAULT_NAMING_SETTINGS },
    filters: { ...DEFAULT_CONTENT_FILTERS },
    cleanup: { ...DEFAULT_CLEANUP_SETTINGS },
    logDir: path.resolve(envCfg.logDir ?? path.join(process.cwd(), 'logs')),
    logFiles: envCfg.logFiles ?? DEFAULT_LOG_FILES,
    logLevel: envCfg.logLevel ?? DEFAULT_LOG_LEVEL,
    zip: false,
    excludePersonal: false,
    explicitFlags: new Set<string>(),
  };

  const explicitCourses: number[] = [];
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) {
    args.command = rest.shift()!.toLowerCase();
  }
  if (args.command === 'profiles' && rest[0] && !rest[0].startsWith('-')) {
    args.subcommand = rest.shift()!.toLowerCase();
  }

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    args.explicitFlags.add(token);
    const next = () => rest[++i] ?? '';
    switch (token) {
      case '-h':
      case '--help':
        args.command = 'help';
        return args;
      case '--profile':
        args.profileId = next().trim() || undefined;
        break;
      case '--label':
        args.profileLabel = next().trim() || undefined;
        break;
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
      case '--max-file-mb': {
        const mb = Number(next());
        args.maxFileSizeMb = Number.isFinite(mb) && mb > 0 ? Math.min(10_240, Math.round(mb * 10) / 10) : 0;
        break;
      }
      case '--dry-run':
        args.dryRunFlag = true;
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
      case '--verbosity':
        args.naming.verbosity = resolveVerbosity(next().toLowerCase());
        break;
      case '--shorten-weeks':
        args.naming.shortenWeekLabels = true;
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
      case '--mark-duplicates':
        args.cleanup.markDuplicates = true;
        break;
      case '--no-mark-duplicates':
        args.cleanup.markDuplicates = false;
        break;
      case '--clean-markdown':
        args.cleanup.cleanMarkdownBody = true;
        break;
      case '--no-clean-markdown':
        args.cleanup.cleanMarkdownBody = false;
        break;
      case '--clean-headings':
        args.cleanup.cleanHeadingUnderscores = true;
        break;
      case '--no-clean-headings':
        args.cleanup.cleanHeadingUnderscores = false;
        break;
      case '--clean-prefixes':
        args.cleanup.cleanGluedPrefixes = true;
        break;
      case '--no-clean-prefixes':
        args.cleanup.cleanGluedPrefixes = false;
        break;
      case '--dedupe':
        args.cleanup.dedupeFiles = true;
        break;
      case '--no-dedupe':
        args.cleanup.dedupeFiles = false;
        break;
      case '--dedupe-labels':
        args.cleanup.dedupeSectionLabels = true;
        break;
      case '--no-dedupe-labels':
        args.cleanup.dedupeSectionLabels = false;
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
      case '--skip-known':
        args.skipKnown = true;
        break;
      case '--force':
        args.force = true;
        break;
      case '--course-zip':
        args.useCourseZip = true;
        break;
      case '--no-course-zip':
        args.useCourseZip = false;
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
      case '--zip':
        args.zip = true;
        break;
      case '--zip-out':
        args.zip = true;
        args.zipOut = path.resolve(next());
        break;
      case '--zip-name':
        args.zip = true;
        args.zipName = next();
        break;
      case '--exclude-personal':
        args.excludePersonal = true;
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
      ? '\n  Tip: A full dry-run still reads activity pages (use --fast for 2 requests/course, or --skip-known on repeat runs).'
      : '';

  console.warn(
    `\n[Notice] Connecting to Moodle (${command})\n` +
      `  Target: ${targetUrl}\n` +
      `  This sends HTTP requests to your Moodle site using your own account.\n` +
      `  Keep concurrency modest (3-5) and follow your institution's guidelines. Provided as-is (MIT).` +
      `${extra}\n`,
  );

  if (preAccepted) return;

  if (!input.isTTY) {
    throw new Error(
      'Confirmation required before connecting to a Moodle site. Re-run interactively or pass --yes.',
    );
  }

  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question('Type "yes" to continue: ')).trim().toLowerCase();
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
  const profileFlagIdx = rawArgv.indexOf('--profile');
  const explicitProfileId = profileFlagIdx >= 0 ? rawArgv[profileFlagIdx + 1] : undefined;

  const isProfilesCmd = (rawArgv[0] ?? '').toLowerCase() === 'profiles';
  const activeProfile = explicitProfileId
    ? (await loadProfilesRegistry(process.cwd())).profiles.find((p) => p.id === explicitProfileId)
    : undefined;
  if (explicitProfileId && !activeProfile && !isProfilesCmd) {
    throw new Error(`Unknown site profile "${explicitProfileId}". Run "profiles list" to see available profiles.`);
  }
  await loadEnvFile(explicitEnvPath ?? activeProfile?.envFile);

  const args = parseArgs(rawArgv);
  if (activeProfile) {
    if (!args.explicitFlags.has('--url') && activeProfile.baseUrl) args.url = activeProfile.baseUrl;
    if (!args.explicitFlags.has('--out') && activeProfile.outDir) args.outDir = activeProfile.outDir;
    if (!args.explicitFlags.has('--cookies') && activeProfile.cookiesFile) {
      args.cookiesPath = path.resolve(activeProfile.cookiesFile);
    }
  }
  const effectiveSettingsDir = resolveEffectiveSettingsDir(process.cwd(), activeProfile, args.outDir);

  if (args.command === 'help') {
    printHelp();
    return;
  }

  if (args.command === 'profiles') {
    const sub = args.subcommand ?? 'list';
    const rootDir = process.cwd();
    const defaultCoursesDir = path.resolve(rootDir, 'courses');
    if (sub === 'list') {
      const reg = await loadProfilesRegistry(rootDir);
      const flat = await detectFlatArchive(defaultCoursesDir);
      if (reg.profiles.length === 0) {
        console.log('No multi-Moodle site profiles configured yet (using default flat ./courses mode).');
      } else {
        console.log(`Configured Moodle site profiles (${reg.profiles.length}):`);
        for (const p of reg.profiles) {
          const active = reg.activeProfileId === p.id ? ' [active]' : '';
          const mode = p.useSharedSettings ? 'shared toolset' : 'site-override toolset';
          console.log(`  - ${p.id}${active}: ${p.label} | ${p.baseUrl} -> ${p.outDir} (${mode})`);
        }
      }
      if (flat.isFlat) {
        console.log(
          `\nDetected legacy flat courses directly inside ${defaultCoursesDir} (${flat.courseFolders.length} course(s)). Run "profiles migrate" to move them into a dedicated site subfolder (0 requests).`,
        );
      }
      return;
    }
    if (sub === 'migrate') {
      const targetCourses = args.explicitFlags.has('--out') ? args.outDir : defaultCoursesDir;
      const res = await migrateFlatCoursesToSiteFolder(targetCourses, {
        siteSlug: args.profileId,
        label: args.profileLabel,
        fallbackBaseUrl: args.url,
        rootSettingsDir: rootDir,
        profilesRootDir: rootDir,
        envFile: args.envFile,
        cookiesFile: args.cookiesPath,
      });
      if (!res.migrated) {
        console.log(`No flat courses found directly in ${targetCourses}. Nothing to migrate.`);
        return;
      }
      console.log(
        `Migrated ${res.movedItems.length} item(s) into ${res.targetOutDir} (0 Moodle requests)${res.promotedSharedSettings ? ' and promoted shared toolset settings' : ''}.`,
      );
      if (res.profile) {
        console.log(`Registered site profile "${res.profile.id}" (${res.profile.baseUrl}).`);
      }
      return;
    }
    if (sub === 'add') {
      if (!args.url.trim()) {
        throw new Error('Provide --url https://moodle.example.edu when adding a site profile.');
      }
      const flat = await detectFlatArchive(defaultCoursesDir);
      if (flat.isFlat) {
        const mig = await migrateFlatCoursesToSiteFolder(defaultCoursesDir, {
          fallbackBaseUrl: flat.baseUrl,
          rootSettingsDir: rootDir,
          profilesRootDir: rootDir,
        });
        if (mig.migrated) {
          console.log(
            `Auto-migrated existing flat courses into ${mig.targetOutDir} (${mig.movedItems.length} item(s), 0 requests).`,
          );
        }
      }
      const { profile } = await upsertProfile(
        rootDir,
        {
          id: args.profileId,
          label: args.profileLabel,
          baseUrl: args.url,
          outDir: args.explicitFlags.has('--out') ? args.outDir : undefined,
          envFile: args.envFile,
          cookiesFile: args.cookiesPath,
          useSharedSettings: true,
          setActive: true,
        },
        defaultCoursesDir,
      );
      console.log(`Saved site profile "${profile.id}" (${profile.label}): ${profile.baseUrl} -> ${profile.outDir}`);
      return;
    }
    if (sub === 'remove' || sub === 'delete') {
      const targetId = args.profileId;
      if (!targetId) throw new Error('Specify --profile <id> to remove.');
      await deleteProfile(rootDir, targetId);
      console.log(`Removed site profile "${targetId}" from registry (local files untouched).`);
      return;
    }
    throw new Error(`Unknown profiles subcommand: ${sub} (use list, add, remove, or migrate).`);
  }

  if (args.command === 'cleanup') {
    const saved =
      (await loadSavedPreferences(effectiveSettingsDir)) ??
      (await loadSavedPreferences(args.outDir)) ??
      (await loadSavedPreferences(path.dirname(args.outDir)));
    if (saved) {
      const f = args.explicitFlags;
      if (!f.has('--name-source')) args.naming.fileNameSource = saved.naming.fileNameSource;
      if (!f.has('--verbosity')) args.naming.verbosity = saved.naming.verbosity;
      if (!f.has('--shorten-weeks')) args.naming.shortenWeekLabels = saved.naming.shortenWeekLabels;
      if (!f.has('--index-folders') && !f.has('--no-index-folders')) args.naming.indexFolders = saved.naming.indexFolders;
      if (!f.has('--index-files')) args.naming.indexFiles = saved.naming.indexFiles;
      if (!f.has('--pad')) args.naming.indexPadWidth = saved.naming.indexPadWidth;
      if (!f.has('--prefix-course')) args.naming.prefixWithCourse = saved.naming.prefixWithCourse;
      if (!f.has('--course-label') && !f.has('--custom-course')) args.naming.courseLabelMode = saved.naming.courseLabelMode;
      if (!f.has('--custom-course')) args.naming.customCourseLabel = saved.naming.customCourseLabel;
      if (!f.has('--separator')) args.naming.separator = saved.naming.separator;
      if (!f.has('--template')) args.naming.customTemplate = saved.naming.customTemplate;
      if (saved.naming.folderTemplate !== undefined) args.naming.folderTemplate = saved.naming.folderTemplate;
      if (saved.naming.courseAliases) args.naming.courseAliases = { ...saved.naming.courseAliases };
      if (!f.has('--clean-names')) args.naming.cleanHumanNoise = saved.naming.cleanHumanNoise;
      if (!f.has('--mark-duplicates') && !f.has('--no-mark-duplicates')) args.cleanup.markDuplicates = saved.cleanup.markDuplicates;
      if (!f.has('--clean-markdown') && !f.has('--no-clean-markdown')) args.cleanup.cleanMarkdownBody = saved.cleanup.cleanMarkdownBody;
      if (!f.has('--clean-headings') && !f.has('--no-clean-headings')) args.cleanup.cleanHeadingUnderscores = saved.cleanup.cleanHeadingUnderscores;
      if (!f.has('--clean-prefixes') && !f.has('--no-clean-prefixes')) args.cleanup.cleanGluedPrefixes = saved.cleanup.cleanGluedPrefixes;
      if (!f.has('--dedupe') && !f.has('--no-dedupe')) args.cleanup.dedupeFiles = saved.cleanup.dedupeFiles;
      if (!f.has('--dedupe-labels') && !f.has('--no-dedupe-labels')) args.cleanup.dedupeSectionLabels = saved.cleanup.dedupeSectionLabels;
    }
    const risks = describeCleanupRisks(args.cleanup, args.naming);
    if (risks.length > 0) {
      console.warn('\n[Formatting & Cleanup Warning] Risk of formatting changes or information loss:');
      for (const r of risks) {
        console.warn(`  - ${r.label}: ${r.effect}`);
      }
      console.warn('');
    }
    console.log(
      `Running offline local formatting & cleanup on ${args.outDir}${args.dryRunFlag ? ' (dry-run preview)' : ''} (0 Moodle requests)...`,
    );
    const res = await cleanExistingArchive(args.outDir, {
      naming: args.naming,
      cleanup: args.cleanup,
      dryRun: args.dryRunFlag,
    });
    if (res.duplicateGroups.length > 0) {
      console.log('\nDuplicate files summary (kept canonical copies):');
      for (const grp of res.duplicateGroups) {
        console.log(`  - Kept "${grp.kept}" (${grp.action}: ${grp.duplicates.join(', ')})`);
      }
    }
    console.log(
      `\nDone (${res.dryRun ? 'preview only' : 'applied'}): ${res.coursesScanned} course(s), ${res.markdownRerendered} re-rendered from raw HTML, ${res.markdownCleaned} Markdown cleaned, ${res.renamed} renamed, ${res.deduplicated} deduplicated (${formatBytes(res.bytesSaved)} saved), ${res.duplicateGroups.length} duplicate group(s).`,
    );
    console.log(
      `Tip: Open "${args.outDir}" as an Obsidian vault (highly recommended) for easy navigation across <Folder> Index.md files and Graph View.`,
    );
    return;
  }

  if (args.command === 'purge') {
    if (!args.acceptLiveNotice) {
      if (!input.isTTY) {
        throw new Error('Confirmation required to purge pulled courses. Re-run interactively or pass --yes.');
      }
      console.warn(
        `\n[Purge] This will delete all pulled course folders, _audit.json files, Moodle Archive Index.md, and .moodle-archiver-manifest.json inside:\n` +
          `  ${args.outDir}\n` +
          `  Preserved for request optimization: .moodle-archiver-site-cache.json, .moodle-archiver-requests.json, .moodle-archiver-settings.json.\n`,
      );
      const rl = readline.createInterface({ input, output });
      try {
        const answer = (await rl.question('Type "yes" to purge pulled courses: ')).trim().toLowerCase();
        if (answer !== 'y' && answer !== 'yes') {
          throw new Error('Cancelled by user.');
        }
      } finally {
        rl.close();
      }
    }
    const res = await purgeArchivedCourses(args.outDir);
    console.log(
      `Purged ${res.coursesRemoved.length} course folder(s)${res.removedManifest ? ' + manifest' : ''}${res.removedRootIndex ? ' + root index' : ''}.`,
    );
    if (res.preservedFiles.length > 0) {
      console.log(`Preserved optimization metadata: ${res.preservedFiles.join(', ')}`);
    }
    return;
  }

  if (args.command === 'zip') {
    const saved = await loadSavedPreferences(args.outDir);
    const zipNameTpl = args.zipName ?? saved?.zipNameTemplate ?? DEFAULT_ZIP_NAME_TEMPLATE;
    const excludePersonal = args.explicitFlags.has('--exclude-personal')
      ? args.excludePersonal
      : Boolean(saved?.zipExcludePersonal);
    const zipTarget = args.zipOut ?? path.resolve(process.cwd(), formatZipFilename(zipNameTpl));
    console.log(
      `Packaging ${args.outDir} -> ${zipTarget} (excluding audit metadata${excludePersonal ? '; personal progress opted out, deadlines kept' : ''})...`,
    );
    const result = await createCleanZipFile(args.outDir, zipTarget, { excludePersonal });
    console.log(
      `Done: ${result.zipPath} (${result.fileCount} files, ${formatBytes(result.zipBytes)}, ${result.excludedCount} excluded${result.sanitizedCount ? `, ${result.sanitizedCount} Markdown sanitized` : ''}).`,
    );
    console.log(
      'Tip: Open the unzipped folder (or your courses/ directory) in Obsidian (highly recommended) for easy index & Graph View navigation.',
    );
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
    const { url, close } = await startGuiServer({
      port: args.port,
      defaultUrl: args.url,
      outDir: args.outDir,
      profileId: args.profileId,
      logger,
      logFiles: args.logFiles,
      logLevel: args.logLevel,
    });
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await close().catch(() => undefined);
      logger.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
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
      const rolling = await addRequestHistoryDelta(
        args.outDir,
        client.stats,
        DEFAULT_REQUEST_WINDOW_DAYS,
        new Date(),
        { action: 'courses', courses: courses.length },
      );
      console.log(
        `Requests sent (this run): ${client.stats.get} GET, ${client.stats.post} POST (${client.stats.total} total) | ${DEFAULT_REQUEST_WINDOW_DAYS}d rolling: ${rolling.total}`,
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
    // Restore auto-saved customization preferences from outDir unless explicitly overridden by CLI flags.
    const saved = await loadSavedPreferences(args.outDir);
    if (saved) {
      const f = args.explicitFlags;
      if (!f.has('--name-source')) args.naming.fileNameSource = saved.naming.fileNameSource;
      if (!f.has('--verbosity')) args.naming.verbosity = saved.naming.verbosity;
      if (!f.has('--shorten-weeks')) args.naming.shortenWeekLabels = saved.naming.shortenWeekLabels;
      if (!f.has('--index-folders') && !f.has('--no-index-folders')) args.naming.indexFolders = saved.naming.indexFolders;
      if (!f.has('--index-files')) args.naming.indexFiles = saved.naming.indexFiles;
      if (!f.has('--pad')) args.naming.indexPadWidth = saved.naming.indexPadWidth;
      if (!f.has('--prefix-course')) args.naming.prefixWithCourse = saved.naming.prefixWithCourse;
      if (!f.has('--course-label') && !f.has('--custom-course')) args.naming.courseLabelMode = saved.naming.courseLabelMode;
      if (!f.has('--custom-course')) args.naming.customCourseLabel = saved.naming.customCourseLabel;
      if (!f.has('--separator')) args.naming.separator = saved.naming.separator;
      if (!f.has('--template')) args.naming.customTemplate = saved.naming.customTemplate;
      if (saved.naming.folderTemplate !== undefined) args.naming.folderTemplate = saved.naming.folderTemplate;
      if (saved.naming.courseAliases) args.naming.courseAliases = { ...saved.naming.courseAliases };
      if (!f.has('--clean-names')) args.naming.cleanHumanNoise = saved.naming.cleanHumanNoise;
      if (!f.has('--mark-duplicates') && !f.has('--no-mark-duplicates')) args.cleanup.markDuplicates = saved.cleanup.markDuplicates;
      if (!f.has('--clean-markdown') && !f.has('--no-clean-markdown')) args.cleanup.cleanMarkdownBody = saved.cleanup.cleanMarkdownBody;
      if (!f.has('--clean-headings') && !f.has('--no-clean-headings')) args.cleanup.cleanHeadingUnderscores = saved.cleanup.cleanHeadingUnderscores;
      if (!f.has('--clean-prefixes') && !f.has('--no-clean-prefixes')) args.cleanup.cleanGluedPrefixes = saved.cleanup.cleanGluedPrefixes;
      if (!f.has('--dedupe') && !f.has('--no-dedupe')) args.cleanup.dedupeFiles = saved.cleanup.dedupeFiles;
      if (!f.has('--dedupe-labels') && !f.has('--no-dedupe-labels')) args.cleanup.dedupeSectionLabels = saved.cleanup.dedupeSectionLabels;
      if (!f.has('--only') && !f.has('--skip')) args.filters = { ...saved.filters };
      if (!f.has('--link-format')) args.linkFormat = saved.linkFormat;
      if (!f.has('--html-snapshots')) args.includeHtmlSnapshots = saved.includeHtmlSnapshots;
      if (!f.has('--concurrency')) args.concurrency = saved.concurrency;
      if (!f.has('--max-file-mb')) args.maxFileSizeMb = saved.maxFileSizeMb;
      if (!f.has('--skip-known')) args.skipKnown = saved.skipKnownModules;
    }
    const activeRisks = describeCleanupRisks(args.cleanup, args.naming);
    if (activeRisks.length > 0) {
      console.warn('\n[Formatting & Cleanup Warning] Enabled formatting/cleanup options carry a risk of formatting changes or information loss:');
      for (const r of activeRisks) {
        console.warn(`  - ${r.label}: ${r.effect}`);
      }
    }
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
          outDir: args.outDir,
          skipKnownModules: args.skipKnown,
          useCourseZip: !isDryRun && args.useCourseZip,
          force: args.force,
          linkFormat: args.linkFormat,
          includeHtmlSnapshots: args.includeHtmlSnapshots,
          naming: args.naming,
          filters: args.filters,
          cleanup: args.cleanup,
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
        maxFileSizeMb: args.maxFileSizeMb,
        force: args.force,
        useCourseZip: !isDryRun && args.useCourseZip,
        linkFormat: args.linkFormat,
        includeHtmlSnapshots: args.includeHtmlSnapshots,
        naming: args.naming,
        cleanup: args.cleanup,
        selectedKeys,
        onProgress: (ev) => {
          if (ev.phase === 'item-done') {
            if (ev.changeKind === 'format-upgraded') {
              console.log(`  [${ev.completed}/${ev.total}] Upgraded naming/format: ${ev.previousPath} -> ${ev.savedPath}`);
            } else if (ev.changeKind === 'updated') {
              console.log(`  [${ev.completed}/${ev.total}] Updated content: ${ev.savedPath}`);
            } else {
              console.log(`  [${ev.completed}/${ev.total}] Saved: ${ev.savedPath}`);
            }
          } else if (ev.phase === 'item-migrate') {
            console.log(`  [${ev.completed}/${ev.total}] Upgraded naming/format (renamed): ${ev.previousPath ?? ''} -> ${ev.savedPath}`);
          } else if (ev.phase === 'item-skip') {
            if (ev.skipReason === 'exceeds-size-limit') {
              console.warn(`  [${ev.completed}/${ev.total}] Skipped (size limit): ${ev.item?.title} — ${ev.error ?? ''}`);
            } else {
              console.log(`  [${ev.completed}/${ev.total}] Skipped (unchanged): ${ev.item?.title}`);
            }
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
          `Course [${report.courseId}] ${report.courseName} [${report.source}]: ${report.totalItems} items (${report.newItems} new, ${report.modifiedItems} modified, ${report.migratedItems} format-upgrades, ${report.unchangedItems} unchanged), ${report.sectionCount} sections / ${report.subsectionCount} subsections, known size: ${formatBytes(report.knownBytes)}`,
        );
        if (report.formatChanged) console.log('  Note: Format customization changed — existing files will be upgraded/renamed locally.');
        if (types) console.log(`  Breakdown: ${types}`);
        for (const w of report.warnings) console.log(`  Warning: ${w}`);
      }
      if (!isDryRun) {
        await savePreferences(args.outDir, {
          naming: args.naming,
          filters: args.filters,
          cleanup: args.cleanup,
          linkFormat: args.linkFormat,
          includeHtmlSnapshots: args.includeHtmlSnapshots,
          concurrency: args.concurrency,
          maxFileSizeMb: args.maxFileSizeMb,
          skipKnownModules: args.skipKnown,
        }).catch(() => undefined);
        if (summary.duplicateGroups.length > 0) {
          console.log('\nDuplicate files summary (kept canonical copies):');
          for (const grp of summary.duplicateGroups) {
            console.log(`  - Kept "${grp.kept}" (${grp.action}: ${grp.duplicates.join(', ')})`);
          }
        }
        const newSaved = Math.max(0, summary.downloaded - summary.updated);
        const extraNotes = [
          summary.updated > 0 ? `${summary.updated} updated` : '',
          summary.migrated > 0 ? `${summary.migrated} upgraded/renamed` : '',
          summary.purged > 0 ? `${summary.purged} purged` : '',
          summary.deduplicated > 0 ? `${summary.deduplicated} deduplicated` : '',
          summary.skippedLarge > 0 ? `${summary.skippedLarge} over size cap` : '',
        ]
          .filter(Boolean)
          .join(', ');
        console.log(
          `Done in ${(summary.durationMs / 1000).toFixed(1)}s — ${newSaved} new${extraNotes ? `, ${extraNotes}` : ''}, ${summary.skipped} skipped, ${summary.failed} failed, written: ${formatBytes(summary.bytesWritten)}`,
        );
        console.log(
          `Tip: Open "${args.outDir}" as an Obsidian vault (highly recommended) for easy navigation across <Folder> Index.md files and Graph View.`,
        );
        if (args.zip) {
          const zipNameTpl = args.zipName ?? saved?.zipNameTemplate ?? DEFAULT_ZIP_NAME_TEMPLATE;
          const excludePersonal = args.explicitFlags.has('--exclude-personal')
            ? args.excludePersonal
            : Boolean(saved?.zipExcludePersonal);
          const zipTarget = args.zipOut ?? path.resolve(process.cwd(), formatZipFilename(zipNameTpl));
          const z = await createCleanZipFile(args.outDir, zipTarget, { excludePersonal });
          console.log(
            `Packaged clean ZIP: ${z.zipPath} (${z.fileCount} files, ${formatBytes(z.zipBytes)}, ${z.excludedCount} excluded${z.sanitizedCount ? `, ${z.sanitizedCount} Markdown sanitized` : ''}).`,
          );
        }
      }
      const rolling = await addRequestHistoryDelta(
        args.outDir,
        client.stats,
        DEFAULT_REQUEST_WINDOW_DAYS,
        new Date(),
        {
          action: isDryRun ? 'dry-run' : 'sync',
          courses: summary.courses.length,
          force: args.force,
          skipKnown: args.skipKnown,
          bulkZip: !isDryRun && args.useCourseZip,
          courseZipsUsed: summary.courseZipsUsed ?? 0,
          folderZipsUsed: summary.folderZipsUsed ?? 0,
          zipExtracted: summary.zipExtracted ?? 0,
          zipMissed: summary.zipMissed ?? 0,
          downloaded: summary.downloaded,
          skipped: summary.skipped,
        },
      );
      const zipInfo =
        !isDryRun && ((summary.courseZipsUsed ?? 0) > 0 || (summary.folderZipsUsed ?? 0) > 0)
          ? ` | ZIPs: ${summary.courseZipsUsed ?? 0} course, ${summary.folderZipsUsed ?? 0} folder`
          : '';
      console.log(
        `Requests sent (this run): ${client.stats.get} GET, ${client.stats.post} POST (${client.stats.total} total)${zipInfo} | ${DEFAULT_REQUEST_WINDOW_DAYS}d rolling: ${rolling.total}`,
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
