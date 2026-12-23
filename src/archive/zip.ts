import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Writable } from 'node:stream';
import zlib from 'node:zlib';
import {
  COURSE_AUDIT_FILENAME,
  MANIFEST_FILENAME,
  REQUEST_HISTORY_FILENAME,
  SETTINGS_FILENAME,
  SITE_CACHE_FILENAME,
} from './manifest.js';
import { isPathInside, sanitizeSegment, stripLongPathPrefix, toLongFsPath } from '../core/paths.js';

export const DEFAULT_ZIP_NAME_TEMPLATE = 'Moodle-Archive-{date}';

const EXCLUDED_BASENAMES = new Set([
  COURSE_AUDIT_FILENAME.toLowerCase(),
  MANIFEST_FILENAME.toLowerCase(),
  SITE_CACHE_FILENAME.toLowerCase(),
  REQUEST_HISTORY_FILENAME.toLowerCase(),
  SETTINGS_FILENAME.toLowerCase(),
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);

const ALREADY_COMPRESSED_EXTS = new Set([
  '.zip', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz',
  '.pdf', '.docx', '.pptx', '.xlsx', '.odt', '.odp', '.ods', '.epub',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif',
  '.mp4', '.webm', '.mkv', '.mov', '.mp3', '.m4a', '.ogg', '.opus', '.flac',
]);

const MAX_DEFLATE_BYTES = 16 * 1024 * 1024; // Stream larger files via STORE to keep memory flat.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, buf: Buffer): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function computeFileCrc32(absPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let crc = 0;
    const stream = createReadStream(toLongFsPath(absPath));
    stream.on('data', (chunk: Buffer | string) => {
      crc = crc32Update(crc, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(crc >>> 0));
  });
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

async function writeChunk(stream: Writable, buf: Buffer): Promise<void> {
  if (stream.destroyed) {
    throw new Error('Output stream was closed while writing ZIP archive.');
  }
  if (!stream.write(buf)) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        stream.off('drain', onDrain);
        stream.off('error', onError);
        stream.off('close', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Output stream closed before draining ZIP chunk.'));
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
      stream.once('close', onClose);
    });
  }
}

export interface ZipArchiveOptions {
  /** Archive root directory (e.g. ./courses). */
  outDir: string;
  /** Optional subset of top-level course folder names to include (root index is included automatically if present). */
  courseFolders?: string[];
  /** Optional output file path to skip if it lives inside outDir. */
  excludeAbsPath?: string;
  /**
   * Opt out personal student progress & data (grades, submission status/dates, feedback files, quiz attempts)
   * while preserving course materials and assignment deadlines. Local files on disk are never modified.
   */
  excludePersonal?: boolean;
}

export interface ZipArchiveSummary {
  fileCount: number;
  rawBytes: number;
  zipBytes: number;
  excludedCount: number;
  sanitizedCount: number;
}

/**
 * Format a clean ZIP filename from a user template or label, including date by default.
 * Tokens: `{name}`, `{course}`, `{date}` (YYYY-MM-DD), `{datetime}` (YYYY-MM-DD_HHmm).
 * Plain labels without a date token or explicit `.zip` automatically get `-{date}` appended.
 */
export function formatZipFilename(
  rawTemplate?: string,
  options: { courseFolders?: string[]; now?: Date } = {},
): string {
  const now = options.now ?? new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const dateTimeStr = `${dateStr}_${p(now.getHours())}${p(now.getMinutes())}`;
  const courseLabel =
    options.courseFolders && options.courseFolders.length === 1
      ? options.courseFolders[0]!
      : 'All-Courses';

  let tpl = (rawTemplate ?? '').trim();
  if (!tpl) tpl = DEFAULT_ZIP_NAME_TEMPLATE;

  const hasExplicitZipExt = /\.zip$/i.test(tpl);
  const hasDateToken = /\{(?:date|datetime)\}/i.test(tpl);
  let rendered = tpl
    .replace(/\{name\}/gi, 'Moodle-Archive')
    .replace(/\{course\}/gi, courseLabel)
    .replace(/\{datetime\}/gi, dateTimeStr)
    .replace(/\{date\}/gi, dateStr);

  if (!hasDateToken && !hasExplicitZipExt) {
    rendered = `${rendered}-${dateStr}`;
  }
  const stem = rendered.replace(/\.zip$/i, '');
  const cleanStem = sanitizeSegment(stem, { isFile: false, maxLength: 100, fallback: `Moodle-Archive-${dateStr}` });
  return `${cleanStem}.zip`;
}

/**
 * Identify files containing personal student progress (grades, feedback, submission status, quiz attempts).
 */
export function isPersonalProgressFile(relPosixPath: string): boolean {
  const parts = relPosixPath.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1]!.toLowerCase();
  if (base === 'graded feedback.md' || base === '_graded feedback.md') return true;
  if (parts.some((p) => p.toLowerCase() === 'feedback')) return true;
  if (/^attempt \d+\.html$/i.test(base) || base === 'overview.html') return true;
  return false;
}

/**
 * Strip personal student progress (submission dates/status, grades, feedback links, relative "Time remaining")
 * from Markdown files while keeping all course materials and assignment deadlines intact.
 */
export function sanitizeMarkdownForSharing(relPosixPath: string, content: string): string {
  const base = path.posix.basename(relPosixPath).toLowerCase();

  // Assessment Instructions.md: keep Opened/Opens/Due/Cut-off deadlines; remove personal relative status lines.
  if (base === 'assessment instructions.md' || base === '_assessment instructions.md') {
    return content
      .split(/\r?\n/)
      .filter((line) => !/^-\s+\*\*(?:Time remaining|Submission status|Grading status|Last modified):/i.test(line.trim()))
      .join('\n');
  }

  // Index files: strip Status/Grade columns, personal Time remaining text, and links to Feedback/quiz attempts.
  if (base.endsWith(' index.md')) {
    const outLines: string[] = [];
    for (const line of content.split(/\r?\n/)) {
      // Omit links to excluded personal files (Graded Feedback, Feedback/*, Quiz Attempt/Overview).
      if (
        /^\s*-\s+\[[^\]]+\]\([^)]*(?:Graded%20Feedback\.md|\/Feedback\/|Attempt%20\d+\.html|Overview\.html)/i.test(line)
      ) {
        continue;
      }

      // New 5-column assessment table: | Assessment | Due | Status | Grade | Files | -> | Assessment | Due | Files |
      if (/^\|\s*Assessment\s*\|\s*Due\s*\|\s*Status\s*\|\s*Grade\s*\|\s*Files\s*\|$/i.test(line.trim())) {
        outLines.push('| Assessment | Due | Files |');
        continue;
      }
      if (outLines.length > 0 && outLines[outLines.length - 1] === '| Assessment | Due | Files |' && /^\|(?:\s*---+\s*\|){5}$/.test(line.trim())) {
        outLines.push('| --- | --- | --- |');
        continue;
      }

      // Legacy 6-column assessment table: | Course | Assessment | Submitted | Grade | Deadlines | Files |
      if (/^\|\s*Course\s*\|\s*Assessment\s*\|\s*Submitted\s*\|\s*Grade\s*\|\s*Deadlines\s*\|\s*Files\s*\|$/i.test(line.trim())) {
        outLines.push('| Course | Assessment | Deadlines | Files |');
        continue;
      }
      if (outLines.length > 0 && outLines[outLines.length - 1] === '| Course | Assessment | Deadlines | Files |' && /^\|(?:\s*---+\s*\|){6}$/.test(line.trim())) {
        outLines.push('| --- | --- | --- | --- |');
        continue;
      }

      // Data row of a 5-column assessment table (contains Instructions/Feedback link or Submitted/Not submitted status).
      if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
        const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim());
        const is5ColAssessment =
          cells.length === 5 &&
          (/^(?:Submitted|Not submitted|—)$/i.test(cells[2]!) || /\[(?:Instructions|Feedback)\]\(/i.test(cells[4]!));
        if (is5ColAssessment) {
          const cleanFiles = cells[4]!
            .replace(/\s*·\s*\[Feedback\]\([^)]+\)/gi, '')
            .replace(/\[Feedback\]\([^)]+\)\s*·\s*/gi, '')
            .replace(/\[Feedback\]\([^)]+\)/gi, '')
            .trim() || '—';
          outLines.push(`| ${cells[0]} | ${cells[1]} | ${cleanFiles} |`);
          continue;
        }
        const is6ColAssessment =
          cells.length === 6 &&
          (/^(?:Yes|No|—)$/i.test(cells[2]!) || /\[(?:Instructions|Feedback)\]\(/i.test(cells[5]!));
        if (is6ColAssessment) {
          const cleanDeadlines = cells[4]!
            .split(/;\s*/)
            .filter((part) => !/^Time remaining:/i.test(part.trim()))
            .join('; ')
            .trim() || '—';
          const cleanFiles = cells[5]!
            .replace(/\s*·\s*\[Feedback\]\([^)]+\)/gi, '')
            .replace(/\[Feedback\]\([^)]+\)\s*·\s*/gi, '')
            .replace(/\[Feedback\]\([^)]+\)/gi, '')
            .trim() || '—';
          outLines.push(`| ${cells[0]} | ${cells[1]} | ${cleanDeadlines} | ${cleanFiles} |`);
          continue;
        }
      }

      outLines.push(line);
    }
    return outLines.join('\n');
  }

  return content;
}

/** Decide whether a path inside `outDir` should be excluded from clean ZIP packages. */
export function isExcludedFromZip(relPosixPath: string, isDirectory: boolean): boolean {
  const parts = relPosixPath.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  const base = parts[parts.length - 1]!;
  const lower = base.toLowerCase();

  // Exclude hidden dot-folders/files (e.g. .obsidian/, .git/, .moodle-archiver-*.json).
  if (parts.some((p) => p.startsWith('.'))) return true;
  if (EXCLUDED_BASENAMES.has(lower)) return true;
  if (!isDirectory && (lower.endsWith('.part') || lower.endsWith('.tmp'))) return true;
  // Exclude root-level exported .zip bundles in outDir, while keeping course datasets (e.g. Course/Week/Food_Data.zip).
  if (!isDirectory && parts.length === 1 && lower.endsWith('.zip')) return true;
  return false;
}

interface ZipEntryMeta {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Collect all clean, non-audit files to package from `outDir`.
 */
async function collectZipFiles(
  options: ZipArchiveOptions,
): Promise<{ files: Array<{ absPath: string; relPosix: string; size: number; mtime: Date }>; excludedCount: number }> {
  const rootAbs = path.resolve(options.outDir);
  const excludeAbs = options.excludeAbsPath ? path.resolve(options.excludeAbsPath).toLowerCase() : null;
  const folderFilter =
    options.courseFolders && options.courseFolders.length > 0
      ? new Set(options.courseFolders.map((f) => f.toLowerCase()))
      : null;

  const files: Array<{ absPath: string; relPosix: string; size: number; mtime: Date }> = [];
  let excludedCount = 0;

  const walk = async (dirAbs: string, relDir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(toLongFsPath(dirAbs), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const childAbs = path.join(dirAbs, ent.name);
      if (!isPathInside(rootAbs, childAbs)) continue;
      if (excludeAbs && stripLongPathPrefix(childAbs).toLowerCase() === stripLongPathPrefix(excludeAbs).toLowerCase()) {
        excludedCount += 1;
        continue;
      }
      const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (isExcludedFromZip(childRel, ent.isDirectory())) {
        excludedCount += 1;
        continue;
      }
      if (options.excludePersonal && !ent.isDirectory() && isPersonalProgressFile(childRel)) {
        excludedCount += 1;
        continue;
      }
      if (options.excludePersonal && ent.isDirectory() && ent.name.toLowerCase() === 'feedback') {
        excludedCount += 1;
        continue;
      }
      if (depth === 0 && ent.isDirectory() && folderFilter && !folderFilter.has(ent.name.toLowerCase())) {
        continue;
      }
      if (ent.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
      } else if (ent.isFile()) {
        const stat = await fs.stat(toLongFsPath(childAbs));
        files.push({ absPath: childAbs, relPosix: childRel, size: stat.size, mtime: stat.mtime });
      }
    }
  };

  await walk(rootAbs, '', 0);
  return { files, excludedCount };
}

/**
 * Stream a clean standard ZIP archive (excluding `_audit.json`, manifests, caches, settings, and `.obsidian/`)
 * directly into any Writable stream (HTTP response or file stream).
 */
export async function streamCleanZipArchive(
  output: Writable,
  options: ZipArchiveOptions,
): Promise<ZipArchiveSummary> {
  const { files, excludedCount } = await collectZipFiles(options);
  const centralEntries: ZipEntryMeta[] = [];
  let offset = 0;
  let rawBytes = 0;
  let sanitizedCount = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPosix, 'utf8');
    const ext = path.posix.extname(file.relPosix).toLowerCase();
    const { dosTime, dosDate } = toDosTimeDate(file.mtime);
    const shouldSanitizeMd = Boolean(options.excludePersonal && ext === '.md');
    const useStore = !shouldSanitizeMd && (ALREADY_COMPRESSED_EXTS.has(ext) || file.size > MAX_DEFLATE_BYTES || file.size === 0);

    let method = 0;
    let crc = 0;
    let uncompressedSize = file.size;
    let compressedSize = file.size;
    let deflatedBuf: Buffer | null = null;

    if (useStore) {
      method = 0;
      crc = file.size > 0 ? await computeFileCrc32(file.absPath) : 0;
      compressedSize = file.size;
    } else {
      let raw = await fs.readFile(toLongFsPath(file.absPath));
      if (shouldSanitizeMd) {
        const origText = raw.toString('utf8');
        const cleanedText = sanitizeMarkdownForSharing(file.relPosix, origText);
        if (cleanedText !== origText) {
          raw = Buffer.from(cleanedText, 'utf8');
          sanitizedCount += 1;
        }
      }
      uncompressedSize = raw.length;
      crc = crc32Update(0, raw);
      const comp = zlib.deflateRawSync(raw, { level: 6 });
      if (comp.length < raw.length) {
        method = 8;
        deflatedBuf = comp;
        compressedSize = comp.length;
      } else {
        method = 0;
        deflatedBuf = raw;
        compressedSize = raw.length;
      }
    }

    const localHeaderOffset = offset;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(compressedSize >>> 0, 18);
    localHeader.writeUInt32LE(uncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    await writeChunk(output, localHeader);
    await writeChunk(output, nameBuf);
    offset += localHeader.length + nameBuf.length;

    if (deflatedBuf !== null) {
      await writeChunk(output, deflatedBuf);
      offset += deflatedBuf.length;
    } else if (uncompressedSize > 0) {
      const rs = createReadStream(toLongFsPath(file.absPath));
      for await (const chunk of rs) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        await writeChunk(output, buf);
        offset += buf.length;
      }
    }

    rawBytes += uncompressedSize;
    centralEntries.push({
      nameBuf,
      method,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const ent of centralEntries) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    cd.writeUInt16LE(20, 4); // Version made by
    cd.writeUInt16LE(20, 6); // Version needed
    cd.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cd.writeUInt16LE(ent.method, 10);
    cd.writeUInt16LE(ent.dosTime, 12);
    cd.writeUInt16LE(ent.dosDate, 14);
    cd.writeUInt32LE(ent.crc >>> 0, 16);
    cd.writeUInt32LE(ent.compressedSize >>> 0, 20);
    cd.writeUInt32LE(ent.uncompressedSize >>> 0, 24);
    cd.writeUInt16LE(ent.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // Extra
    cd.writeUInt16LE(0, 32); // Comment
    cd.writeUInt16LE(0, 34); // Disk number start
    cd.writeUInt16LE(0, 36); // Internal attrs
    cd.writeUInt32LE(0, 38); // External attrs
    cd.writeUInt32LE(ent.localHeaderOffset >>> 0, 42);
    await writeChunk(output, cd);
    await writeChunk(output, ent.nameBuf);
    centralDirSize += cd.length + ent.nameBuf.length;
    offset += cd.length + ent.nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Disk with central dir
  eocd.writeUInt16LE(centralEntries.length, 8);
  eocd.writeUInt16LE(centralEntries.length, 10);
  eocd.writeUInt32LE(centralDirSize >>> 0, 12);
  eocd.writeUInt32LE(centralDirOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // Comment length
  await writeChunk(output, eocd);
  offset += eocd.length;

  return {
    fileCount: files.length,
    rawBytes,
    zipBytes: offset,
    excludedCount,
    sanitizedCount,
  };
}

/**
 * Package `outDir` into a clean `.zip` file on disk (atomically via `.part` -> rename),
 * excluding all audit/manifest/cache/settings metadata (and optionally personal progress).
 */
export async function createCleanZipFile(
  outDir: string,
  zipFilePath: string,
  options: { courseFolders?: string[]; excludePersonal?: boolean } = {},
): Promise<ZipArchiveSummary & { zipPath: string }> {
  const targetAbs = toLongFsPath(path.resolve(zipFilePath));
  const partAbs = `${targetAbs}.part`;
  await fs.mkdir(path.dirname(targetAbs), { recursive: true });
  const ws = createWriteStream(partAbs);
  try {
    const summary = await streamCleanZipArchive(ws, {
      outDir,
      courseFolders: options.courseFolders,
      excludeAbsPath: targetAbs,
      excludePersonal: options.excludePersonal,
    });
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        ws.off('finish', onFinish);
        ws.off('error', onError);
      };
      const onFinish = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      ws.once('finish', onFinish);
      ws.once('error', onError);
      ws.end();
    });
    await fs.rename(partAbs, targetAbs);
    return { ...summary, zipPath: targetAbs };
  } catch (err) {
    ws.destroy();
    await fs.rm(partAbs, { force: true }).catch(() => undefined);
    throw err;
  }
}
