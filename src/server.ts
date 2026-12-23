import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanExistingArchive, purgeArchivedCourses } from './archive/cleanup.js';
import { MoodleClient, normalizeBaseUrl, type RequestStats } from './moodle/client.js';
import { CookieJar } from './moodle/cookies.js';
import { syncCourses } from './archive/downloader.js';
import { parseEnvContent, readEnvConfig, type EnvConfig } from './core/env.js';
import {
  DEFAULT_LOG_FILES,
  DEFAULT_LOG_LEVEL,
  NOOP_LOGGER,
  clampLogFiles,
  createRunLogger,
  type RunLogLevel,
  type RunLogger,
} from './core/logger.js';
import {
  DEFAULT_REQUEST_WINDOW_DAYS,
  addRequestHistoryDelta,
  getRequestHistoryPath,
  loadManifest,
  loadRequestHistory,
  loadSavedPreferences,
  loadSiteProbeCache,
  savePreferences,
  saveSiteProbeCache,
} from './archive/manifest.js';
import {
  DEFAULT_CLEANUP_SETTINGS,
  DEFAULT_CONTENT_FILTERS,
  DEFAULT_NAMING_SETTINGS,
  buildNamingPreview,
  resolveCleanupSettings,
  resolveContentFilters,
  resolveNamingSettings,
  suggestShortCourseAlias,
} from './archive/naming.js';
import { isPathInside } from './core/paths.js';
import {
  deleteProfile,
  detectFlatArchive,
  loadProfilesRegistry,
  migrateFlatCoursesToSiteFolder,
  resolveEffectiveSettingsDir,
  saveProfilesRegistry,
  upsertProfile,
  type SiteProfile,
} from './archive/profiles.js';
import { scanCourse } from './moodle/scanner.js';
import { DEFAULT_ZIP_NAME_TEMPLATE, formatZipFilename, streamCleanZipArchive } from './archive/zip.js';
import type {
  CleanupSettings,
  ContentFilters,
  CourseScanResult,
  CourseSummary,
  DownloadProgressEvent,
  NamingSettings,
  SiteProbe,
  SyncSummary,
} from './core/types.js';

export type LogLevel = 'info' | 'ok' | 'warn' | 'error';

export interface ConsoleLogEntry {
  ts: string;
  level: LogLevel;
  source: string;
  message: string;
}

export interface GuiServerOptions {
  port?: number;
  host?: string;
  defaultUrl?: string;
  outDir?: string;
  /** Optional pre-created rotating file logger. */
  logger?: RunLogger;
  /** Directory for rotating run logs when `logger` is not supplied. */
  logDir?: string;
  /** Maximum number of rotating log files to keep (min 1, default 4). */
  logFiles?: number;
  /** Minimum log level written to file (default: info). */
  logLevel?: RunLogLevel;
  /** Optional root directory for `.moodle-archiver-profiles.json` and shared settings. */
  profilesRootDir?: string;
  /** Optional initial profile ID to activate on startup. */
  profileId?: string;
}

interface ServerState {
  profilesRootDir: string;
  coursesParentDir: string;
  profiles: SiteProfile[];
  activeProfileId: string | null;
  baseUrl: string;
  outDir: string;
  client: MoodleClient | null;
  probe: SiteProbe | null;
  authenticated: boolean;
  userHint?: string;
  courses: CourseSummary[];
  lastScans: CourseScanResult[];
  lastScansExpanded: boolean;
  lastScansSignature: string;
  lastSummary: SyncSummary | null;
  syncing: boolean;
  abortController: AbortController | null;
  sseClients: Set<http.ServerResponse>;
  logs: ConsoleLogEntry[];
  naming: NamingSettings;
  filters: ContentFilters;
  cleanup: CleanupSettings;
  linkFormat: 'url' | 'html';
  includeHtmlSnapshots: boolean;
  concurrency: number;
  maxFileSizeMb: number;
  skipKnownModules: boolean;
  zipNameTemplate: string;
  zipExcludePersonal: boolean;
  requestStats: RequestStats;
  rollingStats: RequestStats;
  pendingDelta: RequestStats;
  requestWindowDays: number;
  logger: RunLogger;
  logFiles: number;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MiB
const MAX_LOGS = 400;

function computeScanSignature(state: Pick<ServerState, 'naming' | 'filters' | 'cleanup' | 'linkFormat' | 'includeHtmlSnapshots'>): string {
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        naming: state.naming,
        filters: state.filters,
        cleanup: state.cleanup,
        linkFormat: state.linkFormat,
        includeHtmlSnapshots: state.includeHtmlSnapshots,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Loopback request guard (anti-CSRF / anti-DNS-rebinding).
 *  - Host must be one of our own loopback authorities (blocks DNS rebinding).
 *  - Origin, when a browser sends it, must match one of those authorities (blocks cross-site pages).
 *  - Sec-Fetch-Site, when present, must be same-origin or none.
 *  - POST bodies must be declared application/json, which forces a CORS preflight that we never approve.
 * Returns an error message, or null when the request is allowed.
 */
export function checkLoopbackRequest(
  req: Pick<http.IncomingMessage, 'headers' | 'method'>,
  bindHost: string,
  port: number,
): { status: number; error: string } | null {
  const allowedHosts = new Set(
    [bindHost, '127.0.0.1', 'localhost', '[::1]'].map((h) => `${h.toLowerCase()}:${port}`),
  );
  const hostHeader = (req.headers.host ?? '').trim().toLowerCase();
  if (!allowedHosts.has(hostHeader)) {
    return { status: 403, error: 'Forbidden: unexpected Host header (local dashboard only).' };
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originAuthority = '';
    try {
      const parsed = new URL(origin);
      originAuthority = parsed.protocol === 'http:' ? parsed.host.toLowerCase() : '';
    } catch {
      originAuthority = '';
    }
    if (!allowedHosts.has(originAuthority)) {
      return { status: 403, error: 'Forbidden: cross-origin requests are not allowed.' };
    }
  }

  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { status: 403, error: 'Forbidden: cross-site requests are not allowed.' };
  }

  if ((req.method ?? 'GET').toUpperCase() === 'POST') {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.split(';')[0]!.trim().startsWith('application/json')) {
      return { status: 415, error: 'Unsupported Media Type: POST requests must use application/json.' };
    }
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body too large.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function broadcastEvent(state: ServerState, eventName: string, data: unknown): void {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of state.sseClients) {
    try {
      client.write(payload);
    } catch {
      state.sseClients.delete(client);
    }
  }
}

function pushLog(state: ServerState, level: LogLevel, source: string, message: string): void {
  const entry: ConsoleLogEntry = {
    ts: new Date().toISOString(),
    level,
    source,
    message,
  };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOGS) {
    state.logs.splice(0, state.logs.length - MAX_LOGS);
  }
  const fileLevel: RunLogLevel = level === 'ok' ? 'info' : level;
  state.logger.log(fileLevel, source, 'ui-log', { message });
  broadcastEvent(state, 'console', entry);
}

async function readProfileEnvConfig(profile: SiteProfile | null, rootDir: string): Promise<EnvConfig> {
  if (profile?.envFile) {
    try {
      const raw = await fs.readFile(path.resolve(rootDir, profile.envFile), 'utf8');
      const parsed = parseEnvContent(raw);
      const cfg = readEnvConfig(parsed as NodeJS.ProcessEnv);
      if (profile.cookiesFile && !cfg.cookiesFile) cfg.cookiesFile = path.resolve(rootDir, profile.cookiesFile);
      if (profile.baseUrl && !cfg.url) cfg.url = profile.baseUrl;
      return cfg;
    } catch {
      // Fall through to profile cookiesFile / process.env.
    }
  }
  if (profile?.cookiesFile) {
    return {
      url: profile.baseUrl || undefined,
      cookiesFile: path.resolve(rootDir, profile.cookiesFile),
    };
  }
  if (profile) {
    // Do not leak default .env credentials into an explicitly separate profile that has no envFile/cookiesFile.
    return { url: profile.baseUrl || undefined };
  }
  return readEnvConfig();
}

async function getEnvAuthHint(profile: SiteProfile | null = null, rootDir = process.cwd()): Promise<{
  hasPasswordCreds: boolean;
  hasCookies: boolean;
  url?: string;
}> {
  const cfg = await readProfileEnvConfig(profile, rootDir);
  return {
    hasPasswordCreds: Boolean(cfg.username && cfg.password),
    hasCookies: Boolean(cfg.cookiesFile || cfg.cookieHeader),
    url: cfg.url,
  };
}

async function resolveGuiHtmlPath(): Promise<string> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'gui', 'index.html'),
    path.resolve(currentDir, '..', 'src', 'gui', 'index.html'),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  throw new Error('GUI HTML asset (gui/index.html) not found.');
}

export async function startGuiServer(options: GuiServerOptions = {}): Promise<{
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}> {
  const envCfg = readEnvConfig();
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? envCfg.port ?? 4310;
  const guiHtmlPath = await resolveGuiHtmlPath();
  const initialUrl = options.defaultUrl
    ? normalizeBaseUrl(options.defaultUrl)
    : envCfg.url
      ? normalizeBaseUrl(envCfg.url)
      : '';
  const initialOutDir = path.resolve(options.outDir ?? envCfg.outDir ?? path.join(process.cwd(), 'courses'));
  const profilesRootDir = path.resolve(
    options.profilesRootDir ?? (options.outDir ? initialOutDir : process.cwd()),
  );
  const coursesParentDir = options.outDir ? initialOutDir : path.resolve(envCfg.outDir ?? path.join(process.cwd(), 'courses'));
  const logFiles = clampLogFiles(options.logFiles ?? envCfg.logFiles ?? DEFAULT_LOG_FILES);
  const ownsLogger = !options.logger;
  const logger =
    options.logger ??
    (options.logDir || envCfg.logDir
      ? createRunLogger({
          dir: options.logDir ?? envCfg.logDir!,
          maxFiles: logFiles,
          level: options.logLevel ?? envCfg.logLevel ?? DEFAULT_LOG_LEVEL,
          label: 'gui',
        })
      : NOOP_LOGGER);

  const registry = await loadProfilesRegistry(profilesRootDir);
  const activeProfile: SiteProfile | null =
    (options.profileId
      ? registry.profiles.find((p) => p.id === options.profileId)
      : registry.activeProfileId
        ? registry.profiles.find((p) => p.id === registry.activeProfileId)
        : undefined) ?? null;

  const effectiveBaseUrl = activeProfile?.baseUrl || initialUrl;
  const effectiveOutDir = activeProfile?.outDir || initialOutDir;
  const effectiveSettingsDir = resolveEffectiveSettingsDir(profilesRootDir, activeProfile, effectiveOutDir);

  const initialHistory = await loadRequestHistory(effectiveOutDir, DEFAULT_REQUEST_WINDOW_DAYS);
  const savedPrefs =
    (await loadSavedPreferences(effectiveSettingsDir)) ??
    (effectiveSettingsDir !== effectiveOutDir ? await loadSavedPreferences(effectiveOutDir) : null);

  const state: ServerState = {
    profilesRootDir,
    coursesParentDir,
    profiles: registry.profiles,
    activeProfileId: activeProfile?.id ?? null,
    baseUrl: effectiveBaseUrl,
    outDir: effectiveOutDir,
    client: null,
    probe: effectiveBaseUrl ? await loadSiteProbeCache(effectiveOutDir, effectiveBaseUrl) : null,
    authenticated: false,
    courses: [],
    lastScans: [],
    lastScansExpanded: false,
    lastScansSignature: '',
    lastSummary: null,
    syncing: false,
    abortController: null,
    sseClients: new Set(),
    logs: [],
    naming: savedPrefs?.naming ?? { ...DEFAULT_NAMING_SETTINGS },
    filters: savedPrefs?.filters ?? { ...DEFAULT_CONTENT_FILTERS },
    cleanup: savedPrefs?.cleanup ?? { ...DEFAULT_CLEANUP_SETTINGS },
    linkFormat: savedPrefs?.linkFormat ?? envCfg.linkFormat ?? 'url',
    includeHtmlSnapshots: savedPrefs?.includeHtmlSnapshots ?? Boolean(envCfg.includeHtmlSnapshots),
    concurrency: savedPrefs?.concurrency ?? envCfg.concurrency ?? 5,
    maxFileSizeMb: savedPrefs?.maxFileSizeMb ?? 0,
    skipKnownModules: savedPrefs?.skipKnownModules ?? false,
    zipNameTemplate: savedPrefs?.zipNameTemplate ?? DEFAULT_ZIP_NAME_TEMPLATE,
    zipExcludePersonal: savedPrefs?.zipExcludePersonal ?? false,
    requestStats: { get: 0, post: 0, total: 0 },
    rollingStats: { ...initialHistory.rollingTotal },
    pendingDelta: { get: 0, post: 0, total: 0 },
    requestWindowDays: DEFAULT_REQUEST_WINDOW_DAYS,
    logger,
    logFiles,
  };

  const getActiveProfile = (): SiteProfile | null =>
    state.activeProfileId ? state.profiles.find((p) => p.id === state.activeProfileId) ?? null : null;

  const applyProfileToState = async (profile: SiteProfile | null): Promise<void> => {
    await flushRequestHistory();
    state.activeProfileId = profile?.id ?? null;
    state.baseUrl = profile?.baseUrl ?? initialUrl;
    state.outDir = profile?.outDir ?? initialOutDir;
    // Strict session & course isolation across Moodle sites:
    state.client = null;
    state.authenticated = false;
    state.userHint = undefined;
    state.courses = [];
    state.lastScans = [];
    state.lastScansExpanded = false;
    state.lastScansSignature = '';
    state.lastSummary = null;
    state.probe = state.baseUrl ? await loadSiteProbeCache(state.outDir, state.baseUrl) : null;
    const hist = await loadRequestHistory(state.outDir, state.requestWindowDays);
    state.rollingStats = { ...hist.rollingTotal };
    const settingsDir = resolveEffectiveSettingsDir(state.profilesRootDir, profile, state.outDir);
    const prefs =
      (await loadSavedPreferences(settingsDir)) ??
      (settingsDir !== state.outDir ? await loadSavedPreferences(state.outDir) : null);
    if (prefs) {
      state.naming = prefs.naming;
      state.filters = prefs.filters;
      state.cleanup = prefs.cleanup;
      state.linkFormat = prefs.linkFormat;
      state.includeHtmlSnapshots = prefs.includeHtmlSnapshots;
      state.concurrency = prefs.concurrency;
      state.maxFileSizeMb = prefs.maxFileSizeMb;
      state.skipKnownModules = prefs.skipKnownModules;
      state.zipNameTemplate = prefs.zipNameTemplate ?? DEFAULT_ZIP_NAME_TEMPLATE;
      state.zipExcludePersonal = prefs.zipExcludePersonal ?? false;
    }
  };

  const flushRequestHistory = async (): Promise<void> => {
    if (state.pendingDelta.total === 0) return;
    const delta = { ...state.pendingDelta };
    state.pendingDelta = { get: 0, post: 0, total: 0 };
    try {
      state.rollingStats = await addRequestHistoryDelta(state.outDir, delta, state.requestWindowDays);
    } catch {
      // Non-fatal; keep in-memory counts accurate.
      state.pendingDelta.get += delta.get;
      state.pendingDelta.post += delta.post;
      state.pendingDelta.total += delta.total;
    }
    broadcastEvent(state, 'stats', {
      ...state.requestStats,
      rolling: state.rollingStats,
      windowDays: state.requestWindowDays,
    });
  };

  if (state.probe) {
    pushLog(
      state,
      'info',
      'probe',
      `Loaded cached site info: ${state.probe.siteName} (Moodle ${state.probe.moodleVersion ?? 'unknown'}, Mobile API: ${state.probe.enableMobileWebService ? 'enabled' : 'disabled'}).`,
    );
  }

  if (savedPrefs) {
    pushLog(state, 'info', 'settings', `Restored auto-saved customization preferences from ${initialOutDir}.`);
  }

  const persistCurrentPreferences = async (): Promise<void> => {
    try {
      const targetDir = resolveEffectiveSettingsDir(state.profilesRootDir, getActiveProfile(), state.outDir);
      await savePreferences(targetDir, {
        naming: state.naming,
        filters: state.filters,
        cleanup: state.cleanup,
        linkFormat: state.linkFormat,
        includeHtmlSnapshots: state.includeHtmlSnapshots,
        concurrency: state.concurrency,
        maxFileSizeMb: state.maxFileSizeMb,
        skipKnownModules: state.skipKnownModules,
        zipNameTemplate: state.zipNameTemplate,
        zipExcludePersonal: state.zipExcludePersonal,
      });
    } catch {
      // Non-fatal: keep in-memory state working even if outDir is temporarily unwritable.
    }
  };

  const createTrackedClient = (baseUrl: string, cookieJar?: CookieJar): MoodleClient => {
    const client = new MoodleClient({
      baseUrl,
      cookieJar,
      logger: state.logger,
      onRequest: ({ method, status, stats }) => {
        if (method === 'GET') {
          state.requestStats.get += 1;
          state.rollingStats.get += 1;
          state.pendingDelta.get += 1;
        } else if (method === 'POST') {
          state.requestStats.post += 1;
          state.rollingStats.post += 1;
          state.pendingDelta.post += 1;
        }
        state.requestStats.total += 1;
        state.rollingStats.total += 1;
        state.pendingDelta.total += 1;
        broadcastEvent(state, 'stats', {
          ...state.requestStats,
          rolling: state.rollingStats,
          windowDays: state.requestWindowDays,
          lastMethod: method,
          lastStatus: status,
          clientTotal: stats.total,
        });
      },
    });
    if (state.probe && state.probe.baseUrl === client.baseUrl) {
      client.setCachedProbe(state.probe);
    }
    return client;
  };

  const ensureOneShotProbe = async (client: MoodleClient): Promise<SiteProbe> => {
    if (state.probe && state.probe.baseUrl === client.baseUrl) {
      return state.probe;
    }
    const diskCached = await loadSiteProbeCache(state.outDir, client.baseUrl);
    if (diskCached) {
      state.probe = diskCached;
      client.setCachedProbe(diskCached);
      broadcastEvent(state, 'probe', diskCached);
      return diskCached;
    }
    pushLog(state, 'info', 'probe', `One-time version & Mobile API check for ${client.baseUrl}...`);
    const probe = await client.probe();
    state.probe = probe;
    await saveSiteProbeCache(state.outDir, probe);
    pushLog(
      state,
      probe.reachable ? 'ok' : 'warn',
      'probe',
      `${probe.siteName} (Moodle ${probe.moodleVersion ?? 'unknown'}, Mobile API: ${probe.enableMobileWebService ? 'enabled' : 'disabled'}, mode: ${probe.recommendedMode})`,
    );
    broadcastEvent(state, 'probe', probe);
    return probe;
  };

  pushLog(state, 'info', 'server', `Dashboard ready. Default Moodle: ${initialUrl}`);
  pushLog(
    state,
    'warn',
    'notice',
    'Live actions (Probe, Sign In, Dry-Run, Sync) send real HTTP requests that may be logged or rate-limited by IT.',
  );
  const envHint = await getEnvAuthHint(getActiveProfile(), state.profilesRootDir);
  if (envHint.hasPasswordCreds || envHint.hasCookies) {
    pushLog(state, 'info', 'env', 'Detected private .env credentials (values stay hidden).');
  }

  const server = http.createServer(async (req, res) => {
    try {
      const boundAddr = server.address();
      const boundPort = typeof boundAddr === 'object' && boundAddr ? boundAddr.port : port;
      const rejection = checkLoopbackRequest(req, host, boundPort);
      if (rejection) {
        sendJson(res, rejection.status, { error: rejection.error });
        return;
      }
      const reqUrl = new URL(req.url ?? '/', `http://${host}:${boundPort}`);
      const pathname = reqUrl.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await fs.readFile(guiHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const curProfile = getActiveProfile();
        const authHint = await getEnvAuthHint(curProfile, state.profilesRootDir);
        const flatArchive = await detectFlatArchive(state.coursesParentDir);
        sendJson(res, 200, {
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          useSharedSettings: curProfile ? curProfile.useSharedSettings : true,
          flatArchive,
          baseUrl: state.baseUrl,
          outDir: state.outDir,
          probe: state.probe,
          authenticated: state.authenticated,
          userHint: state.userHint,
          cookieNames: state.client ? state.client.cookieJar.getCookieNames() : [],
          coursesCount: state.courses.length,
          syncing: state.syncing,
          lastSummary: state.lastSummary,
          hasEnvCredentials: authHint.hasPasswordCreds || authHint.hasCookies,
          envAuthType: authHint.hasCookies ? 'cookies' : authHint.hasPasswordCreds ? 'password' : null,
          naming: state.naming,
          filters: state.filters,
          cleanup: state.cleanup,
          linkFormat: state.linkFormat,
          includeHtmlSnapshots: state.includeHtmlSnapshots,
          concurrency: state.concurrency,
          maxFileSizeMb: state.maxFileSizeMb,
          skipKnownModules: state.skipKnownModules,
          zipNameTemplate: state.zipNameTemplate,
          zipExcludePersonal: state.zipExcludePersonal,
          namingPreview: buildNamingPreview(state.naming, state.cleanup),
          requestStats: state.requestStats,
          rollingStats: state.rollingStats,
          requestWindowDays: state.requestWindowDays,
          logFile: state.logger.filePath,
          logFiles: state.logFiles,
          logLevel: state.logger.level,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/profiles') {
        const flatArchive = await detectFlatArchive(state.coursesParentDir);
        sendJson(res, 200, {
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          flatArchive,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/profiles/migrate') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot migrate flat courses while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{ siteSlug?: string; label?: string; coursesDir?: string }>(req);
        const targetCourses = body.coursesDir?.trim() ? path.resolve(body.coursesDir.trim()) : state.coursesParentDir;
        const result = await migrateFlatCoursesToSiteFolder(targetCourses, {
          siteSlug: body.siteSlug,
          label: body.label,
          fallbackBaseUrl: state.baseUrl,
          rootSettingsDir: state.profilesRootDir,
          profilesRootDir: state.profilesRootDir,
        });
        const refreshed = await loadProfilesRegistry(state.profilesRootDir);
        state.profiles = refreshed.profiles;
        if (result.profile) {
          await applyProfileToState(result.profile);
          pushLog(
            state,
            'ok',
            'profiles',
            `Migrated flat courses into site folder "${result.targetOutDir}" (${result.movedItems.length} item(s), 0 Moodle requests).`,
          );
        }
        sendJson(res, 200, {
          ...result,
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/profiles/save') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot modify site profiles while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{
          id?: string;
          label?: string;
          baseUrl?: string;
          outDir?: string;
          envFile?: string;
          cookiesFile?: string;
          useSharedSettings?: boolean;
          setActive?: boolean;
          autoMigrateFlat?: boolean;
        }>(req);
        const rawUrl = (body.baseUrl ?? '').trim();
        if (!rawUrl) {
          sendJson(res, 400, { error: 'Moodle site URL is required for a site profile.' });
          return;
        }
        const normalizedUrl = normalizeBaseUrl(rawUrl);

        // Auto-updater: if courses/ currently holds a flat archive from another (or primary) site,
        // automatically migrate it into its own site subfolder before registering the new profile.
        let migration = null;
        if (body.autoMigrateFlat !== false) {
          const flat = await detectFlatArchive(state.coursesParentDir);
          if (flat.isFlat) {
            migration = await migrateFlatCoursesToSiteFolder(state.coursesParentDir, {
              fallbackBaseUrl: flat.baseUrl || state.baseUrl,
              rootSettingsDir: state.profilesRootDir,
              profilesRootDir: state.profilesRootDir,
            });
            if (migration.migrated) {
              pushLog(
                state,
                'ok',
                'profiles',
                `Auto-migrated existing flat archive into "${migration.targetOutDir}" (0 Moodle requests) before adding multi-site profile.`,
              );
            }
          }
        }

        const { registry: nextReg, profile } = await upsertProfile(
          state.profilesRootDir,
          {
            id: body.id,
            label: body.label,
            baseUrl: normalizedUrl,
            outDir: body.outDir,
            envFile: body.envFile,
            cookiesFile: body.cookiesFile,
            useSharedSettings: body.useSharedSettings,
            setActive: body.setActive !== false,
          },
          state.coursesParentDir,
        );
        state.profiles = nextReg.profiles;
        if (body.setActive !== false) {
          await applyProfileToState(profile);
        }
        pushLog(state, 'ok', 'profiles', `Saved site profile "${profile.label}" (${profile.baseUrl} -> ${profile.outDir}).`);
        sendJson(res, 200, {
          profile,
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          migration,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/profiles/select') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot switch site profiles while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{ id?: string }>(req);
        const target = state.profiles.find((p) => p.id === body.id);
        if (!target) {
          sendJson(res, 404, { error: `Unknown site profile: ${body.id ?? ''}` });
          return;
        }
        const reg = await loadProfilesRegistry(state.profilesRootDir);
        reg.activeProfileId = target.id;
        await saveProfilesRegistry(state.profilesRootDir, reg);
        await applyProfileToState(target);
        pushLog(state, 'info', 'profiles', `Switched to site profile "${target.label}" (${target.baseUrl}). Session reset for isolation.`);
        sendJson(res, 200, {
          profile: target,
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
          baseUrl: state.baseUrl,
          outDir: state.outDir,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/profiles/delete') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot delete a site profile while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{ id?: string }>(req);
        if (!body.id) {
          sendJson(res, 400, { error: 'Profile id is required.' });
          return;
        }
        const reg = await deleteProfile(state.profilesRootDir, body.id);
        state.profiles = reg.profiles;
        const nextActive = reg.activeProfileId ? reg.profiles.find((p) => p.id === reg.activeProfileId) ?? null : null;
        await applyProfileToState(nextActive);
        pushLog(state, 'info', 'profiles', `Removed site profile "${body.id}" from registry (local files untouched).`);
        sendJson(res, 200, {
          profiles: state.profiles,
          activeProfileId: state.activeProfileId,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/naming/shorten-course') {
        const body = await readJsonBody<{ fullname?: string; shortname?: string; maxLen?: number }>(req);
        const suggested = suggestShortCourseAlias(
          body.fullname ?? '',
          body.shortname,
          typeof body.maxLen === 'number' && Number.isFinite(body.maxLen) ? Math.max(8, Math.min(64, Math.floor(body.maxLen))) : 28,
        );
        sendJson(res, 200, { suggested });
        return;
      }

      if (method === 'POST' && pathname === '/api/naming/preview') {
        const body = await readJsonBody<{
          naming?: Partial<NamingSettings>;
          filters?: Partial<ContentFilters>;
          cleanup?: Partial<CleanupSettings>;
          linkFormat?: 'url' | 'html';
          includeHtmlSnapshots?: boolean;
          concurrency?: number;
          maxFileSizeMb?: number;
          skipKnownModules?: boolean;
          zipNameTemplate?: string;
          zipExcludePersonal?: boolean;
        }>(req);
        if (body.naming) state.naming = resolveNamingSettings({ ...state.naming, ...body.naming });
        if (body.filters) state.filters = resolveContentFilters({ ...state.filters, ...body.filters });
        if (body.cleanup) state.cleanup = resolveCleanupSettings({ ...state.cleanup, ...body.cleanup });
        if (body.linkFormat === 'url' || body.linkFormat === 'html') state.linkFormat = body.linkFormat;
        if (typeof body.includeHtmlSnapshots === 'boolean') state.includeHtmlSnapshots = body.includeHtmlSnapshots;
        if (typeof body.concurrency === 'number' && Number.isFinite(body.concurrency)) {
          state.concurrency = Math.max(1, Math.min(24, Math.floor(body.concurrency)));
        }
        if (typeof body.maxFileSizeMb === 'number' && Number.isFinite(body.maxFileSizeMb)) {
          state.maxFileSizeMb = body.maxFileSizeMb > 0 ? Math.min(10_240, Math.round(body.maxFileSizeMb * 10) / 10) : 0;
        }
        if (typeof body.skipKnownModules === 'boolean') state.skipKnownModules = body.skipKnownModules;
        if (typeof body.zipNameTemplate === 'string') {
          state.zipNameTemplate = body.zipNameTemplate.trim() || DEFAULT_ZIP_NAME_TEMPLATE;
        }
        if (typeof body.zipExcludePersonal === 'boolean') state.zipExcludePersonal = body.zipExcludePersonal;
        await persistCurrentPreferences();
        sendJson(res, 200, {
          naming: state.naming,
          filters: state.filters,
          cleanup: state.cleanup,
          linkFormat: state.linkFormat,
          includeHtmlSnapshots: state.includeHtmlSnapshots,
          concurrency: state.concurrency,
          maxFileSizeMb: state.maxFileSizeMb,
          skipKnownModules: state.skipKnownModules,
          zipNameTemplate: state.zipNameTemplate,
          zipExcludePersonal: state.zipExcludePersonal,
          preview: buildNamingPreview(state.naming, state.cleanup),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs') {
        sendJson(res, 200, { logs: state.logs });
        return;
      }

      if (method === 'POST' && pathname === '/api/logs/clear') {
        state.logs = [];
        pushLog(state, 'info', 'console', 'Console cleared.');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/probe') {
        const body = await readJsonBody<{ url?: string; outDir?: string }>(req);
        const rawTarget = (body.url || state.baseUrl || '').trim();
        if (!rawTarget) {
          sendJson(res, 400, { error: 'Enter a Moodle site URL first.' });
          return;
        }
        const targetUrl = normalizeBaseUrl(rawTarget);
        state.baseUrl = targetUrl;
        if (body.outDir && body.outDir.trim()) {
          state.outDir = path.resolve(body.outDir.trim());
        }
        const tempClient = createTrackedClient(targetUrl);
        const alreadySame = state.probe && state.probe.baseUrl === targetUrl;
        const diskCached = !alreadySame ? await loadSiteProbeCache(state.outDir, targetUrl) : null;
        if (!alreadySame && !diskCached) {
          pushLog(state, 'info', 'probe', `Probing ${targetUrl}...`);
        }
        const probe = alreadySame ? state.probe! : diskCached ?? (await tempClient.probe());
        state.probe = probe;
        if (!alreadySame && !diskCached) {
          await saveSiteProbeCache(state.outDir, probe);
        }
        if (!state.client || state.client.baseUrl !== targetUrl) {
          state.client = tempClient;
          state.authenticated = false;
          state.userHint = undefined;
          state.courses = [];
          state.lastScans = [];
          state.lastScansExpanded = false;
        }
        if (!alreadySame && !diskCached) {
          pushLog(
            state,
            probe.reachable ? 'ok' : 'warn',
            'probe',
            `${probe.siteName} (Moodle ${probe.moodleVersion ?? 'unknown'}, mode: ${probe.recommendedMode})`,
          );
        }
        sendJson(res, 200, probe);
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody<{ url?: string; username?: string; password?: string }>(req);
        const rawTarget = (body.url || state.baseUrl || '').trim();
        if (!rawTarget) {
          sendJson(res, 400, { error: 'Enter a Moodle site URL first.' });
          return;
        }
        const targetUrl = normalizeBaseUrl(rawTarget);
        if (!body.username || !body.password) {
          sendJson(res, 400, { ok: false, message: 'Username and password are required.' });
          return;
        }
        pushLog(state, 'info', 'auth', `Signing in to ${targetUrl} (password kept in memory)...`);
        const client = createTrackedClient(targetUrl);
        const result = await client.loginWithPassword(body.username, body.password);
        if (!result.ok) {
          pushLog(state, 'error', 'auth', result.message);
          sendJson(res, 401, { ok: false, message: result.message });
          return;
        }
        state.baseUrl = targetUrl;
        state.client = client;
        state.authenticated = true;
        state.userHint = result.userHint ?? body.username;
        state.courses = [];
        state.lastScans = [];
        state.lastScansExpanded = false;
        const probe = await ensureOneShotProbe(client);
        pushLog(state, 'ok', 'auth', `Signed in as ${state.userHint}.`);
        sendJson(res, 200, {
          ok: true,
          message: result.message,
          userHint: state.userHint,
          cookieNames: client.cookieJar.getCookieNames(),
          probe,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/env') {
        const cfg = await readProfileEnvConfig(getActiveProfile(), state.profilesRootDir);
        const targetUrl = normalizeBaseUrl(cfg.url || state.baseUrl);
        if (!cfg.cookiesFile && !cfg.cookieHeader && !(cfg.username && cfg.password)) {
          sendJson(res, 400, { ok: false, message: 'No credentials configured in .env.' });
          return;
        }
        pushLog(state, 'info', 'env', `Signing in using private .env for ${targetUrl}...`);
        let client: MoodleClient;
        if (cfg.cookiesFile) {
          const jar = await CookieJar.fromNetscapeFile(path.resolve(cfg.cookiesFile));
          client = createTrackedClient(targetUrl, jar);
          const session = await client.checkSession();
          if (!session.authenticated) {
            pushLog(state, 'error', 'env', 'MOODLE_COOKIES_FILE session expired or invalid.');
            sendJson(res, 401, { ok: false, message: 'MOODLE_COOKIES_FILE session expired or invalid.' });
            return;
          }
          state.userHint = session.userHint ?? 'cookie-session';
        } else if (cfg.cookieHeader) {
          const jar = CookieJar.fromHeaderString(cfg.cookieHeader, targetUrl);
          client = createTrackedClient(targetUrl, jar);
          const session = await client.checkSession();
          if (!session.authenticated) {
            pushLog(state, 'error', 'env', 'MOODLE_COOKIE_HEADER session expired or invalid.');
            sendJson(res, 401, { ok: false, message: 'MOODLE_COOKIE_HEADER session expired or invalid.' });
            return;
          }
          state.userHint = session.userHint ?? 'cookie-session';
        } else {
          client = createTrackedClient(targetUrl);
          const result = await client.loginWithPassword(cfg.username!, cfg.password!);
          if (!result.ok) {
            pushLog(state, 'error', 'env', result.message);
            sendJson(res, 401, { ok: false, message: result.message });
            return;
          }
          state.userHint = result.userHint ?? cfg.username!;
        }
        state.baseUrl = targetUrl;
        state.client = client;
        state.authenticated = true;
        state.courses = [];
        state.lastScans = [];
        state.lastScansExpanded = false;
        const probe = await ensureOneShotProbe(client);
        pushLog(state, 'ok', 'env', `Authenticated via .env as ${state.userHint}.`);
        sendJson(res, 200, {
          ok: true,
          message: 'Authenticated via .env.',
          userHint: state.userHint,
          cookieNames: client.cookieJar.getCookieNames(),
          probe,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/cookies') {
        const body = await readJsonBody<{ url?: string; cookiesText?: string; cookieHeader?: string }>(req);
        const rawTarget = (body.url || state.baseUrl || '').trim();
        if (!rawTarget) {
          sendJson(res, 400, { error: 'Enter a Moodle site URL first.' });
          return;
        }
        const targetUrl = normalizeBaseUrl(rawTarget);
        let jar: CookieJar;
        if (body.cookiesText && body.cookiesText.trim()) {
          jar = CookieJar.fromNetscapeText(body.cookiesText);
        } else if (body.cookieHeader && body.cookieHeader.trim()) {
          jar = CookieJar.fromHeaderString(body.cookieHeader, targetUrl);
        } else {
          sendJson(res, 400, { ok: false, message: 'Provide Netscape Cookies.txt text or a Cookie header.' });
          return;
        }
        if (jar.size === 0) {
          sendJson(res, 400, { ok: false, message: 'No valid cookies could be parsed.' });
          return;
        }
        pushLog(state, 'info', 'auth', `Verifying ${jar.size} imported cookie(s)...`);
        const client = createTrackedClient(targetUrl, jar);
        const session = await client.checkSession();
        if (!session.authenticated) {
          pushLog(state, 'error', 'auth', 'Imported cookies rejected by Moodle.');
          sendJson(res, 401, {
            ok: false,
            message: 'Cookies parsed, but Moodle redirected to login (session expired or invalid).',
            cookieNames: jar.getCookieNames(),
          });
          return;
        }
        state.baseUrl = targetUrl;
        state.client = client;
        state.authenticated = true;
        state.userHint = session.userHint;
        state.courses = [];
        state.lastScans = [];
        state.lastScansExpanded = false;
        const probe = await ensureOneShotProbe(client);
        pushLog(state, 'ok', 'auth', 'Session cookies verified.');
        sendJson(res, 200, {
          ok: true,
          message: 'Session cookies verified.',
          userHint: state.userHint,
          cookieNames: jar.getCookieNames(),
          probe,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        state.client = null;
        state.authenticated = false;
        state.userHint = undefined;
        state.courses = [];
        state.lastScans = [];
        state.lastScansExpanded = false;
        pushLog(state, 'info', 'auth', 'Signed out and cleared in-memory session.');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/courses') {
        if (!state.client || !state.authenticated) {
          sendJson(res, 401, { error: 'Not authenticated.' });
          return;
        }
        pushLog(state, 'info', 'courses', 'Fetching enrolled courses...');
        const courses = await state.client.listCourses();
        state.courses = courses;
        pushLog(state, 'ok', 'courses', `Loaded ${courses.length} course(s).`);
        sendJson(res, 200, { courses });
        return;
      }

      if (method === 'POST' && pathname === '/api/dry-run') {
        if (!state.client || !state.authenticated) {
          sendJson(res, 401, { error: 'Not authenticated.' });
          return;
        }
        const body = await readJsonBody<{
          courseIds?: number[];
          outDir?: string;
          expandActivities?: boolean;
          skipKnownModules?: boolean;
          linkFormat?: 'url' | 'html';
          includeHtmlSnapshots?: boolean;
          naming?: Partial<NamingSettings>;
          filters?: Partial<ContentFilters>;
          cleanup?: Partial<CleanupSettings>;
        }>(req);

        if (body.outDir && body.outDir.trim()) {
          state.outDir = path.resolve(body.outDir.trim());
        }
        if (body.naming) state.naming = resolveNamingSettings({ ...state.naming, ...body.naming });
        if (body.filters) state.filters = resolveContentFilters({ ...state.filters, ...body.filters });
        if (body.cleanup) state.cleanup = resolveCleanupSettings({ ...state.cleanup, ...body.cleanup });
        if (body.linkFormat === 'url' || body.linkFormat === 'html') state.linkFormat = body.linkFormat;
        if (typeof body.includeHtmlSnapshots === 'boolean') state.includeHtmlSnapshots = body.includeHtmlSnapshots;
        if (typeof body.skipKnownModules === 'boolean') state.skipKnownModules = body.skipKnownModules;
        await persistCurrentPreferences();

        const requestedIds = Array.isArray(body.courseIds) ? body.courseIds.map(Number) : [];
        if (requestedIds.length === 0) {
          sendJson(res, 400, { error: 'Select at least one course.' });
          return;
        }

        if (state.courses.length === 0) {
          state.courses = await state.client.listCourses();
        }
        const selected = requestedIds.map(
          (id) =>
            state.courses.find((c) => c.id === id) ?? {
              id,
              fullname: `Course ${id}`,
              viewUrl: `${state.baseUrl}/course/view.php?id=${id}`,
            },
        );

        const expandActivities = body.expandActivities ?? true;
        const scans: CourseScanResult[] = [];
        for (const course of selected) {
          pushLog(state, 'info', 'scan', `Scanning [${course.id}] ${course.fullname}...`);
          broadcastEvent(state, 'scan', { courseId: course.id, fullname: course.fullname, status: 'scanning' });
          const scan = await scanCourse(state.client, course, {
            expandActivities,
            outDir: state.outDir,
            skipKnownModules: Boolean(body.skipKnownModules),
            linkFormat: body.linkFormat ?? 'url',
            includeHtmlSnapshots: Boolean(body.includeHtmlSnapshots),
            naming: state.naming,
            filters: state.filters,
            cleanup: state.cleanup,
          });
          scans.push(scan);
          pushLog(
            state,
            'ok',
            'scan',
            `[${course.id}] ${scan.items.length} item(s) via ${scan.source.toUpperCase()} (${scan.warnings.length} warning(s)).`,
          );
          for (const w of scan.warnings) pushLog(state, 'warn', 'scan', w);
        }

        state.lastScans = scans;
        state.lastScansExpanded = expandActivities;
        state.lastScansSignature = computeScanSignature(state);
        const summary = await syncCourses(state.client, scans, {
          outDir: state.outDir,
          dryRun: true,
          linkFormat: state.linkFormat,
          naming: state.naming,
          cleanup: state.cleanup,
        });
        state.lastSummary = summary;

        sendJson(res, 200, {
          summary,
          items: scans.flatMap((s) =>
            s.items.map((item) => ({
              key: item.key,
              courseId: item.courseId,
              courseName: item.courseName,
              sectionPath: item.sectionPath,
              moduleType: item.moduleType,
              kind: item.kind,
              title: item.title,
              relativePath: item.relativePath,
              sizeBytes: item.sizeBytes ?? 0,
            })),
          ),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/sync/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ syncing: state.syncing })}\n\n`);
        state.sseClients.add(res);
        req.on('close', () => state.sseClients.delete(res));
        return;
      }

      if (method === 'POST' && pathname === '/api/sync') {
        if (!state.client || !state.authenticated) {
          sendJson(res, 401, { error: 'Not authenticated.' });
          return;
        }
        if (state.syncing) {
          sendJson(res, 409, { error: 'A sync is already running.' });
          return;
        }
        const body = await readJsonBody<{
          outDir?: string;
          concurrency?: number;
          maxFileSizeMb?: number;
          force?: boolean;
          useCourseZip?: boolean;
          skipKnownModules?: boolean;
          courseIds?: number[];
          selectedKeys?: string[];
          linkFormat?: 'url' | 'html';
          includeHtmlSnapshots?: boolean;
          naming?: Partial<NamingSettings>;
          filters?: Partial<ContentFilters>;
          cleanup?: Partial<CleanupSettings>;
        }>(req);

        if (body.outDir && body.outDir.trim()) {
          state.outDir = path.resolve(body.outDir.trim());
        }
        if (body.naming) state.naming = resolveNamingSettings({ ...state.naming, ...body.naming });
        if (body.filters) state.filters = resolveContentFilters({ ...state.filters, ...body.filters });
        if (body.cleanup) state.cleanup = resolveCleanupSettings({ ...state.cleanup, ...body.cleanup });
        if (body.linkFormat === 'url' || body.linkFormat === 'html') state.linkFormat = body.linkFormat;
        if (typeof body.includeHtmlSnapshots === 'boolean') state.includeHtmlSnapshots = body.includeHtmlSnapshots;
        if (typeof body.concurrency === 'number' && Number.isFinite(body.concurrency)) {
          state.concurrency = Math.max(1, Math.min(24, Math.floor(body.concurrency)));
        }
        if (typeof body.maxFileSizeMb === 'number' && Number.isFinite(body.maxFileSizeMb)) {
          state.maxFileSizeMb = body.maxFileSizeMb > 0 ? Math.min(10_240, Math.round(body.maxFileSizeMb * 10) / 10) : 0;
        }
        if (typeof body.skipKnownModules === 'boolean') state.skipKnownModules = body.skipKnownModules;
        await persistCurrentPreferences();

        // Reserve the sync slot BEFORE scanning so concurrent /api/sync calls cannot race past the 409 guard.
        state.syncing = true;
        const controller = new AbortController();
        state.abortController = controller;
        const syncReqBefore = { ...state.client.stats };

        let summary: SyncSummary;
        try {
          const currentScanSig = computeScanSignature(state);
          const scanCacheValid = state.lastScansExpanded && state.lastScansSignature === currentScanSig;
          let scansToRun = scanCacheValid ? state.lastScans : [];
          if (Array.isArray(body.courseIds) && body.courseIds.length > 0) {
            const wanted = new Set(body.courseIds.map(Number));
            const matching = scanCacheValid ? state.lastScans.filter((s) => wanted.has(s.course.id)) : [];
            if (matching.length === wanted.size) {
              scansToRun = matching;
              pushLog(state, 'info', 'scan', `Reusing fresh dry-run scan for ${matching.length} course(s) (0 extra scan requests).`);
            } else {
              scansToRun = [];
              for (const id of wanted) {
                if (controller.signal.aborted) break;
                const course =
                  state.courses.find((c) => c.id === id) ?? {
                    id,
                    fullname: `Course ${id}`,
                    viewUrl: `${state.baseUrl}/course/view.php?id=${id}`,
                  };
                pushLog(state, 'info', 'scan', `Scanning [${id}] ${course.fullname}...`);
                scansToRun.push(
                  await scanCourse(state.client, course, {
                    expandActivities: true,
                    outDir: state.outDir,
                    skipKnownModules: Boolean(body.skipKnownModules),
                    useCourseZip: body.useCourseZip !== false,
                    force: Boolean(body.force),
                    linkFormat: state.linkFormat,
                    includeHtmlSnapshots: state.includeHtmlSnapshots,
                    naming: state.naming,
                    filters: state.filters,
                    cleanup: state.cleanup,
                    signal: controller.signal,
                  }),
                );
              }
              state.lastScans = scansToRun;
              state.lastScansExpanded = true;
              state.lastScansSignature = currentScanSig;
            }
          }

          if (scansToRun.length === 0) {
            sendJson(res, 400, { error: 'Run a dry-run preview or pass courseIds first.' });
            return;
          }

          pushLog(
            state,
            'info',
            'sync',
            `Starting sync into ${state.outDir}${state.maxFileSizeMb > 0 ? ` (max file size: ${state.maxFileSizeMb} MiB)` : ''}...`,
          );
          summary = await syncCourses(state.client, scansToRun, {
            outDir: state.outDir,
            dryRun: false,
            concurrency: body.concurrency ?? state.concurrency ?? envCfg.concurrency ?? 5,
            maxFileSizeMb: state.maxFileSizeMb,
            force: Boolean(body.force),
            useCourseZip: body.useCourseZip !== false,
            linkFormat: state.linkFormat,
            naming: state.naming,
            cleanup: state.cleanup,
            selectedKeys: Array.isArray(body.selectedKeys) ? body.selectedKeys : undefined,
            signal: controller.signal,
            onProgress: (ev: DownloadProgressEvent) => {
              broadcastEvent(state, 'progress', {
                phase: ev.phase,
                completed: ev.completed,
                total: ev.total,
                bytesWritten: ev.bytesWritten,
                newCount: ev.newCount ?? 0,
                updatedCount: ev.updatedCount ?? 0,
                migratedCount: ev.migratedCount ?? 0,
                skippedCount: ev.skippedCount ?? 0,
                failedCount: ev.failedCount ?? 0,
                changeKind: ev.changeKind,
                skipReason: ev.skipReason,
                title: ev.item?.title,
                relativePath: ev.savedPath ?? ev.item?.relativePath,
                error: ev.error,
              });
              if (ev.phase === 'item-done') {
                if (ev.changeKind === 'format-upgraded') {
                  pushLog(state, 'ok', 'sync', `Upgraded naming/format (${ev.item?.kind ?? 'doc'}): ${ev.previousPath} -> ${ev.savedPath}`);
                } else if (ev.changeKind === 'updated') {
                  pushLog(state, 'ok', 'sync', `Updated content: ${ev.savedPath}`);
                } else {
                  pushLog(state, 'ok', 'sync', `Saved ${ev.savedPath}`);
                }
              }
              if (ev.phase === 'item-migrate') {
                pushLog(state, 'ok', 'sync', `Upgraded naming/format (renamed): ${ev.previousPath ?? ''} -> ${ev.savedPath}`);
              }
              if (ev.phase === 'item-skip') {
                if (ev.skipReason === 'exceeds-size-limit') {
                  pushLog(state, 'warn', 'sync', `Skipped (size limit): ${ev.item?.title} — ${ev.error ?? ''}`);
                } else {
                  pushLog(state, 'info', 'sync', `Skipped unchanged: ${ev.item?.title}`);
                }
              }
              if (ev.phase === 'item-error') pushLog(state, 'error', 'sync', `Failed ${ev.item?.title}: ${ev.error}`);
            },
          });
        } finally {
          state.syncing = false;
          state.abortController = null;
        }

        const syncReqAfter = state.client.stats;
        const totalRunReqs = {
          get: Math.max(0, syncReqAfter.get - syncReqBefore.get),
          post: Math.max(0, syncReqAfter.post - syncReqBefore.post),
          total: Math.max(0, syncReqAfter.total - syncReqBefore.total),
        };
        summary.requestsUsed = totalRunReqs;
        state.lastSummary = summary;
        // Persist this individual sync run's exact request total into .audits/requests.json (runs[]) for reliable comparisons.
        if (totalRunReqs.total > 0 || summary.courses.length > 0) {
          await addRequestHistoryDelta(
            state.outDir,
            { get: 0, post: 0, total: 0 },
            state.requestWindowDays,
            new Date(),
            {
              action: 'sync',
              courses: summary.courses.length,
              force: Boolean(body.force),
              skipKnown: Boolean(body.skipKnownModules),
              bulkZip: body.useCourseZip !== false,
              courseZipsUsed: summary.courseZipsUsed ?? 0,
              folderZipsUsed: summary.folderZipsUsed ?? 0,
              zipExtracted: summary.zipExtracted ?? 0,
              zipMissed: summary.zipMissed ?? 0,
              downloaded: summary.downloaded,
              skipped: summary.skipped,
            },
          ).catch(() => undefined);
          // Overwrite the just-appended run entry's get/post/total with exact totalRunReqs without double-counting daily buckets.
          const { file: reqFile } = await loadRequestHistory(state.outDir, state.requestWindowDays);
          if (reqFile.runs && reqFile.runs.length > 0) {
            const last = reqFile.runs[reqFile.runs.length - 1]!;
            last.get = totalRunReqs.get;
            last.post = totalRunReqs.post;
            last.total = totalRunReqs.total;
            await fs.writeFile(getRequestHistoryPath(state.outDir), `${JSON.stringify(reqFile, null, 2)}\n`, 'utf8').catch(() => undefined);
          }
        }
        for (const grp of summary.duplicateGroups) {
          pushLog(
            state,
            'info',
            'dedupe',
            `Kept "${grp.kept}" (${grp.action === 'deduplicated' ? 'linked/removed' : 'matching'} ${grp.duplicates.length} duplicate(s): ${grp.duplicates.join(', ')})`,
          );
        }
        const newSaved = Math.max(0, summary.downloaded - summary.updated);
        const zipNote =
          (summary.courseZipsUsed ?? 0) > 0 || (summary.folderZipsUsed ?? 0) > 0
            ? `, ${summary.courseZipsUsed ?? 0} course ZIP(s) / ${summary.folderZipsUsed ?? 0} folder ZIP(s)`
            : '';
        const extraParts = [
          summary.updated > 0 ? `${summary.updated} updated` : '',
          summary.migrated > 0 ? `${summary.migrated} upgraded/renamed` : '',
          summary.purged > 0 ? `${summary.purged} purged` : '',
          summary.deduplicated > 0 ? `${summary.deduplicated} deduplicated` : '',
          summary.skippedLarge > 0 ? `${summary.skippedLarge} over size cap` : '',
        ]
          .filter(Boolean)
          .join(', ');
        pushLog(
          state,
          summary.failed > 0 ? 'warn' : 'ok',
          'sync',
          `Done in ${(summary.durationMs / 1000).toFixed(1)}s — ${newSaved} new${extraParts ? `, ${extraParts}` : ''}, ${summary.skipped} skipped, ${summary.failed} failed · ${totalRunReqs.total} HTTP req(s) (${totalRunReqs.get} GET, ${totalRunReqs.post} POST${zipNote}).`,
        );
        broadcastEvent(state, 'done', summary);
        sendJson(res, 200, summary);
        return;
      }

      if (method === 'POST' && pathname === '/api/archive/cleanup') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot run offline cleanup while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{
          outDir?: string;
          naming?: Partial<NamingSettings>;
          cleanup?: Partial<CleanupSettings>;
          dryRun?: boolean;
          courseFolders?: string[];
        }>(req);
        const targetOut = body.outDir && body.outDir.trim() ? path.resolve(body.outDir.trim()) : state.outDir;
        if (body.naming) state.naming = resolveNamingSettings({ ...state.naming, ...body.naming });
        if (body.cleanup) state.cleanup = resolveCleanupSettings({ ...state.cleanup, ...body.cleanup });
        if (body.naming || body.cleanup) await persistCurrentPreferences();
        pushLog(
          state,
          'info',
          'cleanup',
          `Running offline local formatting & cleanup on ${targetOut}${body.dryRun ? ' (dry-run preview)' : ''} (0 Moodle requests)...`,
        );
        const result = await cleanExistingArchive(targetOut, {
          naming: state.naming,
          cleanup: state.cleanup,
          courseFolders: body.courseFolders,
          dryRun: Boolean(body.dryRun),
        });
        for (const grp of result.duplicateGroups) {
          pushLog(
            state,
            'info',
            'dedupe',
            `Kept "${grp.kept}" (${grp.action === 'deduplicated' ? 'deduplicated' : 'matching'} ${grp.duplicates.length} duplicate(s): ${grp.duplicates.join(', ')})`,
          );
        }
        pushLog(
          state,
          'ok',
          'cleanup',
          `Offline cleanup ${result.dryRun ? 'preview' : 'complete'}: ${result.coursesScanned} course(s), ${result.markdownRerendered} re-rendered from raw HTML, ${result.markdownCleaned} Markdown cleaned, ${result.renamed} renamed, ${result.deduplicated} deduplicated (${(result.bytesSaved / 1024).toFixed(1)} KiB saved), ${result.duplicateGroups.length} duplicate group(s) found.`,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/archive/purge') {
        if (state.syncing) {
          sendJson(res, 409, { error: 'Cannot purge pulled courses while a sync is active.' });
          return;
        }
        const body = await readJsonBody<{
          outDir?: string;
          courseFolders?: string[];
        }>(req);
        const targetOut = body.outDir && body.outDir.trim() ? path.resolve(body.outDir.trim()) : state.outDir;
        pushLog(
          state,
          'warn',
          'purge',
          `Purging pulled courses and sync manifest in ${targetOut} (keeping site probe cache, 7d request history & saved settings)...`,
        );
        const result = await purgeArchivedCourses(targetOut, {
          courseFolders: Array.isArray(body.courseFolders) && body.courseFolders.length > 0 ? body.courseFolders : undefined,
        });
        state.lastSummary = null;
        pushLog(
          state,
          'ok',
          'purge',
          `Purged ${result.coursesRemoved.length} course folder(s)${result.removedManifest ? ' + manifest' : ''}${result.removedRootIndex ? ' + archive index' : ''}. Preserved: ${result.preservedFiles.join(', ') || 'none'}.`,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/sync/cancel') {
        if (state.abortController) {
          state.abortController.abort();
          pushLog(state, 'warn', 'sync', 'Cancellation requested.');
          sendJson(res, 200, { ok: true, cancelling: true });
          return;
        }
        sendJson(res, 200, { ok: true, cancelling: false });
        return;
      }

      if (method === 'POST' && pathname === '/api/archive/zip') {
        const body = await readJsonBody<{
          outDir?: string;
          courseFolders?: string[];
          zipName?: string;
          excludePersonal?: boolean;
        }>(req);
        const targetOut = body.outDir && body.outDir.trim() ? path.resolve(body.outDir.trim()) : state.outDir;
        const courseFolders = Array.isArray(body.courseFolders) && body.courseFolders.length > 0 ? body.courseFolders : undefined;
        const excludePersonal = typeof body.excludePersonal === 'boolean' ? body.excludePersonal : state.zipExcludePersonal;
        const nameTpl = typeof body.zipName === 'string' && body.zipName.trim() ? body.zipName.trim() : state.zipNameTemplate;
        if (typeof body.zipName === 'string' && body.zipName.trim()) state.zipNameTemplate = nameTpl;
        if (typeof body.excludePersonal === 'boolean') state.zipExcludePersonal = excludePersonal;
        await persistCurrentPreferences();
        const zipFilename = formatZipFilename(nameTpl, { courseFolders });
        pushLog(
          state,
          'info',
          'zip',
          `Packaging ${zipFilename} from ${targetOut} (audit metadata excluded${excludePersonal ? '; personal progress/grades opted out, deadlines preserved' : ''})...`,
        );
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zipFilename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        const summary = await streamCleanZipArchive(res, {
          outDir: targetOut,
          courseFolders,
          excludePersonal,
        });
        res.end();
        pushLog(
          state,
          'ok',
          'zip',
          `Exported ${zipFilename} (${summary.fileCount} files, ${(summary.zipBytes / 1048576).toFixed(2)} MiB, ${summary.excludedCount} excluded${summary.sanitizedCount ? `, ${summary.sanitizedCount} Markdown sanitized` : ''}).`,
        );
        return;
      }

      if (method === 'GET' && pathname === '/api/archive') {
        const manifest = await loadManifest(state.outDir, state.baseUrl);
        const entries = Object.values(manifest.entries).filter((e) =>
          isPathInside(state.outDir, path.resolve(state.outDir, ...e.relativePath.split('/'))),
        );
        sendJson(res, 200, {
          outDir: state.outDir,
          updatedAt: manifest.updatedAt,
          totalEntries: entries.length,
          totalBytes: entries.reduce((sum, e) => sum + (e.sizeBytes || 0), 0),
          entries: entries.slice(0, 500),
        });
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      // Note: do NOT reset state.syncing / abortController here — a failing unrelated request
      // must never orphan a running sync. /api/sync cleans up in its own finally block.
      const msg = (err as Error).message || 'Internal server error';
      pushLog(state, 'error', 'server', msg);
      sendJson(res, 500, { error: msg });
    } finally {
      if (state.pendingDelta.total > 0) {
        await flushRequestHistory();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    url,
    close: async () => {
      await flushRequestHistory();
      for (const client of state.sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      state.sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (ownsLogger) state.logger.close();
    },
  };
}
