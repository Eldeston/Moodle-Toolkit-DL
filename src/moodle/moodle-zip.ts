import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import * as cheerio from 'cheerio';
import { cleanLabel, isSafeRelativePath, sanitizeSegment, toLongFsPath } from '../core/paths.js';

export interface ZipEntryInfo {
  /** Normalized POSIX path inside the ZIP (never absolute, never contains `..`). */
  name: string;
  method: number; // 0 = STORE, 8 = DEFLATE
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

export interface ParsedZipArchive {
  entries: ZipEntryInfo[];
  getBuffer(entry: ZipEntryInfo): Buffer;
  getText(entry: ZipEntryInfo): string;
}

const MAX_ZIP_ENTRY_BYTES = 512 * 1024 * 1024; // 512 MiB per entry safety cap
const MAX_ZIP_ENTRIES = 20_000;

/**
 * Pure-Node ZIP archive reader (supports STORE & DEFLATE) with Zip-Slip path sanitization
 * and per-entry decompression size guards. Zero external dependencies.
 */
export function parseZipBuffer(buf: Buffer): ParsedZipArchive {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards from EOF.
  const minEocd = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum supported entry count (${MAX_ZIP_ENTRIES}).`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Invalid ZIP archive: Central Directory extends past end of buffer.');
  }

  const entries: ZipEntryInfo[] = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    const isDirectory = normalized.endsWith('/');
    const cleanName = isDirectory ? normalized.replace(/\/+$/, '') : normalized;
    if (!cleanName || !isSafeRelativePath(cleanName)) continue;

    entries.push({
      name: cleanName,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory,
    });
  }

  const getBuffer = (entry: ZipEntryInfo): Buffer => {
    if (entry.isDirectory) return Buffer.alloc(0);
    if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`ZIP entry "${entry.name}" exceeds safety size limit (${MAX_ZIP_ENTRY_BYTES} bytes).`);
    }
    const lh = entry.localHeaderOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${entry.name}".`);
    }
    const lhNameLen = buf.readUInt16LE(lh + 26);
    const lhExtraLen = buf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry data for "${entry.name}".`);
    }
    const raw = buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) return Buffer.from(raw);
    if (entry.method === 8) {
      const inflated = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
      return inflated;
    }
    throw new Error(`Unsupported ZIP compression method (${entry.method}) for "${entry.name}".`);
  };

  return {
    entries,
    getBuffer,
    getText: (entry) => getBuffer(entry).toString('utf8'),
  };
}

export async function parseZipFile(zipPath: string): Promise<ParsedZipArchive> {
  const buf = await fs.readFile(toLongFsPath(zipPath));
  return parseZipBuffer(buf);
}

export interface MoodleZipModuleContent {
  /** Course-module ID extracted from Moodle's `<Type>_<Title>_<cmid>/` folder name. */
  cmid: number;
  /** Folder prefix label in the ZIP (e.g. `File`, `Folder`, `Page`, `Assignment`, `URL`, `Book`, `Label`). */
  folderType: string;
  /** Cleaned module title derived from the ZIP folder name. */
  title: string;
  /** Module `index.html` (intro/description/metadata page) if present. */
  indexHtml?: string;
  /** Content HTML for `mod_page` / `mod_book` if present. */
  contentHtmlFiles: Array<{ relPath: string; html: string }>;
  /** Binary or document files inside this module's `content/` or `intro/` subfolder. */
  files: Array<{
    /** Path relative to the module's content/ root (e.g. `Lecture 1.pdf` or `Sub/data.csv`). */
    relPath: string;
    filename: string;
    sizeBytes: number;
    readBuffer: () => Buffer;
  }>;
}

export interface ParsedMoodleCourseZip {
  courseTitle?: string;
  courseIndexHtml?: string;
  /** Map from Moodle ID (`cmid` or `contextid` extracted from `_.<id>` / `_<id>`) to module content. */
  byCmid: Map<number, MoodleZipModuleContent>;
  /** Flat list of all non-index content files across the ZIP for exact filename fallback matching. */
  allFiles: Array<{
    cmid?: number;
    moduleTitle?: string;
    relPath: string;
    filename: string;
    sizeBytes: number;
    readBuffer: () => Buffer;
  }>;
  /** First few raw entry paths in the ZIP (for diagnostic logging if 0 modules matched). */
  sampleEntries: string[];
  /** Total non-directory files available across all modules. */
  totalFiles: number;
}

/**
 * Inspect a Moodle course page HTML to detect whether Moodle's built-in
 * "Download course content" bulk-ZIP endpoint (`downloadcontent.php`) is available.
 */
export function detectCourseDownloadContent(
  courseHtml: string,
  baseUrl: string,
): { url: string; contextId?: number } | null {
  const $ = cheerio.load(courseHtml);
  let foundHref: string | undefined;

  $('a[href*="downloadcontent.php"], form[action*="downloadcontent.php"]').each((_, el) => {
    if (foundHref) return;
    const node = $(el);
    const href = node.attr('href') || node.attr('action');
    if (href && /downloadcontent\.php/i.test(href)) {
      foundHref = href;
    }
  });

  if (!foundHref) {
    const rawMatch = courseHtml.match(/["']([^"']*\/course\/downloadcontent\.php(?:\?[^"']*)?)["']/i);
    if (rawMatch?.[1]) foundHref = rawMatch[1];
  }
  if (!foundHref) return null;

  try {
    const abs = new URL(foundHref.replace(/&amp;/g, '&'), baseUrl);
    const ctxParam = abs.searchParams.get('contextid');
    const contextId = ctxParam && /^\d+$/.test(ctxParam) ? Number(ctxParam) : undefined;
    return { url: abs.href, contextId };
  } catch {
    return null;
  }
}

/**
 * Parse a Moodle "Download course content" ZIP archive (Moodle 3.10–4.5 standard layout)
 * into a `cmid`-indexed map of files & HTML pages so our scanner and downloader can reuse
 * them with 0 individual file GET requests.
 */
export function parseMoodleCourseZip(archive: ParsedZipArchive): ParsedMoodleCourseZip {
  const byCmid = new Map<number, MoodleZipModuleContent>();
  const allFiles: ParsedMoodleCourseZip['allFiles'] = [];
  const sampleEntries = archive.entries.filter((e) => !e.isDirectory).slice(0, 8).map((e) => e.name);
  let courseIndexHtml: string | undefined;
  let courseTitle: string | undefined;
  let totalFiles = 0;

  // Match Moodle's exported activity folder suffixes:
  //   - Moodle 3.10–4.5 real `downloadcontent.php`: `File_Lecture_1_.4821` (`_.<contextid>`)
  //   - Alternative/test formats: `File_Lecture_1_901` (`_<cmid>`) or `File_Lecture_1.901` (`.<id>`)
  const FOLDER_ID_RE = /^(.+?)(?:_\.|_|\.)(\d+)$/;

  // Detect optional single top-level course wrapper directory (e.g. "Course_Name_.214/index.html").
  const topSegments = new Set(archive.entries.map((e) => e.name.split('/')[0]).filter(Boolean));
  let stripPrefix = '';
  if (topSegments.size === 1) {
    const onlyTop = Array.from(topSegments)[0]!;
    const hasInnerIndex = archive.entries.some((e) => e.name === `${onlyTop}/index.html`);
    const hasInnerModule = archive.entries.some((e) => {
      const parts = e.name.split('/');
      return parts.length >= 3 && parts[0] === onlyTop && FOLDER_ID_RE.test(parts[1] ?? '');
    });
    if (hasInnerIndex || hasInnerModule) {
      stripPrefix = `${onlyTop}/`;
    }
  }

  for (const entry of archive.entries) {
    if (entry.isDirectory) continue;
    const rel = stripPrefix && entry.name.startsWith(stripPrefix) ? entry.name.slice(stripPrefix.length) : entry.name;
    if (!rel) continue;

    if (rel.toLowerCase() === 'index.html' || rel.toLowerCase() === 'about.html') {
      if (rel.toLowerCase() === 'index.html') {
        courseIndexHtml = archive.getText(entry);
        const $ = cheerio.load(courseIndexHtml);
        const h1 = cleanLabel($('h1, title').first().text());
        if (h1) courseTitle = h1;
      }
      continue;
    }

    const parts = rel.split('/');
    if (parts.length < 2) continue;

    // Find the folder segment ending in `_.<id>`, `_<id>`, or `.<id>` (handles optional section subfolders too).
    let modSegIdx = -1;
    let cmid = 0;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const m = parts[i]!.match(FOLDER_ID_RE);
      if (m?.[2]) {
        const parsedId = Number(m[2]);
        if (Number.isInteger(parsedId) && parsedId > 0) {
          modSegIdx = i;
          cmid = parsedId;
          break;
        }
      }
    }

    if (modSegIdx === -1 || !cmid) {
      // Fallback: still index non-HTML files in allFiles so filename lookup can match even custom ZIP layouts.
      const fname = parts[parts.length - 1]!;
      if (!/^(?:index|about)\.html?$/i.test(fname)) {
        const safeName = sanitizeSegment(fname, { isFile: true, fallback: 'file' });
        allFiles.push({
          relPath: rel,
          filename: safeName,
          sizeBytes: entry.uncompressedSize,
          readBuffer: () => archive.getBuffer(entry),
        });
        totalFiles += 1;
      }
      continue;
    }

    const modFolder = parts[modSegIdx]!;
    const restParts = parts.slice(modSegIdx + 1);
    const restRel = restParts.join('/');

    let mod = byCmid.get(cmid);
    if (!mod) {
      const strippedId = modFolder.replace(/(?:_\.|_|\.)\d+$/, '');
      const firstUnderscore = strippedId.indexOf('_');
      const folderType = firstUnderscore > 0 ? strippedId.slice(0, firstUnderscore) : 'Activity';
      const rawTitle = firstUnderscore > 0 ? strippedId.slice(firstUnderscore + 1) : strippedId;
      mod = {
        cmid,
        folderType,
        title: cleanLabel(rawTitle.replace(/_/g, ' ')) || `Activity ${cmid}`,
        contentHtmlFiles: [],
        files: [],
      };
      byCmid.set(cmid, mod);
    }

    const lowerRest = restRel.toLowerCase();
    if (lowerRest === 'index.html' || lowerRest === 'about.html') {
      if (lowerRest === 'index.html') {
        mod.indexHtml = archive.getText(entry);
      }
      continue;
    }

    // Strip Moodle's internal `content/` or `intro/` wrapper segment for clean relative paths.
    const innerParts =
      restParts[0] && (restParts[0].toLowerCase() === 'content' || restParts[0].toLowerCase() === 'intro')
        ? restParts.slice(1)
        : restParts;
    if (innerParts.length === 0) continue;
    const innerRel = innerParts.join('/');
    const filename = innerParts[innerParts.length - 1]!;

    // Moodle exports Page / Book content as HTML inside content/*.html.
    if (
      /\.html?$/i.test(filename) &&
      (mod.folderType.toLowerCase() === 'page' || mod.folderType.toLowerCase() === 'book')
    ) {
      mod.contentHtmlFiles.push({ relPath: innerRel, html: archive.getText(entry) });
      continue;
    }

    const safeFile = {
      relPath: innerRel,
      filename: sanitizeSegment(filename, { isFile: true, fallback: 'file' }),
      sizeBytes: entry.uncompressedSize,
      readBuffer: () => archive.getBuffer(entry),
    };
    mod.files.push(safeFile);
    allFiles.push({ ...safeFile, cmid, moduleTitle: mod.title });
    totalFiles += 1;
  }

  return { courseTitle, courseIndexHtml, byCmid, allFiles, sampleEntries, totalFiles };
}

function normalizeMatchKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function stripFileExt(name: string): string {
  return name.replace(/(?:\.[a-z0-9]{1,6}){1,2}$/i, '');
}

/**
 * Locate a module inside a parsed Moodle course ZIP by `cmid`, `contextid`,
 * exact normalized title, 32-char truncated folder prefix (Moodle's SHORT_NAME_LENGTH),
 * or untruncated inner filename stem.
 */
export function findModuleInMoodleZip(
  zip: ParsedMoodleCourseZip | undefined,
  moduleId: number | string | undefined,
  moduleTitle?: string,
  expectedType?: string,
): MoodleZipModuleContent | null {
  if (!zip) return null;
  const numId = typeof moduleId === 'number' ? moduleId : moduleId ? Number(moduleId) : 0;
  if (Number.isInteger(numId) && numId > 0) {
    const direct = zip.byCmid.get(numId);
    if (direct) return direct;
  }
  if (moduleTitle) {
    const titleKey = normalizeMatchKey(moduleTitle);
    const allMods = Array.from(zip.byCmid.values());
    const matchesType = (m: MoodleZipModuleContent): boolean => {
      if (!expectedType) return true;
      const exp = expectedType.toLowerCase();
      const ft = m.folderType.toLowerCase();
      return ft === exp || (exp === 'resource' && ft === 'file');
    };
    const pool = allMods.filter(matchesType);
    const searchPool = pool.length > 0 ? pool : allMods;

    if (titleKey.length >= 3) {
      // 1. Exact normalized title match
      const exact = searchPool.filter((m) => normalizeMatchKey(m.title) === titleKey);
      if (exact.length === 1) return exact[0]!;

      // 2. Untruncated single-file stem match (disambiguates long titles truncated by Moodle at 32 chars!)
      const byFileStem = searchPool.filter((m) => {
        if (m.files.length !== 1) return false;
        const fKey = normalizeMatchKey(stripFileExt(m.files[0]!.filename));
        return fKey === titleKey || (fKey.length >= 12 && titleKey.length >= 12 && (fKey.includes(titleKey) || titleKey.includes(fKey)));
      });
      if (byFileStem.length === 1) return byFileStem[0]!;

      // 3. 32-char prefix match (Moodle's zipwriter::SHORT_NAME_LENGTH = 32 truncates folder names)
      const byPrefix = searchPool.filter((m) => {
        const mk = normalizeMatchKey(m.title);
        if (mk.length < 14 || titleKey.length < 14) return false;
        return titleKey.startsWith(mk) || mk.startsWith(titleKey);
      });
      if (byPrefix.length === 1) return byPrefix[0]!;
      // If multiple share the 32-char prefix, narrow by inner filename similarity
      if (byPrefix.length > 1) {
        const narrowed = byPrefix.filter((m) =>
          m.files.some((f) => {
            const fk = normalizeMatchKey(stripFileExt(f.filename));
            return fk === titleKey || fk.startsWith(titleKey) || titleKey.startsWith(fk);
          }),
        );
        if (narrowed.length === 1) return narrowed[0]!;
      }
    }
  }
  return null;
}

/**
 * Extract the external HTTP(S) target URL from a Moodle `URL_<Title>_.<id>/index.html` ZIP entry.
 */
export function extractUrlFromZipModule(mod: MoodleZipModuleContent | null, moodleOrigin: string): string | null {
  if (!mod?.indexHtml) return null;
  const $ = cheerio.load(mod.indexHtml);
  let externalUrl: string | null = null;
  $('a[href]').each((_, el) => {
    if (externalUrl) return;
    const href = ($(el).attr('href') || '').trim();
    if (!/^https?:\/\//i.test(href)) return;
    try {
      const parsed = new URL(href);
      if (parsed.origin !== moodleOrigin) {
        externalUrl = parsed.href;
      }
    } catch {
      // Ignore malformed href.
    }
  });
  return externalUrl;
}

/**
 * Find a matching file inside a parsed Moodle course ZIP using a 4-tier cascade:
 *  1. Exact module ID (`cmid` or `contextid` extracted from `/pluginfile.php/<ctx>/...`)
 *  2. Normalized activity title match (handles Moodle's `File_<Title>_.<contextid>` folders!)
 *  3. Exact filename / normalized stem+ext match inside the matched module
 *  4. Unique filename match across `zip.allFiles`
 */
export function findFileInMoodleZip(
  zip: ParsedMoodleCourseZip | undefined,
  moduleId: number | string | undefined,
  candidateFilenames: Array<string | undefined>,
  options?: { sourceUrl?: string; moduleTitle?: string; moduleType?: string },
): { filename: string; sizeBytes: number; readBuffer: () => Buffer } | null {
  if (!zip) return null;

  const normalizedTargets = candidateFilenames
    .filter((f): f is string => Boolean(f && f.trim()))
    .map((f) => path.posix.basename(f).toLowerCase());
  const normFileKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '');

  const matchInModule = (mod: MoodleZipModuleContent): { filename: string; sizeBytes: number; readBuffer: () => Buffer } | null => {
    if (mod.files.length === 0) return null;
    for (const target of normalizedTargets) {
      const exact = mod.files.find((f) => f.filename.toLowerCase() === target || f.relPath.toLowerCase() === target);
      if (exact) return exact;
    }
    for (const target of normalizedTargets) {
      const tk = normFileKey(target);
      const fuzzy = mod.files.find((f) => normFileKey(f.filename) === tk);
      if (fuzzy) return fuzzy;
    }
    // Single-file resource module (e.g. mod_resource always has 1 primary file)
    if (
      mod.files.length === 1 &&
      (mod.folderType.toLowerCase() === 'file' ||
        mod.folderType.toLowerCase() === 'resource' ||
        options?.moduleType === 'resource')
    ) {
      return mod.files[0]!;
    }
    return null;
  };

  // Tier 1: Direct cmid or pluginfile contextid match
  const ctxMatch = options?.sourceUrl?.match(/\/pluginfile\.php\/(\d+)\//i);
  const ctxId = ctxMatch?.[1] ? Number(ctxMatch[1]) : 0;
  const directMod =
    findModuleInMoodleZip(zip, moduleId, undefined, options?.moduleType) ??
    (ctxId > 0 ? zip.byCmid.get(ctxId) ?? null : null);
  if (directMod) {
    const hit = matchInModule(directMod);
    if (hit) return hit;
  }

  // Tier 2: Normalized module title match (crucial when Moodle names folders `File_<Title>_.<contextid>`)
  const titleMod = findModuleInMoodleZip(zip, undefined, options?.moduleTitle, options?.moduleType);
  if (titleMod) {
    const hit = matchInModule(titleMod);
    if (hit) return hit;
  }

  // Tier 3: Unique filename match across allFiles (only when unambiguous!)
  for (const target of normalizedTargets) {
    if (!target.includes('.')) continue; // Avoid ambiguous extensionless title matches across whole course
    const exactHits = zip.allFiles.filter((f) => f.filename.toLowerCase() === target);
    if (exactHits.length === 1) return exactHits[0]!;
  }

  return null;
}

export interface ParsedMoodleFolderZip {
  files: Array<{
    relPath: string;
    filename: string;
    sizeBytes: number;
    readBuffer: () => Buffer;
  }>;
}

/**
 * Parse a Moodle "Download folder" ZIP (`/mod/folder/download_folder.php?id=<cmid>`).
 * Entries live at the ZIP root or inside subfolders mirroring the Moodle folder tree.
 */
export function parseMoodleFolderZip(archive: ParsedZipArchive): ParsedMoodleFolderZip {
  const files: ParsedMoodleFolderZip['files'] = [];
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue;
    const filename = sanitizeSegment(path.posix.basename(entry.name), { isFile: true, fallback: 'file' });
    files.push({
      relPath: entry.name,
      filename,
      sizeBytes: entry.uncompressedSize,
      readBuffer: () => archive.getBuffer(entry),
    });
  }
  return { files };
}

/**
 * Find a matching file inside a parsed Moodle folder ZIP by exact filename, relative path,
 * or normalized alphanumeric stem+ext.
 */
export function findFileInFolderZip(
  zip: ParsedMoodleFolderZip | undefined,
  candidateFilenames: Array<string | undefined>,
): { filename: string; sizeBytes: number; readBuffer: () => Buffer } | null {
  if (!zip || zip.files.length === 0) return null;
  const targets = candidateFilenames
    .filter((f): f is string => Boolean(f && f.trim()))
    .map((f) => path.posix.basename(f).toLowerCase());

  for (const target of targets) {
    const exact = zip.files.find((f) => f.filename.toLowerCase() === target || f.relPath.toLowerCase().endsWith(`/${target}`));
    if (exact) return exact;
  }
  const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '');
  for (const target of targets) {
    const tk = normKey(target);
    const fuzzy = zip.files.find((f) => normKey(f.filename) === tk);
    if (fuzzy) return fuzzy;
  }
  return null;
}
