import fs from 'node:fs/promises';
import path from 'node:path';
import { isSafeRelativePath } from './paths.js';
import type { ArchiveManifest, ManifestEntry, NamingSettings, SiteProbe } from './types.js';

export const MANIFEST_FILENAME = '.moodle-archiver-manifest.json';
export const SITE_CACHE_FILENAME = '.moodle-archiver-site-cache.json';
export const REQUEST_HISTORY_FILENAME = '.moodle-archiver-requests.json';
export const COURSE_AUDIT_FILENAME = '_audit.json';
export const DEFAULT_REQUEST_WINDOW_DAYS = 7;

export interface DailyRequestBucket {
  get: number;
  post: number;
  total: number;
}

export interface RequestHistoryFile {
  version: 1;
  windowDays: number;
  buckets: Record<string, DailyRequestBucket>; // keyed by YYYY-MM-DD (UTC)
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
  try {
    const raw = await fs.readFile(path.join(outDir, REQUEST_HISTORY_FILENAME), 'utf8');
    const parsed = JSON.parse(raw) as Partial<RequestHistoryFile>;
    if (parsed && parsed.buckets && typeof parsed.buckets === 'object') {
      buckets = pruneBuckets(parsed.buckets, windowDays, now);
    }
  } catch {
    // Missing or unreadable history file — start clean.
  }
  const file: RequestHistoryFile = { version: 1, windowDays, buckets };
  return { file, rollingTotal: sumRequestBuckets(buckets) };
}

/**
 * Merge a session delta into today's UTC bucket, prune entries older than windowDays,
 * and write atomically. Never stores credentials, cookies, or URLs.
 */
export async function addRequestHistoryDelta(
  outDir: string,
  delta: DailyRequestBucket,
  windowDays = DEFAULT_REQUEST_WINDOW_DAYS,
  now: Date = new Date(),
): Promise<DailyRequestBucket> {
  const { file } = await loadRequestHistory(outDir, windowDays, now);
  const key = utcDateKey(now);
  const prev = file.buckets[key] ?? { get: 0, post: 0, total: 0 };
  file.buckets[key] = {
    get: prev.get + Math.max(0, delta.get),
    post: prev.post + Math.max(0, delta.post),
    total: prev.total + Math.max(0, delta.total),
  };
  await fs.mkdir(outDir, { recursive: true });
  const targetPath = path.join(outDir, REQUEST_HISTORY_FILENAME);
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
  return sumRequestBuckets(file.buckets);
}

/**
 * Persistent non-secret cache of public Moodle site probe results (version & Mobile API flag).
 * Never stores credentials, cookies, usernames, or session tokens.
 */
export async function loadSiteProbeCache(outDir: string, baseUrl: string): Promise<SiteProbe | null> {
  try {
    const raw = await fs.readFile(path.join(outDir, SITE_CACHE_FILENAME), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, SiteProbe>;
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
  await fs.mkdir(outDir, { recursive: true });
  const targetPath = path.join(outDir, SITE_CACHE_FILENAME);
  let all: Record<string, SiteProbe> = {};
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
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
}

export interface CourseAuditEntry {
  key: string;
  moduleType: string;
  kind: string;
  title: string;
  sourceUrl?: string;
  /** Path relative to the course directory. */
  localPath: string;
  status: 'downloaded' | 'skipped' | 'failed';
  sizeBytes: number;
  contentHash?: string;
  etag?: string;
  lastModified?: string;
  error?: string;
  updatedAt: string;
}

export interface CourseAuditFile {
  version: 1;
  baseUrl: string;
  courseId: number;
  courseName: string;
  courseFolder: string;
  source: 'ajax' | 'dom';
  updatedAt: string;
  naming: NamingSettings;
  counts: {
    total: number;
    downloaded: number;
    skipped: number;
    failed: number;
  };
  items: Record<string, CourseAuditEntry>;
}

export function getCourseAuditPath(outDir: string, courseFolder: string): string {
  return path.join(outDir, courseFolder, COURSE_AUDIT_FILENAME);
}

export async function loadCourseAudit(outDir: string, courseFolder: string): Promise<CourseAuditFile | null> {
  try {
    const raw = await fs.readFile(getCourseAuditPath(outDir, courseFolder), 'utf8');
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
  const dir = path.join(outDir, courseFolder);
  await fs.mkdir(dir, { recursive: true });
  audit.updatedAt = new Date().toISOString();
  const targetPath = path.join(dir, COURSE_AUDIT_FILENAME);
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
}

export function getManifestPath(outDir: string): string {
  return path.join(outDir, MANIFEST_FILENAME);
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
      safe[key] = entry;
    }
  }
  return safe;
}

export async function loadManifest(outDir: string, baseUrl: string): Promise<ArchiveManifest> {
  const filePath = getManifestPath(outDir);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ArchiveManifest>;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return {
        version: 1,
        baseUrl: parsed.baseUrl || baseUrl,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        entries: filterSafeManifestEntries(parsed.entries),
      };
    }
  } catch {
    // Missing or unreadable manifest — start clean.
  }
  return createEmptyManifest(baseUrl);
}

export async function saveManifest(outDir: string, manifest: ArchiveManifest): Promise<void> {
  await fs.mkdir(outDir, { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  const targetPath = getManifestPath(outDir);
  const tmpPath = `${targetPath}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.rename(tmpPath, targetPath);
}

export function upsertManifestEntry(manifest: ArchiveManifest, entry: ManifestEntry): void {
  manifest.entries[entry.key] = entry;
}
