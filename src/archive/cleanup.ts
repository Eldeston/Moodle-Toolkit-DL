import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyMarkdownCleanup } from '../moodle/html.js';
import {
  AUDITS_DIRNAME,
  COURSE_AUDIT_FILENAME,
  MANIFEST_FILENAME,
  REQUEST_HISTORY_FILENAME,
  SETTINGS_FILENAME,
  SITE_CACHE_FILENAME,
  computeFormatSignature,
  getAuditsDir,
  getManifestPath,
  getRequestHistoryPath,
  getSettingsPath,
  getSiteCachePath,
  loadCourseAudit,
  loadManifest,
  saveCourseAudit,
  saveManifest,
} from './manifest.js';
import {
  applyVerbosityToStem,
  cleanHumanErrorNoise,
  fixGluedAcademicPrefixes,
  formatFolderSegment,
  formatLayeredFileName,
  getVerbosityProfile,
  isCodeOrDataExtension,
  resolveCleanupSettings,
  resolveCourseFolderName,
  resolveNamingSettings,
  trimStemAtWordBoundary,
} from './naming.js';
import { ROOT_INDEX_FILENAME, indexFileName, markdownRelativeLink } from './obsidian.js';
import { isPathInside, joinRelativePath, sanitizeSegment, toFsPath, toLongFsPath } from '../core/paths.js';
import { scanCourseFromRawHtml } from '../moodle/scanner.js';
import type { CleanupSettings, DuplicateGroupReport, NamingSettings, NamingVerbosity } from '../core/types.js';

export interface CleanupRiskItem {
  setting: keyof CleanupSettings | 'cleanHumanNoise' | 'verbosity' | 'shortenWeekLabels';
  label: string;
  effect: string;
}

/**
 * Return human-readable warnings describing every enabled opt-in formatting/cleanup option
 * so CLI and GUI clearly inform users about formatting changes and potential information loss.
 */
export function describeCleanupRisks(
  raw?: Partial<CleanupSettings>,
  rawNaming?: Partial<NamingSettings>,
): CleanupRiskItem[] {
  const c = resolveCleanupSettings(raw);
  const risks: CleanupRiskItem[] = [];
  if (rawNaming?.verbosity && rawNaming.verbosity !== 'full') {
    const descByLevel: Record<Exclude<NamingVerbosity, 'full'>, string> = {
      balanced: 'Strips redundant parent course/week prefixes from filenames and caps folder/file names at word boundaries (64/80 chars; protects code/data files).',
      compact: 'Uses course shortnames, abbreviates academic words (Intro, Lec, Assign, Wkshp), strips redundant parent prefixes, and caps segments (44/56 chars; protects code/data files).',
      minimal: 'Applies all Compact rules plus drops filler words and caps segments tightly (28/40 chars) for shortest Windows paths (full titles remain in Index.md; code/data files stay protected).',
    };
    risks.push({
      setting: 'verbosity',
      label: `Shorten naming schema (${rawNaming.verbosity})`,
      effect: descByLevel[rawNaming.verbosity],
    });
  }
  if (rawNaming?.shortenWeekLabels) {
    risks.push({
      setting: 'shortenWeekLabels',
      label: 'Shorten Week labels (Week XX -> WXX)',
      effect: 'Shortens "Week XX" and multi-week ranges ("Week 3 & Week 5", "Weeks 3, 4 & 5") into "WXX" / "W03 & W05" using your chosen separator (protects code/data files).',
    });
  }
  if (rawNaming?.cleanHumanNoise) {
    risks.push({
      setting: 'cleanHumanNoise',
      label: 'Clean copy-paste noise (filenames & folders)',
      effect: 'Renames files and folders by stripping "Copy of", "(1)", "_copy" tags and tidying colons/underscores on documents and folders (protects snake_case on code/data files like .ipynb, .py, .csv, .json, .zip).',
    });
  }
  if (c.cleanMarkdownBody) {
    risks.push({
      setting: 'cleanMarkdownBody',
      label: 'Clean Markdown formatting',
      effect: 'Rewrites non-breaking spaces (NBSP), trailing whitespace on blank lines, loose list spacing, and escaped numbered dots in .md files (preserves code blocks and 2-space line breaks).',
    });
  }
  if (c.cleanHeadingUnderscores) {
    risks.push({
      setting: 'cleanHeadingUnderscores',
      label: 'Clean underscores in # Headings',
      effect: 'Replaces "_" with spaces in Markdown # headings (skips code/data filenames and backticks, but may alter intentional snake_case headings).',
    });
  }
  if (c.cleanGluedPrefixes) {
    risks.push({
      setting: 'cleanGluedPrefixes',
      label: 'Space glued prefixes',
      effect: 'Renames folders, files, and headings matching academic prefixes like "Week 01What" -> "Week 01 What".',
    });
  }
  if (c.dedupeFiles) {
    risks.push({
      setting: 'dedupeFiles',
      label: 'Deduplicate identical non-code files',
      effect: 'Deletes later-section copies of byte-identical PDFs/slides/docs and links indexes to the earliest section (individual week folders will no longer be self-contained if copied alone; code/data files stay protected).',
    });
  }
  if (c.dedupeSectionLabels) {
    risks.push({
      setting: 'dedupeSectionLabels',
      label: 'Deduplicate Label/Forum copies',
      effect: 'Omits same-section Label notes that closely match a Forum post (>=90% word overlap); minor wording differences in a copy-pasted Label will not be saved separately.',
    });
  }
  return risks;
}

export interface OfflineCleanupOptions {
  cleanup?: Partial<CleanupSettings>;
  /** Optional naming settings (when cleanHumanNoise is enabled, also formats existing local filenames & folders offline). */
  naming?: Partial<NamingSettings>;
  /** Optional subset of course folder names inside outDir (defaults to all course folders). */
  courseFolders?: string[];
  /** Preview changes without modifying any file on disk. */
  dryRun?: boolean;
  /** Re-render existing Markdown files directly from `.audits/raw-html/` snapshots when present (default: true, 0 requests). */
  rerenderFromRawHtml?: boolean;
  useLongPaths?: boolean;
}

export interface OfflineCleanupSummary {
  outDir: string;
  dryRun: boolean;
  coursesScanned: number;
  markdownRerendered: number;
  markdownCleaned: number;
  renamed: number;
  deduplicated: number;
  bytesSaved: number;
  duplicateGroups: DuplicateGroupReport[];
  details: string[];
}

const SKIP_DIRS = new Set(['.obsidian', '.git', 'logs', 'node_modules']);
const GENERATED_NON_BINARY_EXTS = new Set(['.md', '.url', '.html', '.htm']);
const PROTECTED_META_FILENAMES = new Set([
  'Assessment Instructions.md',
  'Graded Feedback.md',
  'Description.md',
  'Lesson.md',
  'Workshop.md',
]);

function formatLocalNameOffline(
  rawName: string,
  options: {
    isFolder: boolean;
    ext?: string;
    cleanGluedPrefixes: boolean;
    cleanHumanNoise: boolean;
    shortenWeekLabels: boolean;
    separator?: string;
    verbosity: NamingVerbosity;
    parents?: { courseShortName?: string; sectionTitle?: string; subsectionTitle?: string };
  },
): string {
  const leadMatch = rawName.match(/^(\d{2,3}\s+)(.+)$/);
  const leadPrefix = leadMatch ? leadMatch[1]! : '';
  let body = leadMatch ? leadMatch[2]! : rawName;

  if (options.cleanGluedPrefixes && (options.isFolder || !isCodeOrDataExtension(options.ext))) {
    body = fixGluedAcademicPrefixes(body);
  }
  if (options.cleanHumanNoise) {
    body = cleanHumanErrorNoise(body, { isFolder: options.isFolder, ext: options.ext });
  }
  if (options.verbosity !== 'full' || options.shortenWeekLabels) {
    body = applyVerbosityToStem(body, options.verbosity, {
      isFolder: options.isFolder,
      ext: options.ext,
      separator: options.separator,
      shortenWeekLabels: options.shortenWeekLabels,
      parents: options.parents,
    });
    if (options.verbosity !== 'full') {
      const profile = getVerbosityProfile(options.verbosity);
      const maxBody = options.isFolder
        ? Math.max(12, profile.folderMaxLength - leadPrefix.length)
        : Math.max(12, profile.fileMaxLength - leadPrefix.length - (options.ext?.length ?? 0));
      if (options.isFolder || !isCodeOrDataExtension(options.ext)) {
        body = trimStemAtWordBoundary(body, maxBody);
      }
    }
  }
  return `${leadPrefix}${body}`;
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

interface WalkedFile {
  relPath: string; // POSIX relative to outDir
  absPath: string;
  name: string;
  size: number;
}

async function walkFiles(dirAbs: string, relDir: string, out: WalkedFile[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(toLongFsPath(dirAbs), { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
    const childAbs = path.join(dirAbs, ent.name);
    const childRel = joinRelativePath([relDir, ent.name]);
    if (ent.isDirectory()) {
      await walkFiles(childAbs, childRel, out);
    } else if (ent.isFile()) {
      try {
        const st = await fs.stat(toLongFsPath(childAbs));
        out.push({ relPath: childRel, absPath: childAbs, name: ent.name, size: st.size });
      } catch {
        // Ignore vanished file.
      }
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite relative Markdown link destinations inside an index file whenever a target path
 * changed (due to offline rename or deduplication), keeping Obsidian links valid.
 */
async function rewriteIndexLinks(
  outDir: string,
  indexRelPaths: string[],
  replacements: Array<{ oldRel: string; newRel: string; badge?: string }>,
  useLongPaths: boolean,
  dryRun: boolean,
): Promise<void> {
  if (replacements.length === 0 || dryRun) return;
  for (const idxRel of indexRelPaths) {
    const idxAbs = toFsPath(outDir, idxRel, useLongPaths);
    let content: string;
    try {
      content = await fs.readFile(idxAbs, 'utf8');
    } catch {
      continue;
    }
    const fromDir = path.posix.dirname(idxRel) === '.' ? '' : path.posix.dirname(idxRel);
    let updated = content;
    for (const rep of replacements) {
      const oldLink = markdownRelativeLink(fromDir, rep.oldRel);
      const newLink = markdownRelativeLink(fromDir, rep.newRel);
      if (oldLink === newLink) continue;
      if (rep.badge) {
        const lineRe = new RegExp(
          `(\\]\\()${escapeRegExp(oldLink)}(\\))(\\s*·\\s*\\*[^*\\n]+\\*)?(?:\\s*\\*\\((?:same file as|linked to) [^)]+\\)\\*)?`,
          'g',
        );
        updated = updated.replace(lineRe, `$1${newLink}$2$3 *(${rep.badge})*`);
      } else {
        const linkRe = new RegExp(`(\\]\\()${escapeRegExp(oldLink)}(\\))`, 'g');
        updated = updated.replace(linkRe, `$1${newLink}$2`);
      }
    }
    if (updated !== content) {
      await fs.writeFile(idxAbs, updated, 'utf8');
    }
  }
}

/**
 * Apply configured cleanup rules directly onto already-archived files in `outDir` (100% offline, 0 HTTP requests).
 * Supports Markdown body/heading cleanup, glued-prefix renames (updating index links + manifest/_audit.json),
 * and per-course duplicate detection + optional non-code file deduplication.
 */
export async function cleanExistingArchive(
  outDir: string,
  options: OfflineCleanupOptions = {},
): Promise<OfflineCleanupSummary> {
  const resolvedOut = path.resolve(outDir);
  const cleanup = resolveCleanupSettings(options.cleanup);
  const naming = options.naming ? resolveNamingSettings(options.naming) : undefined;
  const activeVerbosity: NamingVerbosity = naming?.verbosity ?? 'full';
  const shouldFormatNames = Boolean(
    naming || cleanup.cleanGluedPrefixes,
  );
  const dryRun = Boolean(options.dryRun);
  const useLongPaths = options.useLongPaths ?? process.platform === 'win32';

  const summary: OfflineCleanupSummary = {
    outDir: resolvedOut,
    dryRun,
    coursesScanned: 0,
    markdownRerendered: 0,
    markdownCleaned: 0,
    renamed: 0,
    deduplicated: 0,
    bytesSaved: 0,
    duplicateGroups: [],
    details: [],
  };

  let courseFolders: string[] = [];
  if (options.courseFolders && options.courseFolders.length > 0) {
    courseFolders = options.courseFolders.filter((f) => {
      const abs = path.resolve(resolvedOut, f);
      return isPathInside(resolvedOut, abs) && abs !== resolvedOut;
    });
  } else {
    try {
      const entries = await fs.readdir(resolvedOut, { withFileTypes: true });
      courseFolders = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return summary;
    }
  }

  const manifest = await loadManifest(resolvedOut, '');
  let manifestDirty = false;

  for (const initialCourseFolder of courseFolders) {
    let courseFolder = initialCourseFolder;
    let courseAbs = path.resolve(resolvedOut, courseFolder);
    if (!isPathInside(resolvedOut, courseAbs)) continue;
    summary.coursesScanned += 1;

    const audit = await loadCourseAudit(resolvedOut, courseFolder);
    let auditDirty = false;
    const renameOps: Array<{ oldRel: string; newRel: string }> = [];

    // Build lookup maps from _audit.json metadata so offline reformatting is lossless in BOTH directions
    // (e.g. full -> compact -> minimal -> back to full) with 0 Moodle HTTP requests.
    const auditByLocalPath = new Map<string, NonNullable<typeof audit>['items'][string]>();
    const sectionTitleBySeg = new Map<string, string>();
    const subsectionTitleByPath = new Map<string, string>();
    if (audit) {
      for (const entry of Object.values(audit.items)) {
        if (entry.duplicateOf) continue;
        auditByLocalPath.set(entry.localPath.toLowerCase(), entry);
        const parts = entry.localPath.split('/');
        if (parts.length >= 2 && entry.sectionTitle && !sectionTitleBySeg.has(parts[0]!.toLowerCase())) {
          sectionTitleBySeg.set(parts[0]!.toLowerCase(), entry.sectionTitle);
        }
        if (parts.length >= 3 && entry.subsectionTitle) {
          const subKey = `${parts[0]}/${parts[1]}`.toLowerCase();
          if (!subsectionTitleByPath.has(subKey)) subsectionTitleByPath.set(subKey, entry.subsectionTitle);
        }
      }
    }

    // 1. Offline filename & folder formatting (verbosity levels, naming settings, glued prefixes, copy-paste noise;
    //    files first, then directories bottom-up so child paths stay valid and index links stay intact).
    if (shouldFormatNames) {
      const prefix = `${courseFolder}/`;
      const renameDirRecursive = async (dirAbs: string, relDir: string, depth: number): Promise<void> => {
        let entries;
        try {
          entries = await fs.readdir(toLongFsPath(dirAbs, useLongPaths), { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name) || ent.name === COURSE_AUDIT_FILENAME) continue;
          const childAbs = path.join(dirAbs, ent.name);
          const childRel = joinRelativePath([relDir, ent.name]);
          const localChildRel = childRel.startsWith(prefix) ? childRel.slice(prefix.length) : childRel;
          if (ent.isDirectory()) {
            await renameDirRecursive(childAbs, childRel, depth + 1);
            let fixed = ent.name;
            const leadNumMatch = ent.name.match(/^(\d{2,3})\s+/);
            const parsedOrder = leadNumMatch ? Number(leadNumMatch[1]) : undefined;
            const origTitle =
              depth === 0
                ? sectionTitleBySeg.get(ent.name.toLowerCase())
                : depth === 1
                  ? subsectionTitleByPath.get(localChildRel.toLowerCase())
                  : undefined;

            if (naming && origTitle) {
              fixed = formatFolderSegment(origTitle, parsedOrder, naming, cleanup);
            } else if (cleanup.cleanGluedPrefixes || naming?.cleanHumanNoise || naming?.shortenWeekLabels || activeVerbosity !== 'full') {
              const formatted = formatLocalNameOffline(ent.name, {
                isFolder: true,
                cleanGluedPrefixes: cleanup.cleanGluedPrefixes,
                cleanHumanNoise: Boolean(naming?.cleanHumanNoise),
                shortenWeekLabels: Boolean(naming?.shortenWeekLabels),
                separator: naming?.separator,
                verbosity: activeVerbosity,
              });
              const maxFolderLen = getVerbosityProfile(activeVerbosity).folderMaxLength;
              fixed = sanitizeSegment(formatted, { maxLength: maxFolderLen, fallback: ent.name });
            }

            if (fixed !== ent.name) {
              const nextRel = joinRelativePath([relDir, fixed]);
              const nextAbs = toFsPath(resolvedOut, nextRel, useLongPaths);
              const exists = await fs.access(nextAbs).then(() => true).catch(() => false);
              if (!exists) {
                if (!dryRun) {
                  await moveFileSafe(childAbs, nextAbs);
                  // Also rename the folder's matching "<Old> Index.md" -> "<New> Index.md".
                  const dirFiles = await fs.readdir(nextAbs).catch(() => [] as string[]);
                  const oldIdxName = dirFiles.find((fn) => fn.endsWith(' Index.md'));
                  const newIdxName = indexFileName(fixed, activeVerbosity);
                  if (oldIdxName && oldIdxName !== newIdxName) {
                    const oldIdxAbs = toFsPath(resolvedOut, joinRelativePath([nextRel, oldIdxName]), useLongPaths);
                    const newIdxAbs = toFsPath(resolvedOut, joinRelativePath([nextRel, newIdxName]), useLongPaths);
                    await moveFileSafe(oldIdxAbs, newIdxAbs);
                    renameOps.push({
                      oldRel: joinRelativePath([childRel, oldIdxName]),
                      newRel: joinRelativePath([nextRel, newIdxName]),
                    });
                  }
                }
                renameOps.push({ oldRel: childRel, newRel: nextRel });
                summary.renamed += 1;
                summary.details.push(`Renamed folder: ${childRel} -> ${nextRel}`);
              }
            } else if (activeVerbosity !== 'full' || naming) {
              // Even if the folder itself didn't rename, ensure its "<Folder> Index.md" matches the active verbosity.
              const dirFiles = await fs.readdir(toLongFsPath(childAbs, useLongPaths)).catch(() => [] as string[]);
              const oldIdxName = dirFiles.find((fn) => fn.endsWith(' Index.md'));
              const newIdxName = indexFileName(ent.name, activeVerbosity);
              if (oldIdxName && oldIdxName !== newIdxName) {
                const oldIdxRel = joinRelativePath([childRel, oldIdxName]);
                const newIdxRel = joinRelativePath([childRel, newIdxName]);
                if (!dryRun) {
                  await moveFileSafe(
                    toFsPath(resolvedOut, oldIdxRel, useLongPaths),
                    toFsPath(resolvedOut, newIdxRel, useLongPaths),
                  );
                }
                renameOps.push({ oldRel: oldIdxRel, newRel: newIdxRel });
                summary.renamed += 1;
                summary.details.push(`Renamed index: ${oldIdxRel} -> ${newIdxRel}`);
              }
            }
          } else if (ent.isFile() && !ent.name.endsWith(' Index.md') && !PROTECTED_META_FILENAMES.has(ent.name)) {
            const ext = path.posix.extname(ent.name);
            const stem = ext ? ent.name.slice(0, -ext.length) : ent.name;
            const auditEntry = auditByLocalPath.get(localChildRel.toLowerCase());
            let fixedName = ent.name;

            if (naming && auditEntry && !auditEntry.isMetaFile) {
              fixedName = formatLayeredFileName(
                {
                  courseId: audit!.courseId,
                  courseName: audit!.courseName,
                  courseShortName: audit!.courseShortName,
                  sectionTitle: auditEntry.sectionTitle,
                  subsectionTitle: auditEntry.subsectionTitle,
                  orderIndex: auditEntry.orderIndex,
                  siteTitle: auditEntry.title,
                  originalFilename: auditEntry.originalFilename ?? ent.name,
                  ext: ext || undefined,
                  isMetaFile: auditEntry.isMetaFile,
                  moodleDate: auditEntry.moodleDate,
                },
                naming,
                cleanup,
              );
            } else if (cleanup.cleanGluedPrefixes || naming?.cleanHumanNoise || naming?.shortenWeekLabels || activeVerbosity !== 'full') {
              const fixedStem = formatLocalNameOffline(stem, {
                isFolder: false,
                ext,
                cleanGluedPrefixes: cleanup.cleanGluedPrefixes,
                cleanHumanNoise: Boolean(naming?.cleanHumanNoise),
                shortenWeekLabels: Boolean(naming?.shortenWeekLabels),
                separator: naming?.separator,
                verbosity: activeVerbosity,
                parents: {
                  courseShortName: audit?.courseShortName,
                  sectionTitle: auditEntry?.sectionTitle,
                  subsectionTitle: auditEntry?.subsectionTitle,
                },
              });
              if (fixedStem !== stem) {
                const maxFileLen = getVerbosityProfile(activeVerbosity).fileMaxLength;
                fixedName = sanitizeSegment(`${fixedStem}${ext}`, { isFile: true, maxLength: maxFileLen, fallback: ent.name });
              }
            }

            if (fixedName !== ent.name) {
              const nextRel = joinRelativePath([relDir, fixedName]);
              const nextAbs = toFsPath(resolvedOut, nextRel, useLongPaths);
              const exists = await fs.access(nextAbs).then(() => true).catch(() => false);
              if (!exists) {
                if (!dryRun) await moveFileSafe(childAbs, nextAbs);
                renameOps.push({ oldRel: childRel, newRel: nextRel });
                summary.renamed += 1;
                summary.details.push(`Renamed file: ${childRel} -> ${nextRel}`);
              }
            }
          }
        }
      };
      await renameDirRecursive(courseAbs, courseFolder, 0);

      // Reformat top-level course folder & its course index when audit metadata + naming are present.
      if (naming && audit) {
        const desiredCourseFolder = resolveCourseFolderName(
          audit.courseName,
          audit.courseShortName,
          naming,
          cleanup,
          courseFolder,
          audit.courseId,
        );
        if (desiredCourseFolder !== courseFolder) {
          const nextCourseAbs = toFsPath(resolvedOut, desiredCourseFolder, useLongPaths);
          const exists = await fs.access(nextCourseAbs).then(() => true).catch(() => false);
          if (!exists) {
            if (!dryRun) {
              await moveFileSafe(courseAbs, nextCourseAbs);
              const topFiles = await fs.readdir(nextCourseAbs).catch(() => [] as string[]);
              const oldCourseIdx = topFiles.find((fn) => fn.endsWith(' Index.md'));
              const newCourseIdx = indexFileName(desiredCourseFolder, activeVerbosity);
              if (oldCourseIdx && oldCourseIdx !== newCourseIdx) {
                await moveFileSafe(
                  toFsPath(resolvedOut, joinRelativePath([desiredCourseFolder, oldCourseIdx]), useLongPaths),
                  toFsPath(resolvedOut, joinRelativePath([desiredCourseFolder, newCourseIdx]), useLongPaths),
                );
                renameOps.push({
                  oldRel: joinRelativePath([courseFolder, oldCourseIdx]),
                  newRel: joinRelativePath([desiredCourseFolder, newCourseIdx]),
                });
              }
              audit.courseFolder = desiredCourseFolder;
              auditDirty = true;
            }
            renameOps.push({ oldRel: courseFolder, newRel: desiredCourseFolder });
            summary.renamed += 1;
            summary.details.push(`Renamed course folder: ${courseFolder} -> ${desiredCourseFolder}`);
            if (!dryRun) {
              courseFolder = desiredCourseFolder;
              courseAbs = path.resolve(resolvedOut, courseFolder);
            }
          }
        }
      }

      // Update manifest & audit entries for any renamed paths and sync formatSignature so next re-sync does 0 work.
      if (renameOps.length > 0 && !dryRun) {
        const remapPath = (rel: string): string => {
          let cur = rel;
          for (const op of renameOps) {
            if (cur === op.oldRel) {
              cur = op.newRel;
            } else if (cur.startsWith(`${op.oldRel}/`)) {
              cur = `${op.newRel}${cur.slice(op.oldRel.length)}`;
            }
          }
          return cur;
        };
        for (const entry of Object.values(manifest.entries)) {
          const nextRel = remapPath(entry.relativePath);
          if (nextRel !== entry.relativePath) {
            entry.relativePath = nextRel;
            entry.savedPath = path.resolve(resolvedOut, ...nextRel.split('/'));
            manifestDirty = true;
          }
          if (entry.duplicateOf) {
            const nextDup = remapPath(entry.duplicateOf);
            if (nextDup !== entry.duplicateOf) {
              entry.duplicateOf = nextDup;
              manifestDirty = true;
            }
          }
        }
        if (audit) {
          const oldPrefix = `${initialCourseFolder}/`;
          const newPrefix = `${courseFolder}/`;
          for (const item of Object.values(audit.items)) {
            const fullRel = joinRelativePath([initialCourseFolder, item.localPath]);
            const nextFull = remapPath(fullRel);
            if (nextFull !== fullRel) {
              const stripped = nextFull.startsWith(newPrefix)
                ? nextFull.slice(newPrefix.length)
                : nextFull.startsWith(oldPrefix)
                  ? nextFull.slice(oldPrefix.length)
                  : nextFull;
              item.localPath = stripped;
              auditDirty = true;
            }
            if (item.duplicateOf) {
              const nextDup = remapPath(item.duplicateOf);
              if (nextDup !== item.duplicateOf) {
                item.duplicateOf = nextDup;
                auditDirty = true;
              }
            }
          }
        }
      }
      if (naming && audit && !dryRun) {
        const nextSig = computeFormatSignature(naming, audit.linkFormat ?? 'url', cleanup);
        if (audit.formatSignature !== nextSig) {
          audit.naming = naming;
          audit.formatSignature = nextSig;
          auditDirty = true;
        }
        if (manifest.formatSignature !== nextSig) {
          manifest.formatSignature = nextSig;
          manifestDirty = true;
        }
      }
    }

    // Collect all current files in this course folder after renames.
    const files: WalkedFile[] = [];
    await walkFiles(courseAbs, courseFolder, files);

    // Collect index files for link rewriting (course/section indexes + root index).
    const indexRels = files.filter((f) => f.name.endsWith(' Index.md')).map((f) => f.relPath);
    const rootIdxAbs = toFsPath(resolvedOut, ROOT_INDEX_FILENAME, useLongPaths);
    if (await fs.access(rootIdxAbs).then(() => true).catch(() => false)) {
      indexRels.push(ROOT_INDEX_FILENAME);
    }

    if (renameOps.length > 0 && !dryRun) {
      // Rewrite both direct cross-folder links and intra-folder links whose ancestor directories also renamed
      // (e.g. course folder + section folder + file inside all renamed in one pass).
      const remapDirChain = (dirPath: string): string => {
        let cur = dirPath;
        for (const op of renameOps) {
          if (op.oldRel.endsWith(' Index.md')) continue;
          if (cur === op.oldRel) {
            cur = op.newRel;
          } else if (cur.startsWith(`${op.oldRel}/`)) {
            cur = `${op.newRel}${cur.slice(op.oldRel.length)}`;
          }
        }
        return cur;
      };
      const expandedOps = [...renameOps];
      for (const op of renameOps) {
        const oldDir = path.posix.dirname(op.oldRel);
        const newDir = path.posix.dirname(op.newRel);
        const shiftedOldDir = remapDirChain(oldDir);
        const shiftedNewDir = remapDirChain(newDir);
        if (shiftedOldDir !== oldDir || shiftedNewDir !== newDir) {
          expandedOps.push({
            oldRel: joinRelativePath([shiftedOldDir === '.' ? '' : shiftedOldDir, path.posix.basename(op.oldRel)]),
            newRel: joinRelativePath([shiftedNewDir === '.' ? '' : shiftedNewDir, path.posix.basename(op.newRel)]),
          });
        }
      }
      await rewriteIndexLinks(resolvedOut, indexRels, expandedOps, useLongPaths, dryRun);
    }

    // 1.5. Offline re-render of Markdown files directly from `.audits/raw-html/course-<id>/` (0 Moodle requests).
    const rerenderedPaths = new Set<string>();
    if (options.rerenderFromRawHtml !== false) {
      let resolvedCourseId = audit?.courseId;
      if (!resolvedCourseId) {
        const prefix = `${courseFolder}/`;
        for (const entry of Object.values(manifest.entries)) {
          if (entry.relativePath.startsWith(prefix) && entry.courseId) {
            resolvedCourseId = entry.courseId;
            break;
          }
        }
      }
      if (resolvedCourseId) {
        const baseUrl = manifest.baseUrl || 'https://moodle.local';
        const replayScan = await scanCourseFromRawHtml(
          resolvedOut,
          {
            id: resolvedCourseId,
            fullname: audit?.courseName || courseFolder,
            shortname: audit?.courseShortName,
            viewUrl: `${baseUrl.replace(/\/+$/, '')}/course/view.php?id=${resolvedCourseId}`,
          },
          baseUrl,
          {
            naming: naming ?? audit?.naming,
            cleanup,
            linkFormat: audit?.linkFormat ?? 'url',
          },
        ).catch(() => null);

        if (replayScan) {
          const fileByRel = new Map(files.map((f) => [f.relPath, f]));
          for (const item of replayScan.items) {
            if ((item.kind !== 'markdown' && item.kind !== 'html') || !item.content) continue;
            const manifestEntry = manifest.entries[item.key];
            const candidateRel =
              manifestEntry && manifestEntry.relativePath.startsWith(`${courseFolder}/`)
                ? manifestEntry.relativePath
                : joinRelativePath([courseFolder, item.relativePath]);
            const targetFile = fileByRel.get(candidateRel);
            if (!targetFile) continue;

            const freshContent = item.kind === 'markdown' ? applyMarkdownCleanup(item.content, cleanup) : item.content;
            let currentRaw: string;
            try {
              currentRaw = await fs.readFile(targetFile.absPath, 'utf8');
            } catch {
              continue;
            }
            rerenderedPaths.add(targetFile.relPath);
            if (freshContent !== currentRaw) {
              summary.markdownRerendered += 1;
              summary.details.push(`Re-rendered from raw HTML: ${targetFile.relPath}`);
              if (!dryRun) {
                await fs.writeFile(targetFile.absPath, freshContent, 'utf8');
                const newBytes = Buffer.byteLength(freshContent, 'utf8');
                targetFile.size = newBytes;
                if (manifestEntry) {
                  manifestEntry.sizeBytes = newBytes;
                  if (item.contentHash) manifestEntry.contentHash = item.contentHash;
                  if (item.moodleDate && !manifestEntry.moodleDate) manifestEntry.moodleDate = item.moodleDate;
                  manifestDirty = true;
                }
                if (audit?.items[item.key]) {
                  audit.items[item.key]!.sizeBytes = newBytes;
                  if (item.contentHash) audit.items[item.key]!.contentHash = item.contentHash;
                  if (item.moodleDate && !audit.items[item.key]!.moodleDate) {
                    audit.items[item.key]!.moodleDate = item.moodleDate;
                  }
                  auditDirty = true;
                }
              }
            }
          }
        }
      }
    }

    // 2. Markdown body / heading / glued-prefix text cleanup on existing .md files.
    if (cleanup.cleanMarkdownBody || cleanup.cleanHeadingUnderscores || cleanup.cleanGluedPrefixes) {
      for (const f of files) {
        if (!f.name.toLowerCase().endsWith('.md') || rerenderedPaths.has(f.relPath)) continue;
        let raw: string;
        try {
          raw = await fs.readFile(f.absPath, 'utf8');
        } catch {
          continue;
        }
        const cleaned = applyMarkdownCleanup(raw, cleanup);
        if (cleaned !== raw) {
          summary.markdownCleaned += 1;
          if (!dryRun) {
            await fs.writeFile(f.absPath, cleaned, 'utf8');
            const newBytes = Buffer.byteLength(cleaned, 'utf8');
            for (const entry of Object.values(manifest.entries)) {
              if (entry.relativePath === f.relPath) {
                entry.sizeBytes = newBytes;
                manifestDirty = true;
              }
            }
          }
        }
      }
    }

    // 3. Per-course duplicate scan (and opt-in non-code file deduplication).
    if (cleanup.markDuplicates || cleanup.dedupeFiles) {
      const contentFiles = files.filter(
        (f) => f.size > 0 && f.name !== COURSE_AUDIT_FILENAME && !f.name.endsWith(' Index.md'),
      );
      const bySize = new Map<number, WalkedFile[]>();
      for (const f of contentFiles) {
        const arr = bySize.get(f.size) ?? [];
        arr.push(f);
        bySize.set(f.size, arr);
      }

      const dedupeLinkRewrites: Array<{ oldRel: string; newRel: string; badge: string }> = [];
      const courseAuditDuplicates: NonNullable<NonNullable<typeof audit>['duplicates']> = [];
      const manifestByRel = new Map<string, (typeof manifest.entries)[string]>();
      for (const entry of Object.values(manifest.entries)) {
        manifestByRel.set(entry.relativePath, entry);
      }

      for (const bucket of bySize.values()) {
        if (bucket.length < 2) continue;
        const byHash = new Map<string, WalkedFile[]>();
        for (const f of bucket) {
          try {
            const cached = manifestByRel.get(f.relPath);
            const hash = cached?.fileSha1 && cached.sizeBytes === f.size ? cached.fileSha1 : await sha1File(f.absPath);
            if (cached && cached.fileSha1 !== hash) {
              cached.fileSha1 = hash;
              manifestDirty = true;
            }
            const grp = byHash.get(hash) ?? [];
            grp.push(f);
            byHash.set(hash, grp);
          } catch {
            // Skip unreadable file.
          }
        }

        for (const [hash, group] of byHash.entries()) {
          if (group.length < 2) continue;
          // Deterministic canonical pick: earliest section folder -> shallower path -> lexicographical path.
          group.sort((a, b) => {
            const aParts = a.relPath.split('/');
            const bParts = b.relPath.split('/');
            const aSec = aParts[1] ?? '';
            const bSec = bParts[1] ?? '';
            if (aSec !== bSec) return aSec.localeCompare(bSec, undefined, { numeric: true });
            if (aParts.length !== bParts.length) return aParts.length - bParts.length;
            return a.relPath.localeCompare(b.relPath);
          });

          const canonical = group[0]!;
          const canonParts = canonical.relPath.split('/');
          const canonSec = canonParts[1] ?? '';
          const dupPaths: string[] = [];
          let dedupedAny = false;

          for (const dup of group.slice(1)) {
            dupPaths.push(dup.relPath);
            const ext = path.posix.extname(dup.relPath).toLowerCase();
            const isBinaryDoc = !isCodeOrDataExtension(ext) && !GENERATED_NON_BINARY_EXTS.has(ext);
            const dupSec = dup.relPath.split('/')[1] ?? '';
            const locLabel = canonSec && canonSec !== dupSec ? canonSec : path.posix.basename(canonical.relPath);

            if (cleanup.dedupeFiles && isBinaryDoc) {
              dedupedAny = true;
              summary.deduplicated += 1;
              summary.bytesSaved += dup.size;
              dedupeLinkRewrites.push({
                oldRel: dup.relPath,
                newRel: canonical.relPath,
                badge: `linked to ${locLabel}`,
              });
              if (!dryRun) {
                await fs.rm(dup.absPath, { force: true }).catch(() => undefined);
                for (const entry of Object.values(manifest.entries)) {
                  if (entry.relativePath === dup.relPath) {
                    entry.duplicateOf = canonical.relPath;
                    entry.fileSha1 = hash;
                    manifestDirty = true;
                  }
                }
                if (audit) {
                  const prefix = `${courseFolder}/`;
                  const localDup = dup.relPath.startsWith(prefix) ? dup.relPath.slice(prefix.length) : dup.relPath;
                  for (const item of Object.values(audit.items)) {
                    if (item.localPath === localDup) {
                      item.duplicateOf = canonical.relPath;
                      item.fileSha1 = hash;
                      auditDirty = true;
                    }
                  }
                }
              }
            }
          }

          summary.duplicateGroups.push({
            courseName: courseFolder,
            kept: canonical.relPath,
            duplicates: dupPaths,
            action: dedupedAny ? 'deduplicated' : 'marked',
          });
          courseAuditDuplicates.push({
            kept: canonical.relPath,
            duplicates: dupPaths,
            sha1: hash,
            action: dedupedAny ? 'deduplicated' : 'marked',
          });
        }
      }

      if (audit && !dryRun) {
        // Merge previously deduplicated audit entries so metadata stays complete across offline runs.
        const prevByCanon = new Map<string, { dups: string[]; sha1?: string }>();
        for (const item of Object.values(audit.items)) {
          if (!item.duplicateOf) continue;
          const fullRel = joinRelativePath([courseFolder, item.localPath]);
          const rec = prevByCanon.get(item.duplicateOf) ?? { dups: [], sha1: item.fileSha1 };
          if (!rec.dups.includes(fullRel)) rec.dups.push(fullRel);
          if (!rec.sha1 && item.fileSha1) rec.sha1 = item.fileSha1;
          prevByCanon.set(item.duplicateOf, rec);
        }
        for (const [kept, rec] of prevByCanon.entries()) {
          const existingGrp = courseAuditDuplicates.find((g) => g.kept === kept);
          if (existingGrp) {
            for (const d of rec.dups) if (!existingGrp.duplicates.includes(d)) existingGrp.duplicates.push(d);
            if (!existingGrp.sha1 && rec.sha1) existingGrp.sha1 = rec.sha1;
          } else {
            courseAuditDuplicates.push({ kept, duplicates: rec.dups, sha1: rec.sha1, action: 'deduplicated' });
          }
        }
        if (courseAuditDuplicates.length > 0) {
          audit.duplicates = courseAuditDuplicates;
          auditDirty = true;
        }
      }

      if (dedupeLinkRewrites.length > 0 && !dryRun) {
        await rewriteIndexLinks(resolvedOut, indexRels, dedupeLinkRewrites, useLongPaths, dryRun);
      }
    }

    if (audit && auditDirty && !dryRun) {
      await saveCourseAudit(resolvedOut, courseFolder, audit);
    }
  }

  if (manifestDirty && !dryRun) {
    await saveManifest(resolvedOut, manifest);
  }

  return summary;
}

export interface PurgeArchiveOptions {
  /** Optional list of specific course folder names to purge; omits all course folders when unset. */
  courseFolders?: string[];
}

export interface PurgeArchiveSummary {
  outDir: string;
  coursesRemoved: string[];
  removedManifest: boolean;
  removedRootIndex: boolean;
  /** Optimization/config metadata files intentionally preserved on disk. */
  preservedFiles: string[];
}

const PRESERVED_OPTIMIZATION_FILES = [
  SITE_CACHE_FILENAME,
  REQUEST_HISTORY_FILENAME,
  SETTINGS_FILENAME,
] as const;

/**
 * Purge pulled course folders (including their per-course `_audit.json`), root `Moodle Archive Index.md`,
 * and `.moodle-archiver-manifest.json` from `outDir`, while strictly preserving request-optimization
 * and preference metadata (`.moodle-archiver-site-cache.json`, `.moodle-archiver-requests.json`,
 * `.moodle-archiver-settings.json`) and any `.obsidian/` vault settings.
 */
export async function purgeArchivedCourses(
  outDir: string,
  options: PurgeArchiveOptions = {},
): Promise<PurgeArchiveSummary> {
  const resolvedOut = path.resolve(outDir);
  const summary: PurgeArchiveSummary = {
    outDir: resolvedOut,
    coursesRemoved: [],
    removedManifest: false,
    removedRootIndex: false,
    preservedFiles: [],
  };

  let entries;
  try {
    entries = await fs.readdir(resolvedOut, { withFileTypes: true });
  } catch {
    return summary;
  }

  const targetFolders =
    options.courseFolders && options.courseFolders.length > 0
      ? options.courseFolders.filter((name) => {
          const abs = path.resolve(resolvedOut, name);
          return isPathInside(resolvedOut, abs) && abs !== resolvedOut && !name.startsWith('.') && !SKIP_DIRS.has(name);
        })
      : entries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));

  for (const folder of targetFolders) {
    const abs = path.resolve(resolvedOut, folder);
    if (!isPathInside(resolvedOut, abs) || abs === resolvedOut) continue;
    await fs.rm(toLongFsPath(abs), { recursive: true, force: true });
    summary.coursesRemoved.push(folder);
  }

  const purgingAll = !options.courseFolders || options.courseFolders.length === 0;
  if (purgingAll) {
    const manifestAbs = getManifestPath(resolvedOut);
    if (await fs.access(manifestAbs).then(() => true).catch(() => false)) {
      await fs.rm(manifestAbs, { force: true });
      summary.removedManifest = true;
    }
    const legacyManifestAbs = toLongFsPath(path.join(resolvedOut, MANIFEST_FILENAME));
    if (await fs.access(legacyManifestAbs).then(() => true).catch(() => false)) {
      await fs.rm(legacyManifestAbs, { force: true });
      summary.removedManifest = true;
    }
    // Remove per-course audits & raw HTML snapshots inside .audits/, while preserving site-cache/requests/settings.
    const auditsCoursesDir = toLongFsPath(path.join(resolvedOut, AUDITS_DIRNAME, 'courses'));
    await fs.rm(auditsCoursesDir, { recursive: true, force: true }).catch(() => undefined);
    const auditsRawDir = toLongFsPath(path.join(resolvedOut, AUDITS_DIRNAME, 'raw-html'));
    await fs.rm(auditsRawDir, { recursive: true, force: true }).catch(() => undefined);

    const rootIdxAbs = toLongFsPath(path.join(resolvedOut, ROOT_INDEX_FILENAME));
    if (await fs.access(rootIdxAbs).then(() => true).catch(() => false)) {
      await fs.rm(rootIdxAbs, { force: true });
      summary.removedRootIndex = true;
    }
  }

  const preservedChecks: Array<{ label: string; primary: string; legacy: string }> = [
    { label: SITE_CACHE_FILENAME, primary: getSiteCachePath(resolvedOut), legacy: toLongFsPath(path.join(resolvedOut, SITE_CACHE_FILENAME)) },
    { label: REQUEST_HISTORY_FILENAME, primary: getRequestHistoryPath(resolvedOut), legacy: toLongFsPath(path.join(resolvedOut, REQUEST_HISTORY_FILENAME)) },
    { label: SETTINGS_FILENAME, primary: getSettingsPath(resolvedOut), legacy: toLongFsPath(path.join(resolvedOut, SETTINGS_FILENAME)) },
  ];
  for (const keep of preservedChecks) {
    const hasPrimary = await fs.access(keep.primary).then(() => true).catch(() => false);
    const hasLegacy = !hasPrimary && (await fs.access(keep.legacy).then(() => true).catch(() => false));
    if (hasPrimary || hasLegacy) {
      summary.preservedFiles.push(keep.label);
    }
  }

  return summary;
}
