import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArchiveManifest, ManifestEntry, NamingSettings, SiteProbe } from './types.js';

export const MANIFEST_FILENAME = '.moodle-archiver-manifest.json';
export const SITE_CACHE_FILENAME = '.moodle-archiver-site-cache.json';
export const COURSE_AUDIT_FILENAME = '_audit.json';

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
      return parsed as CourseAuditFile;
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
        entries: parsed.entries,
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
