import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CLEANUP_SETTINGS,
  DEFAULT_CONTENT_FILTERS,
  DEFAULT_NAMING_SETTINGS,
  resolveCleanupSettings,
  resolveContentFilters,
  resolveNamingSettings,
} from './naming.js';
import { isSafeRelativePath, sanitizeSegment, toLongFsPath } from '../core/paths.js';
import type { ArchiveManifest, CleanupSettings, ContentFilters, ManifestEntry, NamingSettings, SiteProbe } from '../core/types.js';

export const AUDITS_DIRNAME = '.audits';
export const MANIFEST_FILENAME = '.moodle-archiver-manifest.json';
export const SITE_CACHE_FILENAME = '.moodle-archiver-site-cache.json';
export const REQUEST_HISTORY_FILENAME = '.moodle-archiver-requests.json';
export const SETTINGS_FILENAME = '.moodle-archiver-settings.json';
export const COURSE_AUDIT_FILENAME = '_audit.json';
export const DEFAULT_REQUEST_WINDOW_DAYS = 7;

export function getAuditsDir(outDir: string): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME));
}

export function getSettingsPath(outDir: string): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'settings.json'));
}

export function getRequestHistoryPath(outDir: string): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'requests.json'));
}

export function getSiteCachePath(outDir: string): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'site-cache.json'));
}

export function getRawHtmlDir(outDir: string, courseId: number): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'raw-html', `course-${courseId}`));
}

/**
 * Redact live Moodle CSRF sesskey tokens before saving raw HTML/JSON snapshots into `.audits/raw-html/`.
 */
export function redactMoodleSesskey(raw: string): string {
  return raw
    .replace(/(["']sesskey["']\s*:\s*["'])[A-Za-z0-9_-]+(["'])/gi, '$1[REDACTED]$2')
    .replace(/(name=["']sesskey["'][^>]*value=["'])[A-Za-z0-9_-]+(["'])/gi, '$1[REDACTED]$2')
    .replace(/(value=["'])[A-Za-z0-9_-]+(["'][^>]*name=["']sesskey["'])/gi, '$1[REDACTED]$2')
    .replace(/(\bsesskey=)[A-Za-z0-9_-]+/gi, '$1[REDACTED]');
}

/**
 * Save an exact fetched Moodle HTML page or AJAX state JSON into `<outDir>/.audits/raw-html/course-<id>/`
 * with sesskey tokens redacted (0 extra HTTP requests). Non-fatal on write errors.
 */
export async function saveRawMoodleHtml(
  outDir: string,
  courseId: number,
  filename: string,
  rawContent: string,
): Promise<string | null> {
  try {
    const dir = getRawHtmlDir(outDir, courseId);
    await fs.mkdir(dir, { recursive: true });
    const safeName = sanitizeSegment(filename, { isFile: true, maxLength: 100, fallback: 'page.html' });
    const targetPath = toLongFsPath(path.join(dir, safeName));
    const tmpPath = `${targetPath}.tmp`;
    await fs.writeFile(tmpPath, redactMoodleSesskey(rawContent), 'utf8');
    await fs.rename(tmpPath, targetPath);
    return targetPath;
  } catch {
    return null;
  }
}

async function readFileWithLegacyFallback(primaryPath: string, legacyPath: string): Promise<string> {
  try {
    return await fs.readFile(primaryPath, 'utf8');
  } catch {
    return await fs.readFile(legacyPath, 'utf8');
  }
}

/**
 * Non-secret persistent user customization preferences (auto-saved in `<outDir>/.moodle-archiver-settings.json`).
 * Never stores credentials, cookies, passwords, or URLs.
 */
export interface SavedPreferences {
  version: 1;
  updatedAt: string;
  naming: NamingSettings;
  filters: ContentFilters;
  cleanup: CleanupSettings;
  linkFormat: 'url' | 'html';
  includeHtmlSnapshots: boolean;
  concurrency: number;
  /** Optional per-file download size cap in MiB (0 = unlimited). */
  maxFileSizeMb: number;
  skipKnownModules: boolean;
  zipNameTemplate?: string;
  zipExcludePersonal?: boolean;
}

/**
 * Deterministic fingerprint of output-format settings (naming + linkFormat + path-affecting cleanup)
 * so the archiver can detect when a user changed format rules and upgrade/rename cleanly.
 */
export function computeFormatSignature(
  naming: Partial<NamingSettings> | undefined,
  linkFormat: 'url' | 'html' = 'url',
  cleanup?: Partial<CleanupSettings>,
): string {
  const resolved = resolveNamingSettings(naming);
  const resolvedCleanup = resolveCleanupSettings(cleanup);
  const payloadObj: Record<string, unknown> = {
    fileNameSource: resolved.fileNameSource,
    indexFolders: resolved.indexFolders,
    indexFiles: resolved.indexFiles,
    indexPadWidth: resolved.indexPadWidth,
    prefixWithCourse: resolved.prefixWithCourse,
    courseLabelMode: resolved.courseLabelMode,
    customCourseLabel: resolved.customCourseLabel,
    separator: resolved.separator,
    customTemplate: resolved.customTemplate,
    cleanHumanNoise: resolved.cleanHumanNoise,
    linkFormat,
  };
  if (resolved.verbosity !== 'full') {
    payloadObj.verbosity = resolved.verbosity;
  }
  if (resolved.shortenWeekLabels) {
    payloadObj.shortenWeekLabels = true;
  }
  if (resolved.folderTemplate) {
    payloadObj.folderTemplate = resolved.folderTemplate;
  }
  if (resolved.courseAliases && Object.keys(resolved.courseAliases).length > 0) {
    payloadObj.courseAliases = resolved.courseAliases;
  }
  if (resolvedCleanup.cleanGluedPrefixes) {
    payloadObj.cleanGluedPrefixes = true;
  }
  const payload = JSON.stringify(payloadObj);
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

export async function loadSavedPreferences(outDir: string): Promise<SavedPreferences | null> {
  try {
    const raw = await readFileWithLegacyFallback(
      getSettingsPath(outDir),
      toLongFsPath(path.join(outDir, SETTINGS_FILENAME)),
    );
    const parsed = JSON.parse(raw) as Partial<SavedPreferences>;
    if (!parsed || parsed.version !== 1) return null;
    const conc = Number(parsed.concurrency);
    const maxMb = Number(parsed.maxFileSizeMb);
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      naming: resolveNamingSettings({ ...DEFAULT_NAMING_SETTINGS, ...(parsed.naming ?? {}) }),
      filters: resolveContentFilters({ ...DEFAULT_CONTENT_FILTERS, ...(parsed.filters ?? {}) }),
      cleanup: resolveCleanupSettings({ ...DEFAULT_CLEANUP_SETTINGS, ...(parsed.cleanup ?? {}) }),
      linkFormat: parsed.linkFormat === 'html' ? 'html' : 'url',
      includeHtmlSnapshots: Boolean(parsed.includeHtmlSnapshots),
      concurrency: Number.isFinite(conc) && conc >= 1 ? Math.min(24, Math.floor(conc)) : 5,
      maxFileSizeMb: Number.isFinite(maxMb) && maxMb > 0 ? Math.min(10_240, Math.round(maxMb * 10) / 10) : 0,
      skipKnownModules: Boolean(parsed.skipKnownModules),
      zipNameTemplate: typeof parsed.zipNameTemplate === 'string' && parsed.zipNameTemplate.trim() ? parsed.zipNameTemplate.trim() : undefined,
      zipExcludePersonal: Boolean(parsed.zipExcludePersonal),
    };
  } catch {
    return null;
  }
}

export async function savePreferences(
  outDir: string,
  input: Partial<Omit<SavedPreferences, 'version' | 'updatedAt'>>,
): Promise<SavedPreferences> {
  const existing = await loadSavedPreferences(outDir);
  const conc = Number(input.concurrency ?? existing?.concurrency ?? 5);
  const maxMb = Number(input.maxFileSizeMb ?? existing?.maxFileSizeMb ?? 0);
  const next: SavedPreferences = {
    version: 1,
    updatedAt: new Date().toISOString(),
    naming: resolveNamingSettings({ ...(existing?.naming ?? DEFAULT_NAMING_SETTINGS), ...(input.naming ?? {}) }),
    filters: resolveContentFilters({ ...(existing?.filters ?? DEFAULT_CONTENT_FILTERS), ...(input.filters ?? {}) }),
    cleanup: resolveCleanupSettings({ ...(existing?.cleanup ?? DEFAULT_CLEANUP_SETTINGS), ...(input.cleanup ?? {}) }),
    linkFormat: input.linkFormat ?? existing?.linkFormat ?? 'url',
    includeHtmlSnapshots: input.includeHtmlSnapshots ?? existing?.includeHtmlSnapshots ?? false,
    concurrency: Number.isFinite(conc) && conc >= 1 ? Math.min(24, Math.floor(conc)) : 5,
    maxFileSizeMb: Number.isFinite(maxMb) && maxMb > 0 ? Math.min(10_240, Math.round(maxMb * 10) / 10) : 0,
    skipKnownModules: input.skipKnownModules ?? existing?.skipKnownModules ?? false,
    zipNameTemplate: input.zipNameTemplate !== undefined ? input.zipNameTemplate.trim() || undefined : existing?.zipNameTemplate,
    zipExcludePersonal: input.zipExcludePersonal ?? existing?.zipExcludePersonal ?? false,
  };
  const targetPath = getSettingsPath(outDir);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  await fs.rm(toLongFsPath(path.join(outDir, SETTINGS_FILENAME)), { force: true }).catch(() => undefined);
  return next;
}

export interface DailyRequestBucket {
  get: number;
  post: number;
  total: number;
}

export interface SyncRunRequestRecord {
  at: string;
  action: 'sync' | 'dry-run' | 'courses' | 'probe';
  courses: number;
  get: number;
  post: number;
  total: number;
  force?: boolean;
  skipKnown?: boolean;
  bulkZip?: boolean;
  courseZipsUsed?: number;
  folderZipsUsed?: number;
  zipExtracted?: number;
  zipMissed?: number;
  downloaded?: number;
  skipped?: number;
}

export interface RequestHistoryFile {
  version: 1;
  windowDays: number;
  buckets: Record<string, DailyRequestBucket>; // keyed by YYYY-MM-DD (UTC)
  /** Recent per-run request totals (capped at last 30 runs; zero secrets/URLs) for performance comparison. */
  runs?: SyncRunRequestRecord[];
}

function utcDateKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function pruneBuckets(
  buckets: Record<string, DailyRequestBucket>,
  windowDays: number,
  now: Date = new Date(),
): Record<string, DailyRequestBucket> {
  const cutoffMs = now.getTime() - Math.max(1, windowDays) * 86_400_000;
  const kept: Record<string, DailyRequestBucket> = {};
  for (const [day, counts] of Object.entries(buckets)) {
    const parsedMs = Date.parse(`${day}T00:00:00Z`);
    if (Number.isFinite(parsedMs) && parsedMs >= cutoffMs) {
      kept[day] = {
        get: Math.max(0, Number(counts?.get) || 0),
        post: Math.max(0, Number(counts?.post) || 0),
        total: Math.max(0, Number(counts?.total) || 0),
      };
    }
  }
  return kept;
}

export function sumRequestBuckets(buckets: Record<string, DailyRequestBucket>): DailyRequestBucket {
  let get = 0;
  let post = 0;
  let total = 0;
  for (const b of Object.values(buckets)) {
    get += b.get;
    post += b.post;
    total += b.total;
  }
  return { get, post, total };
}

/**
 * Load non-secret rolling N-day HTTP request counts (default assumption: 7 days,
 * since Moodle has no built-in default quota). Zero credentials, cookies, or URLs.
 */
export async function loadRequestHistory(
  outDir: string,
  windowDays = DEFAULT_REQUEST_WINDOW_DAYS,
  now: Date = new Date(),
): Promise<{ file: RequestHistoryFile; rollingTotal: DailyRequestBucket }> {
  let buckets: Record<string, DailyRequestBucket> = {};
  let runs: SyncRunRequestRecord[] = [];
  try {
    const raw = await readFileWithLegacyFallback(
      getRequestHistoryPath(outDir),
      toLongFsPath(path.join(outDir, REQUEST_HISTORY_FILENAME)),
    );
    const parsed = JSON.parse(raw) as Partial<RequestHistoryFile>;
    if (parsed && parsed.buckets && typeof parsed.buckets === 'object') {
      buckets = pruneBuckets(parsed.buckets, windowDays, now);
    }
    if (Array.isArray(parsed?.runs)) {
      runs = parsed.runs.slice(-30);
    }
  } catch {
    // Missing or unreadable history file — start clean.
  }
  const file: RequestHistoryFile = { version: 1, windowDays, buckets, ...(runs.length > 0 ? { runs } : {}) };
  return { file, rollingTotal: sumRequestBuckets(buckets) };
}

/**
 * Merge a session delta into today's UTC bucket, prune entries older than windowDays,
 * optionally append a per-run telemetry entry, and write atomically. Never stores credentials, cookies, or URLs.
 */
export async function addRequestHistoryDelta(
  outDir: string,
  delta: DailyRequestBucket,
  windowDays = DEFAULT_REQUEST_WINDOW_DAYS,
  now: Date = new Date(),
  runRecord?: Omit<SyncRunRequestRecord, 'at' | 'get' | 'post' | 'total'>,
): Promise<DailyRequestBucket> {
  const { file } = await loadRequestHistory(outDir, windowDays, now);
  const key = utcDateKey(now);
  const prev = file.buckets[key] ?? { get: 0, post: 0, total: 0 };
  file.buckets[key] = {
    get: prev.get + Math.max(0, delta.get),
    post: prev.post + Math.max(0, delta.post),
    total: prev.total + Math.max(0, delta.total),
  };
  if (runRecord) {
    const nextRuns = Array.isArray(file.runs) ? [...file.runs] : [];
    nextRuns.push({
      at: now.toISOString(),
      ...runRecord,
      get: Math.max(0, delta.get),
      post: Math.max(0, delta.post),
      total: Math.max(0, delta.total),
    });
    file.runs = nextRuns.slice(-30);
  }
  const targetPath = getRequestHistoryPath(outDir);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  await fs.rm(toLongFsPath(path.join(outDir, REQUEST_HISTORY_FILENAME)), { force: true }).catch(() => undefined);
  return sumRequestBuckets(file.buckets);
}

/**
 * Persistent non-secret cache of public Moodle site probe results (version & Mobile API flag).
 * Never stores credentials, cookies, usernames, or session tokens.
 */
export async function loadSiteProbeCache(outDir: string, baseUrl: string): Promise<SiteProbe | null> {
  const primaryPath = getSiteCachePath(outDir);
  const legacyPath = toLongFsPath(path.join(outDir, SITE_CACHE_FILENAME));
  try {
    let raw: string;
    let migratedFromLegacy = false;
    try {
      raw = await fs.readFile(primaryPath, 'utf8');
    } catch {
      raw = await fs.readFile(legacyPath, 'utf8');
      migratedFromLegacy = true;
    }
    const parsed = JSON.parse(raw) as Record<string, SiteProbe>;
    if (migratedFromLegacy && parsed && typeof parsed === 'object') {
      await fs.mkdir(path.dirname(primaryPath), { recursive: true }).catch(() => undefined);
      await fs.writeFile(primaryPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8').catch(() => undefined);
      await fs.rm(legacyPath, { force: true }).catch(() => undefined);
    }
    const entry = parsed?.[baseUrl];
    if (entry && entry.baseUrl === baseUrl) {
      return entry;
    }
  } catch {
    // Missing or unreadable cache — ignore cleanly.
  }
  return null;
}

export async function saveSiteProbeCache(outDir: string, probe: SiteProbe): Promise<void> {
  const targetPath = getSiteCachePath(outDir);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  let all: Record<string, SiteProbe> = {};
  try {
    const raw = await readFileWithLegacyFallback(targetPath, toLongFsPath(path.join(outDir, SITE_CACHE_FILENAME)));
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      all = parsed as Record<string, SiteProbe>;
    }
  } catch {
    // Fresh cache file.
  }
  // Store strictly public probe fields (never credentials or cookies).
  all[probe.baseUrl] = {
    baseUrl: probe.baseUrl,
    reachable: Boolean(probe.reachable),
    siteName: probe.siteName,
    moodleVersion: probe.moodleVersion,
    loginType: probe.loginType,
    enableWebServices: Boolean(probe.enableWebServices),
    enableMobileWebService: Boolean(probe.enableMobileWebService),
    recommendedMode: probe.recommendedMode,
    notes: Array.isArray(probe.notes) ? probe.notes : [],
  };
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  await fs.rm(toLongFsPath(path.join(outDir, SITE_CACHE_FILENAME)), { force: true }).catch(() => undefined);
}

export interface CourseAuditEntry {
  key: string;
  moduleType: string;
  kind: string;
  title: string;
  sourceUrl?: string;
  /** Path relative to the course directory. */
  localPath: string;
  /** Original server filename when known (used for local format upgrades without re-downloading). */
  originalFilename?: string;
  /** Original Moodle hierarchy metadata (used for lossless 0-request offline reformatting). */
  sectionTitle?: string;
  subsectionTitle?: string;
  orderIndex?: number;
  isMetaFile?: boolean;
  status: 'downloaded' | 'skipped' | 'failed';
  sizeBytes: number;
  contentHash?: string;
  fileSha1?: string;
  duplicateOf?: string;
  etag?: string;
  lastModified?: string;
  /** Moodle creation, upload, or last-modified date (ISO 8601 when parseable, else cleaned date string). */
  moodleDate?: string;
  error?: string;
  updatedAt: string;
}

export interface CourseAuditDuplicateGroup {
  /** Canonical POSIX relative path kept on disk. */
  kept: string;
  /** Duplicate POSIX relative paths detected (either linked/removed or marked read-only). */
  duplicates: string[];
  /** SHA-1 hash shared by the duplicate group when known. */
  sha1?: string;
  action: 'deduplicated' | 'marked';
}

export interface CourseAuditSuppressedLabel {
  title: string;
  sectionPath: string[];
  duplicateOfForum: string;
}

export interface CourseAuditFile {
  version: 1;
  baseUrl: string;
  courseId: number;
  courseName: string;
  courseShortName?: string;
  courseFolder: string;
  source: 'ajax' | 'dom';
  updatedAt: string;
  naming: NamingSettings;
  linkFormat?: 'url' | 'html';
  formatSignature?: string;
  counts: {
    total: number;
    downloaded: number;
    skipped: number;
    failed: number;
  };
  /** Per-course duplicate file groups (recorded for both markDuplicates and dedupeFiles). */
  duplicates?: CourseAuditDuplicateGroup[];
  /** Same-section Labels suppressed as duplicates of Forum posts when dedupeSectionLabels is enabled. */
  suppressedLabels?: CourseAuditSuppressedLabel[];
  items: Record<string, CourseAuditEntry>;
}

export function getCourseAuditPath(outDir: string, courseFolder: string): string {
  const safeKey = sanitizeSegment(courseFolder, { maxLength: 100, fallback: 'course' });
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'courses', `${safeKey}.audit.json`));
}

export async function loadCourseAudit(outDir: string, courseFolder: string): Promise<CourseAuditFile | null> {
  try {
    const primary = getCourseAuditPath(outDir, courseFolder);
    const legacy = toLongFsPath(path.join(outDir, courseFolder, COURSE_AUDIT_FILENAME));
    const raw = await readFileWithLegacyFallback(primary, legacy);
    const parsed = JSON.parse(raw) as Partial<CourseAuditFile>;
    if (parsed && parsed.version === 1 && parsed.items && typeof parsed.items === 'object') {
      // Drop entries whose localPath could escape the course folder (tampered/corrupt file).
      const items: Record<string, CourseAuditEntry> = {};
      for (const [key, entry] of Object.entries(parsed.items)) {
        if (entry && typeof entry === 'object' && isSafeRelativePath(entry.localPath)) {
          items[key] = entry;
        }
      }
      return { ...(parsed as CourseAuditFile), items };
    }
  } catch {
    // Missing or unreadable audit file.
  }
  return null;
}

export async function saveCourseAudit(outDir: string, courseFolder: string, audit: CourseAuditFile): Promise<void> {
  const targetPath = getCourseAuditPath(outDir, courseFolder);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  audit.updatedAt = new Date().toISOString();
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  // Remove legacy `<Course>/_audit.json` so the Obsidian vault stays clean.
  await fs.rm(toLongFsPath(path.join(outDir, courseFolder, COURSE_AUDIT_FILENAME)), { force: true }).catch(() => undefined);
}

export function getManifestPath(outDir: string): string {
  return toLongFsPath(path.join(outDir, AUDITS_DIRNAME, 'manifest.json'));
}

export function createEmptyManifest(baseUrl: string): ArchiveManifest {
  return {
    version: 1,
    baseUrl,
    updatedAt: new Date().toISOString(),
    entries: {},
  };
}

/**
 * Keep only manifest entries whose relativePath stays inside outDir.
 * Unsafe entries are dropped (and re-downloaded to a fresh, sanitized path on the next sync).
 */
function filterSafeManifestEntries(entries: Record<string, ManifestEntry>): Record<string, ManifestEntry> {
  const safe: Record<string, ManifestEntry> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry && typeof entry === 'object' && isSafeRelativePath(entry.relativePath)) {
      if (entry.duplicateOf && !isSafeRelativePath(entry.duplicateOf)) {
        const { duplicateOf: _drop, ...cleaned } = entry;
        safe[key] = cleaned;
      } else {
        safe[key] = entry;
      }
    }
  }
  return safe;
}

export async function loadManifest(outDir: string, baseUrl: string): Promise<ArchiveManifest> {
  const filePath = getManifestPath(outDir);
  const legacyPath = toLongFsPath(path.join(outDir, MANIFEST_FILENAME));
  try {
    const raw = await readFileWithLegacyFallback(filePath, legacyPath);
    const parsed = JSON.parse(raw) as Partial<ArchiveManifest>;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return {
        version: 1,
        baseUrl: parsed.baseUrl || baseUrl,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        formatSignature: typeof parsed.formatSignature === 'string' ? parsed.formatSignature : undefined,
        entries: filterSafeManifestEntries(parsed.entries),
      };
    }
  } catch {
    // Missing or unreadable manifest — start clean.
  }
  return createEmptyManifest(baseUrl);
}

export async function saveManifest(outDir: string, manifest: ArchiveManifest): Promise<void> {
  const targetPath = getManifestPath(outDir);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  await fs.rm(toLongFsPath(path.join(outDir, MANIFEST_FILENAME)), { force: true }).catch(() => undefined);
}

export function upsertManifestEntry(manifest: ArchiveManifest, entry: ManifestEntry): void {
  manifest.entries[entry.key] = entry;
}
