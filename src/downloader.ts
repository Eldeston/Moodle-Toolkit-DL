import * as cheerio from 'cheerio';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { detectAccessWarning, extractPageTitle, isLoginPageHtml, type MoodleClient } from './client.js';
import { describeError, redactUrl } from './logger.js';
import {
  loadCourseAudit,
  loadManifest,
  saveCourseAudit,
  saveManifest,
  upsertManifestEntry,
  type CourseAuditEntry,
  type CourseAuditFile,
} from './manifest.js';
import { buildObsidianIndexes, writeObsidianIndexes } from './obsidian.js';
import { formatLayeredFileName, resolveNamingSettings } from './naming.js';
import { ensureUniqueRelativePath, joinRelativePath, safeDecodeSegment, sanitizeSegment, toFsPath } from './paths.js';
import type {
  ArchiveItem,
  ArchiveManifest,
  CourseScanResult,
  DryRunCourseReport,
  SyncOptions,
  SyncSummary,
} from './types.js';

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
  const hasExt = /\.[A-Za-z0-9]{1,10}$/.test(sanitized);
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

export function buildCourseReport(scan: CourseScanResult, manifest: ArchiveManifest): DryRunCourseReport {
  let newItems = 0;
  let modifiedItems = 0;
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
    } else if (item.contentHash && existing.contentHash && existing.contentHash !== item.contentHash) {
      modifiedItems += 1;
    } else {
      unchangedItems += 1;
    }
  }

  return {
    courseId: scan.course.id,
    courseName: scan.course.fullname,
    source: scan.source,
    totalItems: scan.items.length,
    newItems,
    modifiedItems,
    unchangedItems,
    sectionCount: scan.sections.filter((s) => !s.isSubsection).length,
    subsectionCount: scan.sections.filter((s) => s.isSubsection).length,
    knownBytes,
    byModuleType,
    byKind,
    warnings: scan.warnings,
  };
}

/**
 * Sync (or dry-run) one or more scanned courses into outDir with incremental manifest tracking.
 */
export async function syncCourses(
  client: MoodleClient,
  scans: CourseScanResult[],
  options: SyncOptions,
): Promise<SyncSummary> {
  const startedAt = Date.now();
  const dryRun = Boolean(options.dryRun);
  const concurrency = Math.max(1, Math.min(24, options.concurrency ?? 5));
  const useLongPaths = options.useLongPaths ?? process.platform === 'win32';
  const naming = resolveNamingSettings(options.naming);
  const selectedKeySet = options.selectedKeys ? new Set(options.selectedKeys) : null;
  const manifest = await loadManifest(options.outDir, client.baseUrl);
  const courseReports = scans.map((scan) => buildCourseReport(scan, manifest));

  const workQueue: Array<{ item: ArchiveItem; courseFolder: string }> = [];
  const usedPaths = new Set<string>();
  const courseAudits = new Map<number, { folder: string; file: CourseAuditFile }>();

  for (const scan of scans) {
    const courseFolder = sanitizeSegment(scan.course.fullname, { fallback: `course-${scan.course.id}` });
    const existingAudit = await loadCourseAudit(options.outDir, courseFolder);
    // Hydrate root manifest from per-course _audit.json if a course folder was moved or synced standalone.
    if (existingAudit) {
      for (const entry of Object.values(existingAudit.items)) {
        if (entry.status === 'failed' || manifest.entries[entry.key]) continue;
        manifest.entries[entry.key] = {
          key: entry.key,
          courseId: scan.course.id,
          relativePath: joinRelativePath([courseFolder, entry.localPath]),
          savedPath: path.resolve(options.outDir, courseFolder, ...entry.localPath.split('/')),
          url: entry.sourceUrl,
          contentHash: entry.contentHash,
          sizeBytes: entry.sizeBytes,
          etag: entry.etag,
          lastModified: entry.lastModified,
          downloadedAt: entry.updatedAt,
        };
      }
    }
    courseAudits.set(scan.course.id, {
      folder: courseFolder,
      file: {
        version: 1,
        baseUrl: client.baseUrl,
        courseId: scan.course.id,
        courseName: scan.course.fullname,
        courseFolder,
        source: scan.source,
        updatedAt: new Date().toISOString(),
        naming,
        counts: { total: 0, downloaded: 0, skipped: 0, failed: 0 },
        items: existingAudit ? { ...existingAudit.items } : {},
      },
    });
    for (const item of scan.items) {
      if (selectedKeySet && !selectedKeySet.has(item.key)) continue;
      workQueue.push({ item, courseFolder });
    }
  }

  for (const entry of Object.values(manifest.entries)) {
    usedPaths.add(entry.relativePath.toLowerCase());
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
      skipped: 0,
      failed: 0,
      bytesWritten: 0,
      errors: [],
      durationMs: Date.now() - startedAt,
    };
  }

  let completed = 0;
  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  let bytesWritten = 0;
  let consecutiveBlocks = 0;
  let blockAlertIssued = false;
  const errors: SyncSummary['errors'] = [];

  options.onProgress?.({ phase: 'start', completed: 0, total: workQueue.length, bytesWritten: 0 });
  client.logger.info('sync', 'sync.start', {
    outDir: options.outDir,
    courses: scans.length,
    queuedItems: workQueue.length,
    concurrency,
    force: Boolean(options.force),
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
          holder.file.items[item.key] = entry;
        }
      };

      const existing = manifest.entries[item.key];
      const unchanged =
        !options.force &&
        existing &&
        (item.content !== undefined
          ? existing.contentHash === item.contentHash
          : Boolean(existing.savedPath));

      if (unchanged && existing) {
        try {
          await fs.access(toFsPath(options.outDir, existing.relativePath, useLongPaths));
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
            status: 'skipped',
            sizeBytes: existing.sizeBytes,
            contentHash: existing.contentHash,
            etag: existing.etag,
            lastModified: existing.lastModified,
            updatedAt: new Date().toISOString(),
          });
          options.onProgress?.({
            phase: 'item-skip',
            completed,
            total: workQueue.length,
            bytesWritten,
            item,
            savedPath: existing.savedPath,
          });
          continue;
        } catch {
          // Local file missing — re-download it.
        }
      }

      options.onProgress?.({
        phase: 'item-start',
        completed,
        total: workQueue.length,
        bytesWritten,
        item,
      });

      try {
        if (item.content !== undefined) {
          const baseRel = joinRelativePath([courseFolder, item.relativePath]);
          const relPath = existing?.relativePath
            ? existing.relativePath
            : ensureUniqueRelativePath(baseRel, usedPaths);
          const absPath = toFsPath(options.outDir, relPath, useLongPaths);
          await fs.mkdir(path.dirname(absPath), { recursive: true });
          const buffer = Buffer.from(item.content, 'utf8');
          await fs.writeFile(absPath, buffer);

          upsertManifestEntry(manifest, {
            key: item.key,
            courseId: item.courseId,
            relativePath: relPath,
            savedPath: path.resolve(options.outDir, ...relPath.split('/')),
            url: item.url,
            contentHash: item.contentHash,
            sizeBytes: buffer.byteLength,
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
            updatedAt: new Date().toISOString(),
          });
          downloaded += 1;
          bytesWritten += buffer.byteLength;
          completed += 1;
          options.onProgress?.({
            phase: 'item-done',
            completed,
            total: workQueue.length,
            bytesWritten,
            item,
            savedPath: relPath,
          });
          continue;
        }

        if (!item.url) {
          throw new Error('Item has neither inline content nor a download URL.');
        }

        const streamed = await streamDownloadWithRetry(
          client,
          item,
          courseFolder,
          existing?.relativePath,
          options.outDir,
          useLongPaths,
          naming,
          usedPaths,
          3,
          options.signal,
        );
        const relPath = streamed.relPath;
        const localRel = relPath.startsWith(`${courseFolder}/`) ? relPath.slice(courseFolder.length + 1) : relPath;

        upsertManifestEntry(manifest, {
          key: item.key,
          courseId: item.courseId,
          relativePath: relPath,
          savedPath: path.resolve(options.outDir, ...relPath.split('/')),
          url: item.url,
          sizeBytes: streamed.sizeBytes,
          etag: streamed.etag ?? undefined,
          lastModified: streamed.lastModified ?? undefined,
          downloadedAt: new Date().toISOString(),
        });
        recordAudit({
          key: item.key,
          moduleType: item.moduleType,
          kind: item.kind,
          title: item.title,
          sourceUrl: item.url,
          localPath: localRel,
          status: 'downloaded',
          sizeBytes: streamed.sizeBytes,
          etag: streamed.etag ?? undefined,
          lastModified: streamed.lastModified ?? undefined,
          updatedAt: new Date().toISOString(),
        });

        downloaded += 1;
        bytesWritten += streamed.sizeBytes;
        completed += 1;
        options.onProgress?.({
          phase: 'item-done',
          completed,
          total: workQueue.length,
          bytesWritten,
          item,
          savedPath: relPath,
        });
      } catch (err) {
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
          item,
          error: message,
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, workQueue.length)) }, runWorker));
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

  // Generate Obsidian-ready standard GFM <Folder> Index.md files at root, course, section & subsection levels.
  const actualPaths = new Map<string, string>();
  for (const entry of Object.values(manifest.entries)) {
    actualPaths.set(entry.key, entry.relativePath);
  }
  const indexes = buildObsidianIndexes(scans, client.baseUrl, actualPaths);
  await writeObsidianIndexes(options.outDir, indexes, useLongPaths);
  client.logger.info('sync', 'sync.complete', {
    durationMs: Date.now() - startedAt,
    downloaded,
    skipped,
    failed,
    bytesWritten,
    indexesWritten: indexes.length,
    aborted: Boolean(options.signal?.aborted),
  });

  options.onProgress?.({
    phase: 'complete',
    completed,
    total: workQueue.length,
    bytesWritten,
  });

  return {
    dryRun: false,
    outDir: options.outDir,
    courses: courseReports,
    downloaded,
    skipped,
    failed,
    bytesWritten,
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
  usedPaths: Set<string>,
  maxAttempts: number,
  signal?: AbortSignal,
): Promise<{
  relPath: string;
  sizeBytes: number;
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
      if (item.filenameFromResponse) {
        const originalName = decodeContentDispositionName(contentDisposition, finalUrl, contentType);
        const formattedName = formatLayeredFileName(
          {
            courseName: item.courseName,
            courseShortName: item.courseShortName,
            sectionTitle: item.sectionTitle,
            subsectionTitle: item.subsectionTitle,
            orderIndex: item.orderIndex,
            siteTitle: item.title,
            originalFilename: originalName,
            isMetaFile: item.isMetaFile,
          },
          naming,
        );
        const dirPart = targetRel.includes('/') ? targetRel.slice(0, targetRel.lastIndexOf('/')) : '';
        targetRel = joinRelativePath([dirPart, formattedName]);
      }

      const relPath = existingRelPath ?? ensureUniqueRelativePath(targetRel, usedPaths);
      const absPath = toFsPath(outDir, relPath, useLongPaths);
      partPath = `${absPath}.part`;
      await fs.mkdir(path.dirname(absPath), { recursive: true });

      if (preReadBody !== null) {
        await fs.writeFile(partPath, preReadBody);
      } else if (response.body) {
        const src = Readable.fromWeb(response.body as unknown as WebReadableStream);
        const dest = createWriteStream(partPath);
        if (signal) {
          await pipeline(src, dest, { signal });
        } else {
          await pipeline(src, dest);
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        await fs.writeFile(partPath, buf);
      }

      const stat = await fs.stat(partPath);
      await fs.rename(partPath, absPath);
      partPath = null;

      return {
        relPath,
        sizeBytes: stat.size,
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
      };
    } catch (err) {
      if (partPath) {
        await fs.rm(partPath, { force: true }).catch(() => undefined);
      }
      lastError = err;
      if (signal?.aborted) break;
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
