import * as cheerio from 'cheerio';
import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { detectAccessWarning, extractPageTitle, isLoginPageHtml, normalizeBaseUrl, type MoodleClient } from '../moodle/client.js';
import { normalizeMoodleDate } from '../moodle/html.js';
import { describeError, redactUrl } from '../core/logger.js';
import {
  COURSE_AUDIT_FILENAME,
  computeFormatSignature,
  getCourseAuditPath,
  loadCourseAudit,
  loadManifest,
  saveCourseAudit,
  saveManifest,
  upsertManifestEntry,
  type CourseAuditDuplicateGroup,
  type CourseAuditEntry,
  type CourseAuditFile,
  type CourseAuditSuppressedLabel,
} from './manifest.js';
import {
  findFileInFolderZip,
  findFileInMoodleZip,
  parseMoodleCourseZip,
  parseMoodleFolderZip,
  parseZipBuffer,
  type ParsedMoodleCourseZip,
  type ParsedMoodleFolderZip,
} from '../moodle/moodle-zip.js';
import {
  LEGACY_COURSE_SUMMARY_FILENAME,
  LEGACY_INDEX_FILENAME,
  LEGACY_SECTION_SUMMARY_FILENAME,
  buildObsidianIndexes,
  writeObsidianIndexes,
} from './obsidian.js';
import { LEGACY_UNDERSCORE_CONTENT_FILES } from '../moodle/scanner.js';
import { formatLayeredFileName, isCodeOrDataExtension, resolveCleanupSettings, resolveCourseFolderName, resolveNamingSettings } from './naming.js';
import { ensureUniqueRelativePath, isPathInside, joinRelativePath, safeDecodeSegment, sanitizeSegment, toFsPath, toLongFsPath } from '../core/paths.js';
import type {
  ArchiveItem,
  ArchiveManifest,
  CleanupSettings,
  CourseScanResult,
  DryRunCourseReport,
  DuplicateGroupReport,
  ManifestEntry,
  NamingSettings,
  SyncOptions,
  SyncSummary,
} from '../core/types.js';

class FileSizeLimitError extends Error {
  readonly actualBytes: number;
  readonly limitBytes: number;
  constructor(actualBytes: number, limitBytes: number) {
    const actualMb = (actualBytes / 1_048_576).toFixed(1);
    const limitMb = (limitBytes / 1_048_576).toFixed(1);
    super(`File size (${actualMb} MiB) exceeds configured limit (${limitMb} MiB)`);
    this.name = 'FileSizeLimitError';
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

const VALID_FILE_EXT_RE = /\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}$/;
const LEGACY_GENERATED_FILENAMES = new Set<string>([
  LEGACY_INDEX_FILENAME,
  LEGACY_SECTION_SUMMARY_FILENAME,
  LEGACY_COURSE_SUMMARY_FILENAME,
  ...LEGACY_UNDERSCORE_CONTENT_FILES,
]);
const COLLISION_COPY_RE = /^(.+)\s+\((\d+)\)(\.[A-Za-z0-9]{1,10})?$/;

const DOWNLOAD_TIMEOUT_MS = 180_000;

const CONTENT_TYPE_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
};

export function inferExtensionFromContentType(contentType: string | null): string {
  if (!contentType) return '';
  const mime = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return CONTENT_TYPE_EXT[mime] ?? '';
}

function decodeContentDispositionName(
  headerValue: string | null,
  fallbackUrl: string,
  contentType: string | null,
): string {
  let rawName = '';
  if (headerValue) {
    const utf8Match = headerValue.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8Match?.[1]) {
      rawName = safeDecodeSegment(utf8Match[1]);
    } else {
      const quotedMatch = headerValue.match(/filename="?([^";]+)"?/i);
      if (quotedMatch?.[1]) {
        // Moodle sometimes exposes raw UTF-8 bytes as Latin-1 in header strings.
        rawName = safeDecodeSegment(Buffer.from(quotedMatch[1], 'latin1').toString('utf8'));
      }
    }
  }
  if (!rawName) {
    try {
      rawName = safeDecodeSegment(new URL(fallbackUrl).pathname.split('/').pop() || 'file');
    } catch {
      rawName = 'file';
    }
  }
  let sanitized = sanitizeSegment(rawName, { isFile: true, fallback: 'file' });
  const hasExt = /\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}$/.test(sanitized);
  if (!hasExt) {
    const inferred = inferExtensionFromContentType(contentType);
    if (inferred) sanitized = sanitizeSegment(`${sanitized}${inferred}`, { isFile: true, fallback: 'file' });
  }
  return sanitized;
}

export function isUnexpectedHtmlResponse(contentType: string | null, finalUrl: string, bodyHint = ''): boolean {
  const mime = (contentType?.split(';')[0] ?? '').trim().toLowerCase();
  if (/\/login\/index\.php/i.test(finalUrl)) return true;
  if (mime === 'text/html' && (!bodyHint || isLoginPageHtml(bodyHint, finalUrl))) return true;
  return false;
}

/**
 * True when a `/pluginfile.php/` URL intentionally serves an uploaded `.html`/`.htm`
 * file resource (not a login page and not a `mod/resource/view.php` wrapper).
 */
export function isDirectHtmlFileResource(finalUrl: string, isLogin: boolean): boolean {
  if (isLogin) return false;
  try {
    const parsed = new URL(finalUrl);
    return /\/pluginfile\.php\//i.test(parsed.pathname) && /\.html?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Moodle serves an HTML wrapper page for `mod_resource` files configured as
 * Embed, In frame, Open in popup, or New window. Extract the underlying
 * same-origin `/pluginfile.php/` URL so the binary file can be downloaded.
 */
export function extractResourceDownloadUrl(html: string, pageUrl: string, origin: string): string | null {
  const $ = cheerio.load(html);
  const candidates: Array<string | undefined> = [];

  // Primary embedded media / document containers.
  candidates.push($('#resourceobject').attr('data'));
  $('object[data], embed[src], iframe[src], video source[src], audio source[src], img.resourceimage[src]').each(
    (_, el) => {
      const node = $(el);
      candidates.push(node.attr('data') || node.attr('src'));
    },
  );
  // Moodle's fallback workaround links ("Click X to view the file.").
  $('.resourceworkaround a[href], .resourcecontent a[href], #region-main a[href*="/pluginfile.php/"]').each((_, el) => {
    candidates.push($(el).attr('href'));
  });

  for (const raw of candidates) {
    if (!raw || !raw.trim()) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw.trim(), pageUrl);
    } catch {
      continue;
    }
    if (parsed.origin !== origin) continue;
    if (!/\/pluginfile\.php\//i.test(parsed.pathname)) continue;
    return parsed.href;
  }
  return null;
}

/**
 * Compute the desired POSIX relative path for an item under the active NamingSettings.
 * For `filenameFromResponse` items that were already downloaded once, uses the saved
 * `originalFilename` (or existing basename) so we can rename locally without re-downloading.
 */
export function computeDesiredRelativePath(
  item: ArchiveItem,
  courseFolder: string,
  existing: ManifestEntry | undefined,
  naming: NamingSettings,
  cleanup?: Partial<CleanupSettings>,
): { desiredRel: string; hasBrokenExtension: boolean } {
  const baseRel = joinRelativePath([courseFolder, item.relativePath]);
  if (!item.filenameFromResponse) {
    return { desiredRel: baseRel, hasBrokenExtension: false };
  }
  if (!existing) {
    return { desiredRel: baseRel, hasBrokenExtension: false };
  }
  const existingBase = path.posix.basename(existing.relativePath);
  const origCandidate = existing.originalFilename || existingBase;
  const hasBrokenExtension = item.kind === 'file' && !VALID_FILE_EXT_RE.test(origCandidate);
  if (hasBrokenExtension) {
    return { desiredRel: baseRel, hasBrokenExtension: true };
  }
  const formattedName = formatLayeredFileName(
    {
      courseId: item.courseId,
      courseName: item.courseName,
      courseShortName: item.courseShortName,
      sectionTitle: item.sectionTitle,
      subsectionTitle: item.subsectionTitle,
      orderIndex: item.orderIndex,
      siteTitle: item.title,
      originalFilename: origCandidate,
      isMetaFile: item.isMetaFile,
      moodleDate: item.moodleDate ?? existing.moodleDate,
    },
    naming,
    cleanup,
  );
  const dirPart = baseRel.includes('/') ? baseRel.slice(0, baseRel.lastIndexOf('/')) : '';
  return { desiredRel: joinRelativePath([dirPart, formattedName]), hasBrokenExtension: false };
}

/** Rename/move a file safely, handling Windows case-only renames & long paths via an intermediate temp path. */
async function moveFileSafe(oldAbs: string, newAbs: string): Promise<void> {
  const fromPath = toLongFsPath(oldAbs);
  const toPath = toLongFsPath(newAbs);
  if (fromPath === toPath) return;
  await fs.mkdir(path.dirname(toPath), { recursive: true });
  if (process.platform === 'win32' && fromPath.toLowerCase() === toPath.toLowerCase()) {
    const tmp = `${fromPath}.renaming-${Date.now()}.tmp`;
    await fs.rename(fromPath, tmp);
    await fs.rename(tmp, toPath);
    return;
  }
  await fs.rename(fromPath, toPath);
}

function normalizeUrlForReuse(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    parsed.searchParams.delete('forcedownload');
    return parsed.href;
  } catch {
    return null;
  }
}

async function sha1File(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = createReadStream(toLongFsPath(absPath));
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Purge superseded paths, legacy generated files (`_Index.md`, `_Section Summary.md`, `_Course Summary.md`),
 * verified byte-identical collision duplicates (`file (2).ext` matching `file.ext`), and empty leftover folders
 * strictly inside a synced course directory. Never touches unrelated user files outside the course or non-duplicate files.
 */
async function purgeCourseStaleAndDuplicates(
  outDir: string,
  courseFolder: string,
  activeRelPaths: Set<string>,
  supersededRelPaths: Set<string>,
  useLongPaths: boolean,
  logger: MoodleClient['logger'],
  removeRootIfEmpty = false,
): Promise<number> {
  let purged = 0;
  const coursePrefix = `${courseFolder}/`.toLowerCase();
  const activeLower = new Set(Array.from(activeRelPaths, (p) => p.toLowerCase()));

  // 1. Delete superseded old paths from items that migrated/upgraded to a new path.
  for (const oldRel of supersededRelPaths) {
    if (!oldRel.toLowerCase().startsWith(coursePrefix)) continue;
    if (activeLower.has(oldRel.toLowerCase())) continue;
    try {
      const abs = toFsPath(outDir, oldRel, useLongPaths);
      await fs.rm(abs, { force: true });
      purged += 1;
      logger.info('sync', 'purge.superseded', { path: oldRel });
    } catch {
      // Ignore already-gone or invalid paths.
    }
  }

  // 2. Walk the course directory to remove legacy generated files, verified byte-identical `(2)` duplicates, and empty dirs.
  const courseRootAbs = path.resolve(outDir, courseFolder);
  if (!isPathInside(outDir, courseRootAbs)) return purged;

  const walk = async (dirAbs: string, relDir: string): Promise<boolean> => {
    let entries;
    try {
      entries = await fs.readdir(toLongFsPath(dirAbs, useLongPaths), { withFileTypes: true });
    } catch {
      return false;
    }

    const fileMap = new Map<string, string>(); // lower name -> actual name
    for (const ent of entries) {
      if (ent.isFile()) fileMap.set(ent.name.toLowerCase(), ent.name);
    }

    for (const ent of entries) {
      const childAbs = path.join(dirAbs, ent.name);
      const childLongAbs = toLongFsPath(childAbs, useLongPaths);
      const childRel = joinRelativePath([relDir, ent.name]);
      if (ent.isDirectory()) {
        const isEmpty = await walk(childAbs, childRel);
        if (isEmpty && childAbs !== courseRootAbs) {
          await fs.rmdir(childLongAbs).catch(() => undefined);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      if (ent.name === COURSE_AUDIT_FILENAME) {
        if (removeRootIfEmpty) {
          await fs.rm(childLongAbs, { force: true }).catch(() => undefined);
          purged += 1;
          logger.info('sync', 'purge.legacy', { path: childRel });
        }
        continue;
      }
      if (activeLower.has(childRel.toLowerCase())) continue;

      // 2a. Legacy generated metadata files (_Index.md, _Section Summary.md, _Course Summary.md,
      //     legacy _-prefixed content notes) and stale renamed "<Old Folder> Index.md" files not in activeLower.
      if (LEGACY_GENERATED_FILENAMES.has(ent.name) || ent.name.endsWith(' Index.md')) {
        await fs.rm(childLongAbs, { force: true }).catch(() => undefined);
        purged += 1;
        logger.info('sync', 'purge.legacy', { path: childRel });
        continue;
      }

      // 2b. Verified byte-identical collision copies like "Notes (2).pdf" when "Notes.pdf" exists with identical SHA-1.
      const copyMatch = ent.name.match(COLLISION_COPY_RE);
      if (copyMatch) {
        const canonicalName = `${copyMatch[1]}${copyMatch[3] ?? ''}`;
        const actualCanonical = fileMap.get(canonicalName.toLowerCase());
        if (actualCanonical && actualCanonical !== ent.name) {
          const canonicalLongAbs = toLongFsPath(path.join(dirAbs, actualCanonical), useLongPaths);
          try {
            const [s1, s2] = await Promise.all([fs.stat(childLongAbs), fs.stat(canonicalLongAbs)]);
            if (s1.size === s2.size) {
              const [h1, h2] = await Promise.all([sha1File(childLongAbs), sha1File(canonicalLongAbs)]);
              if (h1 === h2) {
                await fs.rm(childLongAbs, { force: true });
                purged += 1;
                logger.info('sync', 'purge.duplicate', { duplicate: childRel, kept: joinRelativePath([relDir, actualCanonical]) });
              }
            }
          } catch {
            // Skip if file disappeared or couldn't be read.
          }
        }
      }
    }

    try {
      const after = await fs.readdir(toLongFsPath(dirAbs, useLongPaths));
      return after.length === 0;
    } catch {
      return false;
    }
  };

  const rootEmpty = await walk(courseRootAbs, courseFolder);
  if (removeRootIfEmpty && rootEmpty) {
    await fs.rmdir(toLongFsPath(courseRootAbs, useLongPaths)).catch(() => undefined);
    logger.info('sync', 'purge.renamed-course-dir', { folder: courseFolder });
  }
  return purged;
}

export function buildCourseReport(
  scan: CourseScanResult,
  manifest: ArchiveManifest,
  options: {
    naming?: NamingSettings;
    cleanup?: Partial<CleanupSettings>;
    linkFormat?: 'url' | 'html';
    existingFormatSignature?: string;
  } = {},
): DryRunCourseReport {
  const naming = resolveNamingSettings(options.naming);
  const cleanup = resolveCleanupSettings(options.cleanup);
  const linkFormat = options.linkFormat ?? 'url';
  const currentSig = computeFormatSignature(naming, linkFormat, cleanup);
  const prevSig = options.existingFormatSignature ?? manifest.formatSignature;
  const formatChanged = Boolean(prevSig && prevSig !== currentSig);
  const courseFolder = resolveCourseFolderName(
    scan.course.fullname,
    scan.course.shortname,
    naming,
    cleanup,
    `course-${scan.course.id}`,
    scan.course.id,
  );

  let newItems = 0;
  let modifiedItems = 0;
  let migratedItems = 0;
  let unchangedItems = 0;
  let knownBytes = 0;
  const byModuleType: Record<string, number> = {};
  const byKind: Record<string, number> = {};

  for (const item of scan.items) {
    byModuleType[item.moduleType] = (byModuleType[item.moduleType] ?? 0) + 1;
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    knownBytes += item.sizeBytes ?? 0;

    const existing = manifest.entries[item.key];
    if (!existing) {
      newItems += 1;
      continue;
    }
    const { desiredRel, hasBrokenExtension } = computeDesiredRelativePath(item, courseFolder, existing, naming, cleanup);
    if (hasBrokenExtension || (item.contentHash && existing.contentHash && existing.contentHash !== item.contentHash)) {
      modifiedItems += 1;
    } else if (existing.relativePath !== desiredRel) {
      migratedItems += 1;
    } else {
      unchangedItems += 1;
    }
  }

  return {
    courseId: scan.course.id,
    courseName: scan.course.fullname,
    source: scan.source,
    downloadContentAvailable: Boolean(scan.downloadContentUrl),
    totalItems: scan.items.length,
    newItems,
    modifiedItems,
    migratedItems,
    unchangedItems,
    formatChanged,
    sectionCount: scan.sections.filter((s) => !s.isSubsection).length,
    subsectionCount: scan.sections.filter((s) => s.isSubsection).length,
    knownBytes,
    byModuleType,
    byKind,
    warnings: scan.warnings,
  };
}

/**
 * Sync (or dry-run) one or more scanned courses into outDir with incremental manifest tracking,
 * automatic format-change upgrades (in-place renames without re-downloading), and legacy/duplicate purging.
 */
export async function syncCourses(
  client: MoodleClient,
  scans: CourseScanResult[],
  options: SyncOptions,
): Promise<SyncSummary> {
  const startedAt = Date.now();
  const reqStart = client.stats ? { ...client.stats } : { get: 0, post: 0, total: 0 };
  const dryRun = Boolean(options.dryRun);
  const concurrency = Math.max(1, Math.min(24, options.concurrency ?? 5));
  const maxFileSizeBytes =
    typeof options.maxFileSizeMb === 'number' && Number.isFinite(options.maxFileSizeMb) && options.maxFileSizeMb > 0
      ? Math.round(options.maxFileSizeMb * 1_048_576)
      : 0;
  const useLongPaths = options.useLongPaths ?? process.platform === 'win32';
  const naming = resolveNamingSettings(options.naming);
  const cleanup = resolveCleanupSettings(options.cleanup);
  const linkFormat = options.linkFormat ?? 'url';
  const currentFormatSig = computeFormatSignature(naming, linkFormat, cleanup);
  const selectedKeySet = options.selectedKeys ? new Set(options.selectedKeys) : null;
  const manifest = await loadManifest(options.outDir, client.baseUrl);

  // Cross-origin safety guard: refuse to mix two different Moodle sites into the same outDir / manifest.
  if (manifest.baseUrl && Object.keys(manifest.entries).length > 0) {
    let manifestNorm = manifest.baseUrl;
    let clientNorm = client.baseUrl;
    try {
      manifestNorm = normalizeBaseUrl(manifest.baseUrl);
      clientNorm = normalizeBaseUrl(client.baseUrl);
    } catch {
      // Fall back to raw comparison if malformed.
    }
    if (manifestNorm.toLowerCase() !== clientNorm.toLowerCase()) {
      throw new Error(
        `Output directory "${options.outDir}" already belongs to a different Moodle site (${manifestNorm}). Choose a separate site profile or output folder (or migrate flat courses into a site subfolder first) to avoid mixing courses.`,
      );
    }
  }

  const workQueue: Array<{ item: ArchiveItem; courseFolder: string }> = [];
  const usedPaths = new Set<string>();
  const syncedCourseIds = new Set<number>();
  const courseAudits = new Map<
    number,
    { folder: string; previousFolders: Set<string>; file: CourseAuditFile; prevSig?: string }
  >();
  const courseZips = new Map<number, ParsedMoodleCourseZip>();
  let courseZipsUsed = 0;
  let folderZipsUsed = 0;
  let zipExtracted = 0;
  let zipMissed = 0;

  for (const scan of scans) {
    syncedCourseIds.add(scan.course.id);
    if (scan.courseZip) {
      courseZips.set(scan.course.id, scan.courseZip as ParsedMoodleCourseZip);
      courseZipsUsed += 1;
    } else if (!dryRun && options.useCourseZip && scan.downloadContentUrl && typeof client.downloadCourseZip === 'function') {
      const pendingFiles = scan.items.filter(
        (it) => it.kind === 'file' && (options.force || !manifest.entries[it.key]),
      ).length;
      if (options.force || pendingFiles >= 3) {
        const zipBuf = await client.downloadCourseZip(scan.downloadContentUrl, options.signal).catch(() => null);
        if (zipBuf) {
          try {
            courseZips.set(scan.course.id, parseMoodleCourseZip(parseZipBuffer(zipBuf)));
            courseZipsUsed += 1;
          } catch {
            // Fall back seamlessly to normal individual file downloads.
          }
        }
      }
    }
    const courseFolder = resolveCourseFolderName(
      scan.course.fullname,
      scan.course.shortname,
      naming,
      cleanup,
      `course-${scan.course.id}`,
      scan.course.id,
    );
    let existingAudit = await loadCourseAudit(options.outDir, courseFolder);
    let auditSourceFolder = courseFolder;
    if (!existingAudit) {
      const legacyCourseFolder = sanitizeSegment(scan.course.fullname, { fallback: `course-${scan.course.id}` });
      if (legacyCourseFolder !== courseFolder) {
        const legacyAudit = await loadCourseAudit(options.outDir, legacyCourseFolder);
        if (legacyAudit) {
          existingAudit = legacyAudit;
          auditSourceFolder = legacyCourseFolder;
        }
      }
    }
    const prevSig = existingAudit
      ? existingAudit.formatSignature ?? computeFormatSignature(existingAudit.naming, existingAudit.linkFormat ?? 'url')
      : manifest.formatSignature;
    // Hydrate root manifest from per-course _audit.json if a course folder was moved or synced standalone.
    if (existingAudit) {
      for (const entry of Object.values(existingAudit.items)) {
        if (entry.status === 'failed' || manifest.entries[entry.key]) continue;
        manifest.entries[entry.key] = {
          key: entry.key,
          courseId: scan.course.id,
          relativePath: joinRelativePath([auditSourceFolder, entry.localPath]),
          savedPath: path.resolve(options.outDir, auditSourceFolder, ...entry.localPath.split('/')),
          originalFilename: entry.originalFilename,
          url: entry.sourceUrl,
          contentHash: entry.contentHash,
          fileSha1: entry.fileSha1,
          duplicateOf: entry.duplicateOf,
          sizeBytes: entry.sizeBytes,
          etag: entry.etag,
          lastModified: entry.lastModified,
          moodleDate: entry.moodleDate ?? normalizeMoodleDate(entry.lastModified),
          downloadedAt: entry.updatedAt,
        };
      }
    }
    const previousFolders = new Set<string>();
    if (auditSourceFolder !== courseFolder) {
      previousFolders.add(auditSourceFolder);
    }
    for (const entry of Object.values(manifest.entries)) {
      if (entry.courseId !== scan.course.id) continue;
      const topFolder = entry.relativePath.split('/')[0];
      if (topFolder && topFolder !== courseFolder) {
        previousFolders.add(topFolder);
      }
    }
    courseAudits.set(scan.course.id, {
      folder: courseFolder,
      previousFolders,
      prevSig,
      file: {
        version: 1,
        baseUrl: client.baseUrl,
        courseId: scan.course.id,
        courseName: scan.course.fullname,
        courseShortName: scan.course.shortname,
        courseFolder,
        source: scan.source,
        updatedAt: new Date().toISOString(),
        naming,
        linkFormat,
        formatSignature: currentFormatSig,
        counts: { total: 0, downloaded: 0, skipped: 0, failed: 0 },
        items: existingAudit ? { ...existingAudit.items } : {},
      },
    });
    for (const item of scan.items) {
      if (selectedKeySet && !selectedKeySet.has(item.key)) continue;
      workQueue.push({ item, courseFolder });
    }
  }

  const courseReports = scans.map((scan) =>
    buildCourseReport(scan, manifest, {
      naming,
      cleanup,
      linkFormat,
      existingFormatSignature: courseAudits.get(scan.course.id)?.prevSig,
    }),
  );

  // Reserve paths of OTHER courses (and unselected items) in usedPaths, while freeing queued items
  // so renamed/upgraded items can cleanly claim their new canonical filenames without "(2)" collisions.
  const queuedKeys = new Set(workQueue.map((w) => w.item.key));
  for (const entry of Object.values(manifest.entries)) {
    if (!queuedKeys.has(entry.key)) {
      usedPaths.add(entry.relativePath.toLowerCase());
    }
  }

  if (dryRun) {
    options.onProgress?.({
      phase: 'complete',
      completed: workQueue.length,
      total: workQueue.length,
      bytesWritten: 0,
    });
    return {
      dryRun: true,
      outDir: options.outDir,
      courses: courseReports,
      downloaded: 0,
      updated: 0,
      migrated: 0,
      purged: 0,
      deduplicated: 0,
      skippedLarge: 0,
      skipped: 0,
      failed: 0,
      bytesWritten: 0,
      duplicateGroups: [],
      errors: [],
      durationMs: Date.now() - startedAt,
    };
  }

  let completed = 0;
  let downloaded = 0;

  // Least-request Folder Bulk-ZIP: pre-count pending files per mod_folder (when not already covered by a Course Bulk ZIP).
  // Only fetch /mod/folder/download_folder.php?id=<cmid> when >= 2 files in that folder actually need downloading.
  const folderPendingCounts = new Map<string, number>();
  if (options.useCourseZip !== false) {
    for (const { item } of workQueue) {
      if (item.kind !== 'file' || item.moduleType !== 'folder' || !item.moduleId) continue;
      if (courseZips.has(item.courseId)) continue;
      if (!options.force && manifest.entries[item.key]) continue;
      const fKey = `${item.courseId}:${item.moduleId}`;
      folderPendingCounts.set(fKey, (folderPendingCounts.get(fKey) ?? 0) + 1);
    }
  }
  const folderZipPromises = new Map<string, Promise<ParsedMoodleFolderZip | null>>();
  const getFolderZip = (courseId: number, moduleId?: string): Promise<ParsedMoodleFolderZip | null> => {
    if (options.useCourseZip === false || !moduleId || courseZips.has(courseId)) return Promise.resolve(null);
    const fKey = `${courseId}:${moduleId}`;
    if ((folderPendingCounts.get(fKey) ?? 0) < 2) return Promise.resolve(null);
    if (typeof client.downloadFolderZip !== 'function') return Promise.resolve(null);
    let pending = folderZipPromises.get(fKey);
    if (!pending) {
      pending = client
        .downloadFolderZip(moduleId, options.signal)
        .then((buf) => {
          if (!buf) return null;
          const parsed = parseMoodleFolderZip(parseZipBuffer(buf));
          folderZipsUsed += 1;
          return parsed;
        })
        .catch(() => null);
      folderZipPromises.set(fKey, pending);
    }
    return pending;
  };
  let newCount = 0;
  let updatedCount = 0;
  let migrated = 0;
  let skipped = 0;
  let skippedLarge = 0;
  let failed = 0;
  let bytesWritten = 0;
  let consecutiveBlocks = 0;
  let blockAlertIssued = false;
  const errors: SyncSummary['errors'] = [];
  const supersededPaths = new Set<string>();
  const activeCoursePaths = new Map<number, Set<string>>();
  for (const scan of scans) activeCoursePaths.set(scan.course.id, new Set());

  // Track already-downloaded binary files per course by normalized URL so duplicate URLs
  // across sections/summaries can be linked or copied locally with 0 extra HTTP GET requests.
  const knownByUrl = new Map<string, ManifestEntry>();
  for (const entry of Object.values(manifest.entries)) {
    if (!syncedCourseIds.has(entry.courseId) || entry.duplicateOf || !entry.url) continue;
    const norm = normalizeUrlForReuse(entry.url);
    if (norm) {
      const k = `${entry.courseId}|${norm}`;
      if (!knownByUrl.has(k)) knownByUrl.set(k, entry);
    }
  }

  const progressCounts = () => ({
    newCount,
    updatedCount,
    migratedCount: migrated,
    skippedCount: skipped,
    failedCount: failed,
  });

  options.onProgress?.({ phase: 'start', completed: 0, total: workQueue.length, bytesWritten: 0, ...progressCounts() });
  client.logger.info('sync', 'sync.start', {
    outDir: options.outDir,
    courses: scans.length,
    queuedItems: workQueue.length,
    concurrency,
    maxFileSizeMb: options.maxFileSizeMb ?? 0,
    force: Boolean(options.force),
    formatSignature: currentFormatSig,
    formatChangedCourses: courseReports.filter((r) => r.formatChanged).map((r) => r.courseId),
  });

  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < workQueue.length) {
      if (options.signal?.aborted) break;
      const idx = cursor;
      cursor += 1;
      const job = workQueue[idx]!;
      const { item, courseFolder } = job;

      const recordAudit = (entry: CourseAuditEntry) => {
        const holder = courseAudits.get(item.courseId);
        if (holder) {
          holder.file.items[item.key] = {
            ...entry,
            sectionTitle: entry.sectionTitle ?? item.sectionTitle,
            subsectionTitle: entry.subsectionTitle ?? item.subsectionTitle,
            orderIndex: entry.orderIndex ?? item.orderIndex,
            isMetaFile: entry.isMetaFile ?? item.isMetaFile,
          };
        }
      };
      const markActivePath = (relPath: string) => {
        activeCoursePaths.get(item.courseId)?.add(relPath);
      };

      const existing = manifest.entries[item.key];
      const { desiredRel, hasBrokenExtension } = computeDesiredRelativePath(item, courseFolder, existing, naming, cleanup);
      const unchanged =
        !options.force &&
        !hasBrokenExtension &&
        existing &&
        (item.content !== undefined
          ? existing.contentHash === item.contentHash
          : Boolean(existing.savedPath));

      if (unchanged && existing) {
        const resolvedMoodleDate =
          item.moodleDate ?? existing.moodleDate ?? normalizeMoodleDate(existing.lastModified);
        if (resolvedMoodleDate && existing.moodleDate !== resolvedMoodleDate) {
          existing.moodleDate = resolvedMoodleDate;
        }
        // Handle previously deduplicated entries without redundant HTTP requests.
        if (existing.duplicateOf) {
          const canonAbs = toFsPath(options.outDir, existing.duplicateOf, useLongPaths);
          let canonExists = false;
          try {
            await fs.access(canonAbs);
            canonExists = true;
          } catch {
            canonExists = false;
          }
          if (canonExists) {
            if (cleanup.dedupeFiles) {
              skipped += 1;
              completed += 1;
              const prefix = `${courseFolder}/`;
              const localRel = existing.relativePath.startsWith(prefix)
                ? existing.relativePath.slice(prefix.length)
                : existing.relativePath;
              recordAudit({
                key: item.key,
                moduleType: item.moduleType,
                kind: item.kind,
                title: item.title,
                sourceUrl: item.url,
                localPath: localRel,
                originalFilename: existing.originalFilename,
                status: 'skipped',
                sizeBytes: existing.sizeBytes,
                contentHash: existing.contentHash,
                fileSha1: existing.fileSha1,
                duplicateOf: existing.duplicateOf,
                etag: existing.etag,
                lastModified: existing.lastModified,
                moodleDate: resolvedMoodleDate,
                updatedAt: new Date().toISOString(),
              });
              options.onProgress?.({
                phase: 'item-skip',
                completed,
                total: workQueue.length,
                bytesWritten,
                ...progressCounts(),
                item,
                savedPath: existing.duplicateOf,
                skipReason: 'unchanged',
              });
              continue;
            }
            // User turned dedupeFiles OFF: restore the file locally from canonical copy (0 HTTP requests).
            try {
              const targetRel = ensureUniqueRelativePath(desiredRel, usedPaths);
              const targetAbs = toFsPath(options.outDir, targetRel, useLongPaths);
              await fs.mkdir(path.dirname(targetAbs), { recursive: true });
              await fs.copyFile(canonAbs, targetAbs);
              markActivePath(targetRel);
              const { duplicateOf: _cleared, ...restEntry } = existing;
              upsertManifestEntry(manifest, {
                ...restEntry,
                relativePath: targetRel,
                savedPath: path.resolve(options.outDir, ...targetRel.split('/')),
                moodleDate: resolvedMoodleDate,
              });
              const localRel = targetRel.startsWith(`${courseFolder}/`) ? targetRel.slice(courseFolder.length + 1) : targetRel;
              recordAudit({
                key: item.key,
                moduleType: item.moduleType,
                kind: item.kind,
                title: item.title,
                sourceUrl: item.url,
                localPath: localRel,
                originalFilename: existing.originalFilename,
                status: 'skipped',
                sizeBytes: existing.sizeBytes,
                contentHash: existing.contentHash,
                fileSha1: existing.fileSha1,
                etag: existing.etag,
                lastModified: existing.lastModified,
                moodleDate: resolvedMoodleDate,
                updatedAt: new Date().toISOString(),
              });
              client.logger.info('sync', 'item.restored-from-canonical', {
                from: existing.duplicateOf,
                to: targetRel,
              });
              migrated += 1;
              completed += 1;
              options.onProgress?.({
                phase: 'item-migrate',
                completed,
                total: workQueue.length,
                bytesWritten,
                ...progressCounts(),
                item,
                savedPath: targetRel,
                previousPath: existing.duplicateOf,
                changeKind: 'format-upgraded',
              });
              continue;
            } catch {
              // Fall through to normal download if local copy failed.
            }
          }
        }

        const oldAbs = toFsPath(options.outDir, existing.relativePath, useLongPaths);
        let oldExists = false;
        try {
          await fs.access(oldAbs);
          oldExists = true;
        } catch {
          oldExists = false;
        }

        if (oldExists) {
          const targetRel = ensureUniqueRelativePath(desiredRel, usedPaths);
          const samePath = existing.relativePath === targetRel;

          if (samePath) {
            markActivePath(existing.relativePath);
            skipped += 1;
            completed += 1;
            const prefix = `${courseFolder}/`;
            const localRel = existing.relativePath.startsWith(prefix)
              ? existing.relativePath.slice(prefix.length)
              : existing.relativePath;
            recordAudit({
              key: item.key,
              moduleType: item.moduleType,
              kind: item.kind,
              title: item.title,
              sourceUrl: item.url,
              localPath: localRel,
              originalFilename: existing.originalFilename,
              status: 'skipped',
              sizeBytes: existing.sizeBytes,
              contentHash: existing.contentHash,
              fileSha1: existing.fileSha1,
              etag: existing.etag,
              lastModified: existing.lastModified,
              moodleDate: resolvedMoodleDate,
              updatedAt: new Date().toISOString(),
            });
            options.onProgress?.({
              phase: 'item-skip',
              completed,
              total: workQueue.length,
              bytesWritten,
              ...progressCounts(),
              item,
              savedPath: existing.savedPath,
              skipReason: 'unchanged',
            });
            continue;
          }

          // Format/naming changed: upgrade the existing file by renaming it locally (0 HTTP requests, 0 duplicates).
          try {
            const newAbs = toFsPath(options.outDir, targetRel, useLongPaths);
            await moveFileSafe(oldAbs, newAbs);
            markActivePath(targetRel);
            const newSavedPath = path.resolve(options.outDir, ...targetRel.split('/'));
            upsertManifestEntry(manifest, {
              ...existing,
              relativePath: targetRel,
              savedPath: newSavedPath,
              moodleDate: resolvedMoodleDate,
            });
            const localRel = targetRel.startsWith(`${courseFolder}/`) ? targetRel.slice(courseFolder.length + 1) : targetRel;
            recordAudit({
              key: item.key,
              moduleType: item.moduleType,
              kind: item.kind,
              title: item.title,
              sourceUrl: item.url,
              localPath: localRel,
              originalFilename: existing.originalFilename,
              status: 'skipped',
              sizeBytes: existing.sizeBytes,
              contentHash: existing.contentHash,
              fileSha1: existing.fileSha1,
              etag: existing.etag,
              lastModified: existing.lastModified,
              moodleDate: resolvedMoodleDate,
              updatedAt: new Date().toISOString(),
            });
            client.logger.info('sync', 'item.format-upgraded', {
              kind: item.kind,
              moduleType: item.moduleType,
              mode: 'renamed',
              from: existing.relativePath,
              to: targetRel,
            });
            migrated += 1;
            completed += 1;
            options.onProgress?.({
              phase: 'item-migrate',
              completed,
              total: workQueue.length,
              bytesWritten,
              ...progressCounts(),
              item,
              savedPath: targetRel,
              previousPath: existing.relativePath,
              changeKind: 'format-upgraded',
            });
            continue;
          } catch (moveErr) {
            client.logger.warn('sync', 'item.migrate-failed', {
              from: existing.relativePath,
              to: targetRel,
              ...describeError(moveErr),
            });
            // Fall through to re-write/re-download cleanly.
          }
        }
      }

      options.onProgress?.({
        phase: 'item-start',
        completed,
        total: workQueue.length,
        bytesWritten,
        ...progressCounts(),
        item,
      });

      try {
        if (item.content !== undefined) {
          const relPath = ensureUniqueRelativePath(desiredRel, usedPaths);
          const absPath = toFsPath(options.outDir, relPath, useLongPaths);
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          const buffer = Buffer.from(item.content, 'utf8');
          await fs.writeFile(absPath, buffer);
          markActivePath(relPath);
          const formatUpgraded = Boolean(existing && existing.relativePath !== relPath);
          if (formatUpgraded) {
            supersededPaths.add(existing!.relativePath);
          }
          const changeKind: 'new' | 'updated' | 'format-upgraded' = formatUpgraded
            ? 'format-upgraded'
            : existing
              ? 'updated'
              : 'new';
          client.logger.info(
            'sync',
            changeKind === 'format-upgraded' ? 'item.format-upgraded' : changeKind === 'updated' ? 'item.updated' : 'item.saved',
            {
              kind: item.kind,
              moduleType: item.moduleType,
              title: item.title,
              from: formatUpgraded ? existing!.relativePath : undefined,
              to: relPath,
              bytes: buffer.byteLength,
            },
          );

          const inlineMoodleDate = item.moodleDate ?? existing?.moodleDate;
          upsertManifestEntry(manifest, {
            key: item.key,
            courseId: item.courseId,
            relativePath: relPath,
            savedPath: path.resolve(options.outDir, ...relPath.split('/')),
            url: item.url,
            contentHash: item.contentHash,
            sizeBytes: buffer.byteLength,
            moodleDate: inlineMoodleDate,
            downloadedAt: new Date().toISOString(),
          });
          const localRel = relPath.startsWith(`${courseFolder}/`) ? relPath.slice(courseFolder.length + 1) : relPath;
          recordAudit({
            key: item.key,
            moduleType: item.moduleType,
            kind: item.kind,
            title: item.title,
            sourceUrl: item.url,
            localPath: localRel,
            status: 'downloaded',
            sizeBytes: buffer.byteLength,
            contentHash: item.contentHash,
            moodleDate: inlineMoodleDate,
            updatedAt: new Date().toISOString(),
          });
          downloaded += 1;
          if (changeKind === 'updated') updatedCount += 1;
          else if (changeKind === 'new') newCount += 1;
          bytesWritten += buffer.byteLength;
          completed += 1;
          options.onProgress?.({
            phase: 'item-done',
            completed,
            total: workQueue.length,
            bytesWritten,
            ...progressCounts(),
            item,
            savedPath: relPath,
            previousPath: formatUpgraded ? existing!.relativePath : undefined,
            changeKind,
          });
          continue;
        }

        if (!item.url) {
          throw new Error('Item has neither inline content nor a download URL.');
        }

        // Request optimization: if another item in the same course already downloaded the exact same
        // normalized URL onto disk, reuse or link it locally with 0 extra HTTP GET requests.
        const normUrl = normalizeUrlForReuse(item.url);
        const urlDonor = normUrl && !options.force ? knownByUrl.get(`${item.courseId}|${normUrl}`) : undefined;
        if (urlDonor && urlDonor.key !== item.key) {
          const donorAbs = toFsPath(options.outDir, urlDonor.relativePath, useLongPaths);
          const donorExists = await fs.access(donorAbs).then(() => true).catch(() => false);
          if (donorExists) {
            const donorExt = path.posix.extname(urlDonor.relativePath);
            const donorMoodleDate =
              item.moodleDate ?? urlDonor.moodleDate ?? normalizeMoodleDate(urlDonor.lastModified);
            const donorSha1 = urlDonor.fileSha1 ?? (await sha1File(donorAbs).catch(() => undefined));
            if (donorSha1 && !urlDonor.fileSha1) urlDonor.fileSha1 = donorSha1;

            if (cleanup.dedupeFiles && item.kind === 'file' && !isCodeOrDataExtension(donorExt)) {
              const targetRel = ensureUniqueRelativePath(desiredRel, usedPaths);
              const localRel = targetRel.startsWith(`${courseFolder}/`) ? targetRel.slice(courseFolder.length + 1) : targetRel;
              upsertManifestEntry(manifest, {
                key: item.key,
                courseId: item.courseId,
                relativePath: targetRel,
                savedPath: path.resolve(options.outDir, ...targetRel.split('/')),
                originalFilename: urlDonor.originalFilename,
                url: item.url,
                fileSha1: donorSha1,
                duplicateOf: urlDonor.relativePath,
                sizeBytes: urlDonor.sizeBytes,
                etag: urlDonor.etag,
                lastModified: urlDonor.lastModified,
                moodleDate: donorMoodleDate,
                downloadedAt: new Date().toISOString(),
              });
              recordAudit({
                key: item.key,
                moduleType: item.moduleType,
                kind: item.kind,
                title: item.title,
                sourceUrl: item.url,
                localPath: localRel,
                originalFilename: urlDonor.originalFilename,
                status: 'skipped',
                sizeBytes: urlDonor.sizeBytes,
                fileSha1: donorSha1,
                duplicateOf: urlDonor.relativePath,
                etag: urlDonor.etag,
                lastModified: urlDonor.lastModified,
                moodleDate: donorMoodleDate,
                updatedAt: new Date().toISOString(),
              });
              client.logger.info('sync', 'item.reused-same-url-deduped', {
                title: item.title,
                canonical: urlDonor.relativePath,
              });
              skipped += 1;
              completed += 1;
              options.onProgress?.({
                phase: 'item-skip',
                completed,
                total: workQueue.length,
                bytesWritten,
                ...progressCounts(),
                item,
                savedPath: urlDonor.relativePath,
                skipReason: 'unchanged',
              });
              continue;
            }

            // Copy locally from the donor file (0 HTTP requests).
            const relPath = ensureUniqueRelativePath(desiredRel, usedPaths);
            const absPath = toFsPath(options.outDir, relPath, useLongPaths);
            await fs.mkdir(path.dirname(absPath), { recursive: true });
            await fs.copyFile(donorAbs, absPath);
            markActivePath(relPath);
            if (existing && existing.relativePath !== relPath) {
              supersededPaths.add(existing.relativePath);
            }
            const localRel = relPath.startsWith(`${courseFolder}/`) ? relPath.slice(courseFolder.length + 1) : relPath;
            upsertManifestEntry(manifest, {
              key: item.key,
              courseId: item.courseId,
              relativePath: relPath,
              savedPath: path.resolve(options.outDir, ...relPath.split('/')),
              originalFilename: urlDonor.originalFilename,
              url: item.url,
              fileSha1: donorSha1,
              sizeBytes: urlDonor.sizeBytes,
              etag: urlDonor.etag,
              lastModified: urlDonor.lastModified,
              moodleDate: donorMoodleDate,
              downloadedAt: new Date().toISOString(),
            });
            recordAudit({
              key: item.key,
              moduleType: item.moduleType,
              kind: item.kind,
              title: item.title,
              sourceUrl: item.url,
              localPath: localRel,
              originalFilename: urlDonor.originalFilename,
              status: 'downloaded',
              sizeBytes: urlDonor.sizeBytes,
              fileSha1: donorSha1,
              etag: urlDonor.etag,
              lastModified: urlDonor.lastModified,
              moodleDate: donorMoodleDate,
              updatedAt: new Date().toISOString(),
            });
            client.logger.info('sync', 'item.reused-same-url-local', {
              title: item.title,
              from: urlDonor.relativePath,
              to: relPath,
            });
            downloaded += 1;
            newCount += 1;
            bytesWritten += urlDonor.sizeBytes;
            completed += 1;
            options.onProgress?.({
              phase: 'item-done',
              completed,
              total: workQueue.length,
              bytesWritten,
              ...progressCounts(),
              item,
              savedPath: relPath,
              changeKind: 'new',
            });
            continue;
          }
        }

        // Hybrid bulk-ZIP optimization (least-request path):
        //  1. Course Bulk ZIP (1 request/course) if available, OR
        //  2. Folder Bulk ZIP (1 request/folder via download_folder.php) when >= 2 files in a mod_folder need downloading.
        let zipMatch = findFileInMoodleZip(
          courseZips.get(item.courseId),
          item.moduleId,
          [path.posix.basename(item.relativePath), item.title],
          {
            sourceUrl: item.url,
            moduleTitle: item.moduleFolder || item.title,
            moduleType: item.moduleType,
          },
        );
        if (!zipMatch && item.moduleType === 'folder' && item.moduleId) {
          const folderZip = await getFolderZip(item.courseId, item.moduleId);
          zipMatch = findFileInFolderZip(folderZip ?? undefined, [
            path.posix.basename(item.relativePath),
            item.title,
          ]);
        }
        if (zipMatch) {
          const zipBytes = zipMatch.readBuffer();
          if (maxFileSizeBytes > 0 && zipBytes.byteLength > maxFileSizeBytes) {
            skippedLarge += 1;
            skipped += 1;
            completed += 1;
            options.onProgress?.({
              phase: 'item-skip',
              completed,
              total: workQueue.length,
              bytesWritten,
              ...progressCounts(),
              item,
              skipReason: 'exceeds-size-limit',
            });
            continue;
          }
          const zipExt = path.posix.extname(zipMatch.filename);
          const curExt = path.posix.extname(desiredRel);
          const withExtRel = !curExt && zipExt ? `${desiredRel}${zipExt}` : desiredRel;
          const relPath = ensureUniqueRelativePath(withExtRel, usedPaths);
          const absPath = toFsPath(options.outDir, relPath, useLongPaths);
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          await fs.writeFile(absPath, zipBytes);
          markActivePath(relPath);
          const formatUpgraded = Boolean(existing && existing.relativePath !== relPath);
          if (formatUpgraded) supersededPaths.add(existing!.relativePath);
          const fileSha1 = crypto.createHash('sha1').update(zipBytes).digest('hex');
          const resolvedDate = item.moodleDate ?? existing?.moodleDate;
          upsertManifestEntry(manifest, {
            key: item.key,
            courseId: item.courseId,
            relativePath: relPath,
            savedPath: path.resolve(options.outDir, ...relPath.split('/')),
            originalFilename: zipMatch.filename,
            url: item.url,
            fileSha1,
            sizeBytes: zipBytes.byteLength,
            moodleDate: resolvedDate,
            downloadedAt: new Date().toISOString(),
          });
          const localRel = relPath.startsWith(`${courseFolder}/`) ? relPath.slice(courseFolder.length + 1) : relPath;
          recordAudit({
            key: item.key,
            moduleType: item.moduleType,
            kind: item.kind,
            title: item.title,
            sourceUrl: item.url,
            localPath: localRel,
            originalFilename: zipMatch.filename,
            status: 'downloaded',
            sizeBytes: zipBytes.byteLength,
            fileSha1,
            moodleDate: resolvedDate,
            updatedAt: new Date().toISOString(),
          });
          client.logger.info('sync', 'item.extracted-from-course-zip', {
            title: item.title,
            to: relPath,
            bytes: zipBytes.byteLength,
          });
          zipExtracted += 1;
          downloaded += 1;
          if (formatUpgraded) migrated += 1;
          else if (existing) updatedCount += 1;
          else newCount += 1;
          bytesWritten += zipBytes.byteLength;
          completed += 1;
          options.onProgress?.({
            phase: 'item-done',
            completed,
            total: workQueue.length,
            bytesWritten,
            ...progressCounts(),
            item,
            savedPath: relPath,
            changeKind: formatUpgraded ? 'format-upgraded' : existing ? 'updated' : 'new',
          });
          continue;
        }

        if (courseZips.has(item.courseId)) {
          zipMissed += 1;
          if (zipMissed <= 10) {
            client.logger.info('sync', 'item.course-zip-miss', {
              courseId: item.courseId,
              moduleId: item.moduleId,
              moduleType: item.moduleType,
              title: item.title,
            });
          }
        }

        const streamed = await streamDownloadWithRetry(
          client,
          item,
          courseFolder,
          undefined,
          options.outDir,
          useLongPaths,
          naming,
          cleanup,
          usedPaths,
          3,
          maxFileSizeBytes,
          options.signal,
        );
        const relPath = streamed.relPath;
        markActivePath(relPath);
        const formatUpgraded = Boolean(existing && existing.relativePath !== relPath);
        if (formatUpgraded) {
          supersededPaths.add(existing!.relativePath);
        }
        const changeKind: 'new' | 'updated' | 'format-upgraded' = formatUpgraded
          ? 'format-upgraded'
          : existing
            ? 'updated'
            : 'new';
        client.logger.info(
          'sync',
          changeKind === 'format-upgraded' ? 'item.format-upgraded' : changeKind === 'updated' ? 'item.updated' : 'item.saved',
          {
            kind: item.kind,
            moduleType: item.moduleType,
            title: item.title,
            from: formatUpgraded ? existing!.relativePath : undefined,
            to: relPath,
            bytes: streamed.sizeBytes,
          },
        );
        const localRel = relPath.startsWith(`${courseFolder}/`) ? relPath.slice(courseFolder.length + 1) : relPath;
        const resolvedMoodleDate =
          item.moodleDate ?? normalizeMoodleDate(streamed.lastModified) ?? existing?.moodleDate;

        const savedManifestEntry: ManifestEntry = {
          key: item.key,
          courseId: item.courseId,
          relativePath: relPath,
          savedPath: path.resolve(options.outDir, ...relPath.split('/')),
          originalFilename: streamed.originalFilename ?? existing?.originalFilename,
          url: item.url,
          fileSha1: streamed.fileSha1,
          sizeBytes: streamed.sizeBytes,
          etag: streamed.etag ?? undefined,
          lastModified: streamed.lastModified ?? undefined,
          moodleDate: resolvedMoodleDate,
          downloadedAt: new Date().toISOString(),
        };
        upsertManifestEntry(manifest, savedManifestEntry);
        if (normUrl) {
          const urlKey = `${item.courseId}|${normUrl}`;
          if (!knownByUrl.has(urlKey)) knownByUrl.set(urlKey, savedManifestEntry);
        }
        recordAudit({
          key: item.key,
          moduleType: item.moduleType,
          kind: item.kind,
          title: item.title,
          sourceUrl: item.url,
          localPath: localRel,
          originalFilename: streamed.originalFilename ?? existing?.originalFilename,
          status: 'downloaded',
          sizeBytes: streamed.sizeBytes,
          fileSha1: streamed.fileSha1,
          etag: streamed.etag ?? undefined,
          lastModified: streamed.lastModified ?? undefined,
          moodleDate: resolvedMoodleDate,
          updatedAt: new Date().toISOString(),
        });

        downloaded += 1;
        if (changeKind === 'updated') updatedCount += 1;
        else if (changeKind === 'new') newCount += 1;
        bytesWritten += streamed.sizeBytes;
        completed += 1;
        options.onProgress?.({
          phase: 'item-done',
          completed,
          total: workQueue.length,
          bytesWritten,
          ...progressCounts(),
          item,
          savedPath: relPath,
          previousPath: formatUpgraded ? existing!.relativePath : undefined,
          changeKind,
        });
      } catch (err) {
        if (err instanceof FileSizeLimitError) {
          skipped += 1;
          skippedLarge += 1;
          completed += 1;
          client.logger.info('sync', 'item.skipped-size-limit', {
            courseId: item.courseId,
            title: item.title,
            actualBytes: err.actualBytes,
            limitBytes: err.limitBytes,
            reason: err.message,
          });
          options.onProgress?.({
            phase: 'item-skip',
            completed,
            total: workQueue.length,
            bytesWritten,
            ...progressCounts(),
            item,
            skipReason: 'exceeds-size-limit',
            error: err.message,
          });
          continue;
        }
        failed += 1;
        completed += 1;
        const message = (err as Error).message;
        const isBlockError = /Rate-limited|Access blocked|Unauthorized|maintenance|Session expired mid-sync/i.test(message);
        if (isBlockError) {
          consecutiveBlocks += 1;
          if (consecutiveBlocks >= 3 && !blockAlertIssued) {
            blockAlertIssued = true;
            client.logger.error('sync', 'sync.block-alert', { consecutiveBlocks, lastItem: item.title, error: message });
            options.onProgress?.({
              phase: 'item-error',
              completed,
              total: workQueue.length,
              bytesWritten,
              ...progressCounts(),
              item,
              error: 'WARNING: Repeated access blocks/rate-limiting detected — lower concurrency or wait before retrying.',
            });
          }
        } else {
          consecutiveBlocks = 0;
        }
        client.logger.error('sync', 'item.failed', {
          courseId: item.courseId,
          moduleType: item.moduleType,
          title: item.title,
          url: item.url ? redactUrl(item.url) : undefined,
          relativePath: item.relativePath,
          ...describeError(err),
        });
        recordAudit({
          key: item.key,
          moduleType: item.moduleType,
          kind: item.kind,
          title: item.title,
          sourceUrl: item.url,
          localPath: item.relativePath,
          status: 'failed',
          sizeBytes: 0,
          error: message,
          updatedAt: new Date().toISOString(),
        });
        errors.push({ key: item.key, title: item.title, url: item.url, error: message });
        options.onProgress?.({
          phase: 'item-error',
          completed,
          total: workQueue.length,
          bytesWritten,
          ...progressCounts(),
          item,
          error: message,
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, workQueue.length)) }, runWorker));

  // Prune dead legacy summary entries, emptied forum-intro entries, and suppressed duplicate labels
  // from manifest & course audits (only when full course was synced, i.e., not a subset via selectedKeys).
  const emittedKeysByCourse = new Map<number, Set<string>>();
  for (const scan of scans) {
    emittedKeysByCourse.set(scan.course.id, new Set(scan.items.map((it) => it.key)));
  }
  for (const [key, entry] of Object.entries(manifest.entries)) {
    if (!syncedCourseIds.has(entry.courseId)) continue;
    const isDeadSummary = key.includes(':section-summary:') || key.endsWith(':course-summary');
    const isDeadEmptyForum = !selectedKeySet && key.includes(':forum-intro:') && !emittedKeysByCourse.get(entry.courseId)?.has(key);
    const isDeadSuppressedLabel =
      !selectedKeySet && cleanup.dedupeSectionLabels && key.includes(':label:') && !emittedKeysByCourse.get(entry.courseId)?.has(key);
    if (isDeadSummary || isDeadEmptyForum || isDeadSuppressedLabel) {
      supersededPaths.add(entry.relativePath);
      delete manifest.entries[key];
    }
  }
  for (const [courseId, { folder, file }] of courseAudits.entries()) {
    for (const [key, entry] of Object.entries(file.items)) {
      const isDeadSummary = entry.moduleType === 'section_summary' || entry.moduleType === 'course_summary';
      const isDeadEmptyForum = !selectedKeySet && key.includes(':forum-intro:') && !emittedKeysByCourse.get(courseId)?.has(key);
      const isDeadSuppressedLabel =
        !selectedKeySet && cleanup.dedupeSectionLabels && entry.moduleType === 'label' && !emittedKeysByCourse.get(courseId)?.has(key);
      if (isDeadSummary || isDeadEmptyForum || isDeadSuppressedLabel) {
        supersededPaths.add(joinRelativePath([folder, entry.localPath]));
        delete file.items[key];
      }
    }
  }

  // Per-course duplicate analysis:
  //  - markDuplicates (default ON): adds read-only "same file as <Section>" badges in indexes (0 deletions).
  //  - dedupeFiles (opt-in OFF): collapses byte-identical non-code files within each course onto the canonical
  //    copy (earliest Moodle section -> shallower folder -> earlier display order) and links later indexes to it.
  const actualPaths = new Map<string, string>();
  for (const entry of Object.values(manifest.entries)) {
    actualPaths.set(entry.key, cleanup.dedupeFiles && entry.duplicateOf ? entry.duplicateOf : entry.relativePath);
  }
  const duplicateNotes = new Map<string, string>();
  const duplicateGroups: DuplicateGroupReport[] = [];
  let deduplicated = 0;

  if (cleanup.markDuplicates || cleanup.dedupeFiles) {
    for (const scan of scans) {
      const courseFolder = resolveCourseFolderName(
        scan.course.fullname,
        scan.course.shortname,
        naming,
        cleanup,
        `course-${scan.course.id}`,
        scan.course.id,
      );
      const activeSet = activeCoursePaths.get(scan.course.id);
      const auditHolder = courseAudits.get(scan.course.id);
      const courseAuditDuplicates: CourseAuditDuplicateGroup[] = [];

      // Rank sections deterministically: earliest top-level section number first, then appearance order.
      const sectionRank = new Map<string, number>();
      const topNumberById = new Map<string, number>();
      for (const sec of scan.sections) {
        if (!sec.isSubsection) topNumberById.set(sec.id, sec.number);
      }
      const orderedSections = [...scan.sections].sort((a, b) => {
        const aTop = a.isSubsection && a.parentId ? (topNumberById.get(a.parentId) ?? a.number) : a.number;
        const bTop = b.isSubsection && b.parentId ? (topNumberById.get(b.parentId) ?? b.number) : b.number;
        if (aTop !== bTop) return aTop - bTop;
        if (a.isSubsection !== b.isSubsection) return a.isSubsection ? 1 : -1;
        return a.number - b.number;
      });
      orderedSections.forEach((sec, i) => sectionRank.set(sec.pathParts.join('/'), i));

      // Group physically present non-empty files in this course by byte size first.
      interface FileCand {
        item: ArchiveItem;
        entry: ManifestEntry;
        relPath: string;
        absPath: string;
        size: number;
        rank: number;
        depth: number;
      }
      const bySize = new Map<number, FileCand[]>();
      const alreadyDeduped: Array<{ item: ArchiveItem; entry: ManifestEntry }> = [];

      for (const item of scan.items) {
        const entry = manifest.entries[item.key];
        if (!entry) continue;
        if (cleanup.dedupeFiles && entry.duplicateOf) {
          alreadyDeduped.push({ item, entry });
          continue;
        }
        const absPath = toFsPath(options.outDir, entry.relativePath, useLongPaths);
        let statSize = 0;
        try {
          const st = await fs.stat(absPath);
          if (!st.isFile() || st.size <= 0) continue;
          statSize = st.size;
        } catch {
          continue;
        }
        const cand: FileCand = {
          item,
          entry,
          relPath: entry.relativePath,
          absPath,
          size: statSize,
          rank: sectionRank.get(item.sectionPath.join('/')) ?? Number.MAX_SAFE_INTEGER,
          depth: entry.relativePath.split('/').length,
        };
        const bucket = bySize.get(statSize) ?? [];
        bucket.push(cand);
        bySize.set(statSize, bucket);
      }

      const labelForCanonical = (canonRel: string, dupSectionPath: string[]): string => {
        const withoutCourse = canonRel.startsWith(`${courseFolder}/`) ? canonRel.slice(courseFolder.length + 1) : canonRel;
        const canonSection = withoutCourse.includes('/') ? withoutCourse.slice(0, withoutCourse.indexOf('/')) : '';
        const dupTop = dupSectionPath[0] ?? '';
        if (canonSection && canonSection !== dupTop) return canonSection;
        return path.posix.basename(canonRel);
      };

      // Hash only size-matching candidates (fast, 100% local; reuses cached fileSha1 when size matches).
      for (const bucket of bySize.values()) {
        if (bucket.length < 2) continue;
        const byHash = new Map<string, FileCand[]>();
        for (const cand of bucket) {
          try {
            const hash =
              cand.entry.fileSha1 && cand.entry.sizeBytes === cand.size
                ? cand.entry.fileSha1
                : await sha1File(cand.absPath);
            cand.entry.fileSha1 = hash;
            const auditItem = auditHolder?.file.items[cand.item.key];
            if (auditItem) auditItem.fileSha1 = hash;
            const grp = byHash.get(hash) ?? [];
            grp.push(cand);
            byHash.set(hash, grp);
          } catch {
            // Skip unreadable file.
          }
        }

        for (const [hash, group] of byHash.entries()) {
          if (group.length < 2) continue;
          // Deterministic canonical pick: earliest section -> shallower folder -> earlier display order -> path.
          group.sort((a, b) => {
            if (a.rank !== b.rank) return a.rank - b.rank;
            if (a.depth !== b.depth) return a.depth - b.depth;
            const ao = a.item.orderIndex ?? Number.MAX_SAFE_INTEGER;
            const bo = b.item.orderIndex ?? Number.MAX_SAFE_INTEGER;
            if (ao !== bo) return ao - bo;
            return a.relPath.localeCompare(b.relPath);
          });

          const canonical = group[0]!;
          const dupRelPaths: string[] = [];
          let dedupedAny = false;
          for (const dup of group.slice(1)) {
            dupRelPaths.push(dup.relPath);
            const ext = path.posix.extname(dup.relPath);
            const canDedupeFile =
              cleanup.dedupeFiles && dup.item.kind === 'file' && !isCodeOrDataExtension(ext);
            const locLabel = labelForCanonical(canonical.relPath, dup.item.sectionPath);

            if (canDedupeFile) {
              dedupedAny = true;
              await fs.rm(dup.absPath, { force: true }).catch(() => undefined);
              activeSet?.delete(dup.relPath);
              dup.entry.duplicateOf = canonical.relPath;
              dup.entry.fileSha1 = hash;
              const auditItem = auditHolder?.file.items[dup.item.key];
              if (auditItem) {
                auditItem.duplicateOf = canonical.relPath;
                auditItem.fileSha1 = hash;
              }
              actualPaths.set(dup.item.key, canonical.relPath);
              duplicateNotes.set(dup.item.key, `linked to ${locLabel}`);
              deduplicated += 1;
              client.logger.info('sync', 'item.deduplicated', {
                duplicate: dup.relPath,
                canonical: canonical.relPath,
                sha1: hash.slice(0, 12),
                sizeBytes: dup.size,
              });
            } else if (cleanup.markDuplicates) {
              duplicateNotes.set(dup.item.key, `same file as ${locLabel}`);
            }
          }
          duplicateGroups.push({
            courseName: scan.course.fullname,
            kept: canonical.relPath,
            duplicates: dupRelPaths,
            action: dedupedAny ? 'deduplicated' : 'marked',
          });
          courseAuditDuplicates.push({
            kept: canonical.relPath,
            duplicates: dupRelPaths,
            sha1: hash,
            action: dedupedAny ? 'deduplicated' : 'marked',
          });
          client.logger.info('sync', 'sync.duplicate-kept', {
            course: scan.course.fullname,
            kept: canonical.relPath,
            duplicates: dupRelPaths,
            action: dedupedAny ? 'deduplicated' : 'marked',
          });
        }
      }

      // Preserve index link, badge, and kept-file summary for items already deduplicated on a previous sync.
      const prevGroupsByCanon = new Map<string, { dups: string[]; sha1?: string }>();
      for (const { item, entry } of alreadyDeduped) {
        if (!entry.duplicateOf) continue;
        actualPaths.set(item.key, entry.duplicateOf);
        duplicateNotes.set(item.key, `linked to ${labelForCanonical(entry.duplicateOf, item.sectionPath)}`);
        const rec = prevGroupsByCanon.get(entry.duplicateOf) ?? { dups: [], sha1: entry.fileSha1 };
        rec.dups.push(entry.relativePath);
        if (!rec.sha1 && entry.fileSha1) rec.sha1 = entry.fileSha1;
        prevGroupsByCanon.set(entry.duplicateOf, rec);
      }
      for (const [canon, rec] of prevGroupsByCanon.entries()) {
        const existingGrp = duplicateGroups.find((g) => g.kept === canon);
        if (existingGrp) {
          for (const d of rec.dups) if (!existingGrp.duplicates.includes(d)) existingGrp.duplicates.push(d);
        } else {
          duplicateGroups.push({
            courseName: scan.course.fullname,
            kept: canon,
            duplicates: rec.dups,
            action: 'deduplicated',
          });
          client.logger.info('sync', 'sync.duplicate-kept', {
            course: scan.course.fullname,
            kept: canon,
            duplicates: rec.dups,
            action: 'deduplicated',
          });
        }
        const existingAuditGrp = courseAuditDuplicates.find((g) => g.kept === canon);
        if (existingAuditGrp) {
          for (const d of rec.dups) if (!existingAuditGrp.duplicates.includes(d)) existingAuditGrp.duplicates.push(d);
          if (!existingAuditGrp.sha1 && rec.sha1) existingAuditGrp.sha1 = rec.sha1;
        } else {
          courseAuditDuplicates.push({
            kept: canon,
            duplicates: rec.dups,
            sha1: rec.sha1,
            action: 'deduplicated',
          });
        }
      }
      if (auditHolder) {
        auditHolder.file.duplicates = courseAuditDuplicates.length > 0 ? courseAuditDuplicates : undefined;
      }
    }
  }

  // Record same-section suppressed duplicate Labels in per-course _audit.json metadata.
  for (const scan of scans) {
    const auditHolder = courseAudits.get(scan.course.id);
    if (!auditHolder) continue;
    const suppressedLabels: CourseAuditSuppressedLabel[] = [];
    for (const form of scan.notedForms ?? []) {
      if (form.moduleType !== 'label' || !form.note) continue;
      const m = form.note.match(/^duplicate of forum post "(.+)"$/);
      if (m?.[1]) {
        suppressedLabels.push({
          title: form.title,
          sectionPath: form.sectionPath,
          duplicateOfForum: m[1],
        });
      }
    }
    auditHolder.file.suppressedLabels = suppressedLabels.length > 0 ? suppressedLabels : undefined;
  }

  // Collect per-item Moodle creation/upload/modified dates from scans + manifest (0 extra HTTP requests).
  const itemDates = new Map<string, string>();
  for (const scan of scans) {
    for (const item of scan.items) {
      const entry = manifest.entries[item.key];
      const dt = item.moodleDate ?? entry?.moodleDate ?? normalizeMoodleDate(entry?.lastModified);
      if (dt) itemDates.set(item.key, dt);
    }
  }

  // Generate Obsidian-ready standard GFM <Folder> Index.md files at root, course, section & subsection levels.
  const indexes = buildObsidianIndexes(scans, client.baseUrl, actualPaths, { naming, cleanup, duplicateNotes, itemDates });
  await writeObsidianIndexes(options.outDir, indexes, useLongPaths);

  // Add newly written index paths + untouched manifest paths for each synced course to activeCoursePaths before purging.
  for (const idx of indexes) {
    for (const [courseId, holder] of courseAudits.entries()) {
      if (idx.relPath.startsWith(`${holder.folder}/`)) {
        activeCoursePaths.get(courseId)?.add(idx.relPath);
      }
    }
  }
  for (const entry of Object.values(manifest.entries)) {
    if (syncedCourseIds.has(entry.courseId) && !(cleanup.dedupeFiles && entry.duplicateOf)) {
      activeCoursePaths.get(entry.courseId)?.add(entry.relativePath);
    }
  }

  // Purge superseded old paths, legacy generated files, verified byte-identical duplicates, and empty folders
  // (including previous course folder names when a course was renamed or given a short alias).
  let purged = 0;
  for (const [courseId, holder] of courseAudits.entries()) {
    const activeSet = activeCoursePaths.get(courseId) ?? new Set();
    purged += await purgeCourseStaleAndDuplicates(
      options.outDir,
      holder.folder,
      activeSet,
      supersededPaths,
      useLongPaths,
      client.logger,
      false,
    );
    for (const prevFolder of holder.previousFolders) {
      if (prevFolder === holder.folder) continue;
      purged += await purgeCourseStaleAndDuplicates(
        options.outDir,
        prevFolder,
        activeSet,
        supersededPaths,
        useLongPaths,
        client.logger,
        true,
      );
      await fs.rm(getCourseAuditPath(options.outDir, prevFolder), { force: true }).catch(() => undefined);
    }
  }

  manifest.formatSignature = currentFormatSig;
  await saveManifest(options.outDir, manifest);
  for (const { folder, file } of courseAudits.values()) {
    const entries = Object.values(file.items);
    file.counts = {
      total: entries.length,
      downloaded: entries.filter((e) => e.status === 'downloaded').length,
      skipped: entries.filter((e) => e.status === 'skipped').length,
      failed: entries.filter((e) => e.status === 'failed').length,
    };
    await saveCourseAudit(options.outDir, folder, file);
  }

  const reqEnd = client.stats ? { ...client.stats } : reqStart;
  const requestsUsed = {
    get: Math.max(0, reqEnd.get - reqStart.get),
    post: Math.max(0, reqEnd.post - reqStart.post),
    total: Math.max(0, reqEnd.total - reqStart.total),
  };

  client.logger.info('sync', 'sync.complete', {
    durationMs: Date.now() - startedAt,
    downloaded,
    newCount,
    updated: updatedCount,
    migrated,
    purged,
    deduplicated,
    skippedLarge,
    skipped,
    failed,
    bytesWritten,
    courseZipsUsed,
    folderZipsUsed,
    zipExtracted,
    zipMissed,
    requestsUsed,
    duplicateGroups: duplicateGroups.length,
    indexesWritten: indexes.length,
    aborted: Boolean(options.signal?.aborted),
  });

  options.onProgress?.({
    phase: 'complete',
    completed,
    total: workQueue.length,
    bytesWritten,
    ...progressCounts(),
  });

  return {
    dryRun: false,
    outDir: options.outDir,
    courses: courseReports,
    downloaded,
    updated: updatedCount,
    migrated,
    purged,
    deduplicated,
    skippedLarge,
    skipped,
    failed,
    bytesWritten,
    duplicateGroups,
    courseZipsUsed,
    folderZipsUsed,
    zipExtracted,
    zipMissed,
    requestsUsed,
    errors,
    durationMs: Date.now() - startedAt,
  };
}

async function streamDownloadWithRetry(
  client: MoodleClient,
  item: ArchiveItem,
  courseFolder: string,
  existingRelPath: string | undefined,
  outDir: string,
  useLongPaths: boolean,
  naming: ReturnType<typeof resolveNamingSettings>,
  cleanup: CleanupSettings,
  usedPaths: Set<string>,
  maxAttempts: number,
  maxFileSizeBytes: number,
  signal?: AbortSignal,
): Promise<{
  relPath: string;
  originalFilename?: string;
  sizeBytes: number;
  fileSha1: string;
  etag: string | null;
  lastModified: string | null;
}> {
  let lastError: unknown;
  let activeUrl = item.url!;
  let unwrapped = false;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let partPath: string | null = null;
    try {
      let { response, finalUrl } = await client.request(
        activeUrl,
        { method: 'GET' },
        { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS },
      );
      if (!response.ok) {
        const warning = detectAccessWarning(response.status, response.headers, '', finalUrl);
        client.logger.warn('download', 'download.http-error', {
          title: item.title,
          url: redactUrl(finalUrl),
          status: response.status,
          attempt,
          maxAttempts,
          warningKind: warning?.kind,
          retryAfterMs: warning?.retryAfterMs,
        });
        if (warning) {
          if (warning.kind === 'rate-limit' && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, warning.retryAfterMs ?? 2000 * attempt));
            lastError = new Error(warning.message);
            continue;
          }
          throw new Error(warning.message);
        }
        throw new Error(`HTTP ${response.status} from ${finalUrl}`);
      }

      let contentType = response.headers.get('content-type');
      let contentDisposition = response.headers.get('content-disposition');
      let preReadBody: Buffer | null = null;
      if (item.kind === 'file' && isUnexpectedHtmlResponse(contentType, finalUrl)) {
        const previewText = await response.text();
        const isLogin = isLoginPageHtml(previewText, finalUrl);
        if (isLogin) {
          client.logger.error('download', 'download.unexpected-html', {
            title: item.title,
            url: redactUrl(finalUrl),
            contentType,
            loginPage: true,
          });
          throw new Error('Session expired mid-sync (server returned Moodle login page instead of file).');
        }

        if (isDirectHtmlFileResource(finalUrl, false)) {
          // Direct uploaded .html/.htm resource on /pluginfile.php/ (not a wrapper or login page).
          client.logger.info('download', 'download.html-file-resource', {
            title: item.title,
            url: redactUrl(finalUrl),
            contentType,
          });
          preReadBody = Buffer.from(previewText, 'utf8');
        } else {
          // Unwrap Moodle mod_resource HTML wrapper pages (Embed / Frame / Popup / New window).
          const embeddedUrl = !unwrapped ? extractResourceDownloadUrl(previewText, finalUrl, client.origin) : null;
          if (embeddedUrl) {
            unwrapped = true;
            client.logger.info('download', 'download.unwrapped-resource', {
              title: item.title,
              wrapperUrl: redactUrl(finalUrl),
              fileUrl: redactUrl(embeddedUrl),
            });
            activeUrl = embeddedUrl;
            const unwrappedRes = await client.request(
              embeddedUrl,
              { method: 'GET' },
              { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS },
            );
            if (!unwrappedRes.response.ok) {
              throw new Error(`HTTP ${unwrappedRes.response.status} from unwrapped resource ${unwrappedRes.finalUrl}`);
            }
            response = unwrappedRes.response;
            finalUrl = unwrappedRes.finalUrl;
            contentType = response.headers.get('content-type');
            contentDisposition = response.headers.get('content-disposition');
          }

          if (isUnexpectedHtmlResponse(contentType, finalUrl)) {
            const fallbackHtml = embeddedUrl ? await response.text() : previewText;
            const isFallbackLogin = isLoginPageHtml(fallbackHtml, finalUrl);
            if (isDirectHtmlFileResource(finalUrl, isFallbackLogin)) {
              client.logger.info('download', 'download.html-file-resource', {
                title: item.title,
                url: redactUrl(finalUrl),
                contentType,
              });
              preReadBody = Buffer.from(fallbackHtml, 'utf8');
            } else {
              client.logger.error('download', 'download.unexpected-html', {
                title: item.title,
                url: redactUrl(finalUrl),
                contentType,
                loginPage: isFallbackLogin,
                pageTitle: extractPageTitle(fallbackHtml),
                pluginfileLinks: (fallbackHtml.match(/\/pluginfile\.php\//gi) ?? []).length,
                unwrappedAttempted: Boolean(embeddedUrl),
              });
              client.logger.snapshot(`unexpected-html-${item.moduleId ?? 'file'}.html`, fallbackHtml);
              throw new Error(`Expected binary file but received HTML page from ${finalUrl}`);
            }
          }
        }
      }

      let targetRel = joinRelativePath([courseFolder, item.relativePath]);
      let detectedOriginalName: string | undefined;
      if (item.filenameFromResponse) {
        const originalName = decodeContentDispositionName(contentDisposition, finalUrl, contentType);
        detectedOriginalName = originalName;
        const formattedName = formatLayeredFileName(
          {
            courseId: item.courseId,
            courseName: item.courseName,
            courseShortName: item.courseShortName,
            sectionTitle: item.sectionTitle,
            subsectionTitle: item.subsectionTitle,
            orderIndex: item.orderIndex,
            siteTitle: item.title,
            originalFilename: originalName,
            isMetaFile: item.isMetaFile,
            moodleDate: item.moodleDate ?? normalizeMoodleDate(response.headers.get('last-modified')),
          },
          naming,
          cleanup,
        );
        const dirPart = targetRel.includes('/') ? targetRel.slice(0, targetRel.lastIndexOf('/')) : '';
        targetRel = joinRelativePath([dirPart, formattedName]);
      }

      if (maxFileSizeBytes > 0) {
        const contentLenHeader = Number(response.headers.get('content-length') ?? '');
        if (Number.isFinite(contentLenHeader) && contentLenHeader > maxFileSizeBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new FileSizeLimitError(contentLenHeader, maxFileSizeBytes);
        }
        if (preReadBody !== null && preReadBody.byteLength > maxFileSizeBytes) {
          throw new FileSizeLimitError(preReadBody.byteLength, maxFileSizeBytes);
        }
      }

      const relPath = existingRelPath ?? ensureUniqueRelativePath(targetRel, usedPaths);
      const absPath = toFsPath(outDir, relPath, useLongPaths);
      partPath = `${absPath}.part`;
      await fs.mkdir(path.dirname(absPath), { recursive: true });

      const hash = crypto.createHash('sha1');
      if (preReadBody !== null) {
        hash.update(preReadBody);
        await fs.writeFile(partPath, preReadBody);
      } else if (response.body) {
        const src = Readable.fromWeb(response.body as unknown as WebReadableStream);
        const dest = createWriteStream(partPath);
        let seenBytes = 0;
        const hashAndLimit = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            seenBytes += chunk.byteLength;
            if (maxFileSizeBytes > 0 && seenBytes > maxFileSizeBytes) {
              cb(new FileSizeLimitError(seenBytes, maxFileSizeBytes));
              return;
            }
            hash.update(chunk);
            cb(null, chunk);
          },
        });
        if (signal) {
          await pipeline(src, hashAndLimit, dest, { signal });
        } else {
          await pipeline(src, hashAndLimit, dest);
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        if (maxFileSizeBytes > 0 && buf.byteLength > maxFileSizeBytes) {
          throw new FileSizeLimitError(buf.byteLength, maxFileSizeBytes);
        }
        hash.update(buf);
        await fs.writeFile(partPath, buf);
      }

      const stat = await fs.stat(partPath);
      await fs.rename(partPath, absPath);
      partPath = null;

      return {
        relPath,
        originalFilename: detectedOriginalName,
        sizeBytes: stat.size,
        fileSha1: hash.digest('hex'),
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
      };
    } catch (err) {
      if (partPath) {
        await fs.rm(partPath, { force: true }).catch(() => undefined);
      }
      lastError = err;
      if (signal?.aborted) break;
      if (err instanceof FileSizeLimitError) break;
      // Do not blindly retry expired-session, hard-block/maintenance, or un-wrappable HTML wrapper errors.
      if (
        err instanceof Error &&
        /Session expired mid-sync|Access blocked|Unauthorized|maintenance|Expected binary file but received HTML page/i.test(
          err.message,
        )
      ) {
        break;
      }
      if (attempt < maxAttempts) {
        client.logger.warn('download', 'download.retry', {
          title: item.title,
          url: item.url ? redactUrl(item.url) : undefined,
          attempt,
          maxAttempts,
          ...describeError(err),
        });
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
