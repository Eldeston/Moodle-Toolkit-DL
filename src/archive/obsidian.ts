import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanHeadingTitle, formatMoodleDateShort, htmlToMarkdown } from '../moodle/html.js';
import {
  fixGluedAcademicPrefixes,
  getVerbosityProfile,
  resolveCleanupSettings,
  resolveCourseFolderName,
  resolveNamingSettings,
  trimStemAtWordBoundary,
} from './naming.js';
import { joinRelativePath, sanitizeSegment, toFsPath } from '../core/paths.js';
import type { ArchiveItem, CleanupSettings, CourseScanResult, CourseSectionNode, NamingSettings, NamingVerbosity } from '../core/types.js';

/** Legacy fixed index name (pre-v1.0.3); removed automatically when a named index is written. */
export const LEGACY_INDEX_FILENAME = '_Index.md';
/** Legacy standalone section summary file (pre-v1.0.7); now merged into `<Section> Index.md`. */
export const LEGACY_SECTION_SUMMARY_FILENAME = '_Section Summary.md';
/** Legacy standalone course summary file (pre-v1.0.8); now merged into `<Course> Index.md`. */
export const LEGACY_COURSE_SUMMARY_FILENAME = '_Course Summary.md';
/** Root vault index (no single course to name it after). */
export const ROOT_INDEX_FILENAME = 'Moodle Archive Index.md';

/**
 * Build a descriptive index filename from its folder label, e.g.
 * "AI Systems" -> "AI Systems Index.md", "01 Week 1" -> "01 Week 1 Index.md".
 * Respects verbosity label length caps so index filenames stay concise on deep paths.
 */
export function indexFileName(folderLabel: string, verbosity: NamingVerbosity = 'full'): string {
  const maxLen = getVerbosityProfile(verbosity).indexLabelMaxLength;
  const trimmed = verbosity !== 'full' ? trimStemAtWordBoundary(folderLabel, maxLen) : folderLabel;
  const label = sanitizeSegment(trimmed, { maxLength: maxLen, fallback: 'Course' });
  return `${label} Index.md`;
}

/**
 * Encode a POSIX relative path for standard GitHub Flavored Markdown & Obsidian links
 * (never uses [[wikilinks]]).
 *
 * Uses `encodeURI` (not `encodeURIComponent`) + `%28`/`%29` for parentheses so that:
 *  - Spaces become `%20` and parentheses never terminate Markdown link destinations early
 *  - `&`, `,`, `+`, `'`, `!` stay literal, because Obsidian's link resolver runs `decodeURI()`
 *    (which does NOT decode `%26` or `%2C` — causing Obsidian Graph View to orphan files with `&` or `,`).
 */
export function encodeMarkdownPath(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) => encodeURI(seg).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/#/g, '%23'))
    .join('/');
}

/**
 * Compute an encoded relative Markdown link from fromDir (POSIX relative to outDir)
 * to targetPath (POSIX relative to outDir).
 */
export function markdownRelativeLink(fromDir: string, targetPath: string): string {
  const rel = path.posix.relative(fromDir || '.', targetPath);
  return encodeMarkdownPath(rel || targetPath);
}

interface AssessmentRow {
  courseName: string;
  courseFolder: string;
  title: string;
  submitted: boolean | null;
  submissionStatus: string;
  grade: string;
  dueText: string;
  openedText: string;
  instructionsPath?: string;
  feedbackPath?: string;
}

const MONTH_ABBR: Record<string, string> = {
  january: 'Jan', february: 'Feb', march: 'Mar', april: 'Apr',
  may: 'May', june: 'Jun', july: 'Jul', august: 'Aug',
  september: 'Sep', october: 'Oct', november: 'Nov', december: 'Dec',
};

/** Shorten verbose Moodle dates like "Tuesday, 10 November 2026, 2:59 PM" -> "10 Nov 2026, 2:59 PM". */
export function formatCompactDate(raw: string): string {
  return raw
    .replace(/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+/i, '')
    .replace(
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/gi,
      (m) => MONTH_ABBR[m.toLowerCase()] ?? m,
    )
    .replace(/,\s*12:00\s*AM\b/i, '')
    .trim();
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Render a clean, compact 5-column Markdown assessment table (no verbose "Time remaining" clutter).
 */
function renderAssessmentTable(rows: AssessmentRow[], fromDir: string): string {
  if (rows.length === 0) return '';
  const header = '| Assessment | Due | Status | Grade | Files |';
  const sep = '| --- | --- | --- | --- | --- |';
  const lines = rows.map((r) => {
    const dueCell = r.dueText || (r.openedText ? `Opens ${r.openedText}` : '—');
    const subText = r.submitted === true ? 'Submitted' : r.submitted === false ? 'Not submitted' : r.submissionStatus || '—';
    const links: string[] = [];
    if (r.instructionsPath) links.push(`[Instructions](${markdownRelativeLink(fromDir, r.instructionsPath)})`);
    if (r.feedbackPath) links.push(`[Feedback](${markdownRelativeLink(fromDir, r.feedbackPath)})`);
    return `| ${escapeCell(r.title)} | ${escapeCell(dueCell)} | ${escapeCell(subText)} | ${escapeCell(r.grade || '—')} | ${links.join(' · ') || '—'} |`;
  });
  return [header, sep, ...lines].join('\n');
}

function collectAssessments(
  scan: CourseScanResult,
  courseFolder: string,
  actualPaths: Map<string, string>,
): AssessmentRow[] {
  const byModule = new Map<string, AssessmentRow>();
  for (const item of scan.items) {
    if (item.moduleType !== 'assign' || !item.moduleId) continue;
    const key = `${scan.course.id}:${item.moduleId}`;
    let row = byModule.get(key);
    if (!row) {
      row = {
        courseName: scan.course.fullname,
        courseFolder,
        title: item.title.replace(/\s+—\s+(?:Instructions|Graded Feedback)$/, ''),
        submitted: null,
        submissionStatus: '',
        grade: '',
        dueText: '',
        openedText: '',
      };
      byModule.set(key, row);
    }
    const resolved = actualPaths.get(item.key) ?? joinRelativePath([courseFolder, item.relativePath]);
    if (item.key.includes(':assign-instructions:')) {
      row.instructionsPath = resolved;
    } else if (item.key.includes(':assign-feedback:')) {
      row.feedbackPath = resolved;
    }
    if (item.assessmentMeta) {
      if (item.assessmentMeta.submitted !== null) row.submitted = item.assessmentMeta.submitted;
      if (item.assessmentMeta.submissionStatus) row.submissionStatus = item.assessmentMeta.submissionStatus;
      if (item.assessmentMeta.grade) row.grade = item.assessmentMeta.grade;
      for (const d of item.assessmentMeta.deadlines) {
        const lower = d.label.toLowerCase();
        if ((lower === 'due' || lower.includes('due date') || lower.includes('cut-off')) && !row.dueText) {
          row.dueText = formatCompactDate(d.value);
        } else if ((lower.startsWith('open') || lower.includes('available')) && !row.openedText) {
          row.openedText = formatCompactDate(d.value);
        }
      }
    }
  }
  return Array.from(byModule.values());
}

function formatIndexHeading(rawTitle: string, cleanup: CleanupSettings): string {
  let t = rawTitle;
  if (cleanup.cleanGluedPrefixes) t = fixGluedAcademicPrefixes(t);
  if (cleanup.cleanHeadingUnderscores) t = cleanHeadingTitle(t);
  return t;
}

/** Group section items into clear, scannable categories instead of one flat list. */
function renderGroupedSectionItems(
  secItems: ArchiveItem[],
  courseFolder: string,
  fromDir: string,
  actualPaths: Map<string, string>,
  duplicateNotes?: Map<string, string>,
  itemDates?: Map<string, string>,
): string[] {
  const groups: Array<{ heading: string; items: ArchiveItem[] }> = [
    { heading: 'Assessments', items: [] },
    { heading: 'Files & Slides', items: [] },
    { heading: 'Pages, Books & Notes', items: [] },
    { heading: 'Forums & Discussions', items: [] },
    { heading: 'External Links', items: [] },
    { heading: 'Other Resources', items: [] },
  ];

  for (const item of secItems) {
    if (item.moduleType === 'assign' || item.moduleType === 'quiz' || item.moduleType === 'workshop') {
      groups[0]!.items.push(item);
    } else if (item.moduleType === 'resource' || item.moduleType === 'folder') {
      groups[1]!.items.push(item);
    } else if (item.moduleType === 'page' || item.moduleType === 'book' || item.moduleType === 'label' || item.moduleType === 'lesson') {
      groups[2]!.items.push(item);
    } else if (item.moduleType === 'forum') {
      groups[3]!.items.push(item);
    } else if (item.moduleType === 'url' || item.moduleType === 'description_link') {
      groups[4]!.items.push(item);
    } else {
      groups[5]!.items.push(item);
    }
  }

  const blocks: string[] = [];
  for (const g of groups) {
    if (g.items.length === 0) continue;
    const lines = g.items.map((item) => {
      const target = actualPaths.get(item.key) ?? joinRelativePath([courseFolder, item.relativePath]);
      const dateStr = formatMoodleDateShort(itemDates?.get(item.key) ?? item.moodleDate);
      const note = duplicateNotes?.get(item.key);
      let line = `- [${item.title}](${markdownRelativeLink(fromDir, target)})`;
      if (dateStr) line += ` · *${dateStr}*`;
      if (note) line += ` *(${note})*`;
      return line;
    });
    blocks.push(`### ${g.heading}\n\n${lines.join('\n')}`);
  }
  return blocks;
}

function sectionMoodleUrl(scan: CourseScanResult, sec: CourseSectionNode, baseUrl: string): string {
  if (sec.viewUrl) return sec.viewUrl;
  const courseUrl = scan.course.viewUrl || `${baseUrl}/course/view.php?id=${scan.course.id}`;
  return `${courseUrl}#section-${sec.number}`;
}

export interface GeneratedIndexFile {
  /** POSIX path relative to outDir (e.g. "Moodle Archive Index.md" or "Course/01 Week 1/01 Week 1 Index.md"). */
  relPath: string;
  content: string;
  /** True for section and subsection index files (used to clean up legacy `_Section Summary.md`). */
  isSection?: boolean;
  /** True for course index files (used to clean up legacy `_Course Summary.md`). */
  isCourse?: boolean;
}

export interface BuildIndexesOptions {
  naming?: Partial<NamingSettings>;
  cleanup?: Partial<CleanupSettings>;
  /** Optional per-item read-only note (e.g. "same file as 05 Week 03" or "linked to 05 Week 03"). */
  duplicateNotes?: Map<string, string>;
  /** Optional per-item Moodle creation/upload/modified date (ISO or raw string). */
  itemDates?: Map<string, string>;
}

/**
 * Pure generator for clean, scannable Obsidian-ready standard GFM index files:
 *  - Root `<outDir>/Moodle Archive Index.md` (courses table + Moodle links + per-course assessment tables)
 *  - Course `<Course>/<Course> Index.md` (nav + summary/note + compact deadlines + sections table + collapsible item tree)
 *  - Section & subsection `<.../<Section> Index.md>` (breadcrumbs + Moodle link + summary/note + grouped contents)
 */
export function buildObsidianIndexes(
  scans: CourseScanResult[],
  baseUrl: string,
  actualPaths: Map<string, string> = new Map(),
  options: BuildIndexesOptions = {},
): GeneratedIndexFile[] {
  const naming = resolveNamingSettings(options.naming);
  const cleanup = resolveCleanupSettings(options.cleanup);
  const duplicateNotes = options.duplicateNotes;
  const itemDates = options.itemDates;
  const outputs: GeneratedIndexFile[] = [];
  const assessmentsByCourse: Array<{ courseName: string; courseIndexRel: string; rows: AssessmentRow[] }> = [];
  const courseTableRows: string[] = [];

  for (const scan of scans) {
    const courseDisplayTitle = formatIndexHeading(scan.course.fullname, cleanup);
    const courseFolder = resolveCourseFolderName(
      scan.course.fullname,
      scan.course.shortname,
      naming,
      cleanup,
      `course-${scan.course.id}`,
      scan.course.id,
    );
    const courseIndexRel = joinRelativePath([courseFolder, indexFileName(courseFolder, naming.verbosity)]);
    const courseMoodleUrl = scan.course.viewUrl || `${baseUrl}/course/view.php?id=${scan.course.id}`;
    const courseAssessments = collectAssessments(scan, courseFolder, actualPaths);
    if (courseAssessments.length > 0) {
      assessmentsByCourse.push({ courseName: courseDisplayTitle, courseIndexRel, rows: courseAssessments });
    }

    const topSections = scan.sections.filter((s) => !s.isSubsection);
    const subSections = scan.sections.filter((s) => s.isSubsection);
    const secLabel = subSections.length > 0 ? `${topSections.length} (${subSections.length} sub)` : String(topSections.length);
    courseTableRows.push(
      `| [${escapeCell(courseDisplayTitle)}](${markdownRelativeLink('', courseIndexRel)}) | ${secLabel} | ${scan.items.length} | [Open on Moodle](${courseMoodleUrl}) |`,
    );

    // Group items and unlinked form/empty modules by their exact sectionPath string.
    const itemsBySectionKey = new Map<string, ArchiveItem[]>();
    for (const item of scan.items) {
      if (item.moduleType === 'course_summary' || item.moduleType === 'section_summary') continue;
      const sk = item.sectionPath.join('/');
      const arr = itemsBySectionKey.get(sk) ?? [];
      arr.push(item);
      itemsBySectionKey.set(sk, arr);
    }

    const notedBySectionKey = new Map<string, NonNullable<CourseScanResult['notedForms']>>();
    for (const form of scan.notedForms ?? []) {
      const sk = form.sectionPath.join('/');
      const arr = notedBySectionKey.get(sk) ?? [];
      arr.push(form);
      notedBySectionKey.set(sk, arr);
    }

    const sectionById = new Map(scan.sections.map((s) => [s.id, s]));
    const sectionIndexRel = (pathParts: string[]): string =>
      joinRelativePath([courseFolder, ...pathParts, indexFileName(pathParts[pathParts.length - 1] ?? courseFolder, naming.verbosity)]);

    const childSubsectionsByParent = new Map<string, CourseSectionNode[]>();
    for (const sec of scan.sections) {
      if (sec.parentId) {
        const list = childSubsectionsByParent.get(sec.parentId) ?? [];
        list.push(sec);
        childSubsectionsByParent.set(sec.parentId, list);
      }
    }

    // Build section & subsection index files.
    for (const sec of scan.sections) {
      const secDirRel = joinRelativePath([courseFolder, ...sec.pathParts]);
      const secIndexRel = sectionIndexRel(sec.pathParts);
      const secUrl = sectionMoodleUrl(scan, sec, baseUrl);
      const secDisplayTitle = formatIndexHeading(sec.title, cleanup);
      const navLinks: string[] = [];
      if (sec.parentId) {
        const parent = sectionById.get(sec.parentId);
        if (parent) {
          navLinks.push(
            `[← ${formatIndexHeading(parent.title, cleanup)}](${markdownRelativeLink(secDirRel, sectionIndexRel(parent.pathParts))})`,
          );
        }
      }
      navLinks.push(`[← ${courseDisplayTitle}](${markdownRelativeLink(secDirRel, courseIndexRel)})`);
      navLinks.push(`[Open ${sec.isSubsection ? 'Subsection' : 'Section'} on Moodle](${secUrl})`);

      const parts: string[] = [`# ${secDisplayTitle}`, navLinks.join(' · ')];

      const summaryMd = sec.summaryHtml.trim() ? htmlToMarkdown(sec.summaryHtml, baseUrl, undefined, cleanup).trim() : '';
      if (summaryMd) {
        parts.push(summaryMd);
      } else {
        const scope = sec.isSubsection ? 'subsection' : 'section';
        parts.push(`> [!NOTE]\n> *No description was provided on Moodle for this ${scope}.*`);
      }
      parts.push('---');

      const contentBlocks: string[] = [];
      const childSubs = childSubsectionsByParent.get(sec.id) ?? [];
      if (childSubs.length > 0) {
        const subLines = childSubs.map((child) => {
          const childIdx = sectionIndexRel(child.pathParts);
          const childUrl = sectionMoodleUrl(scan, child, baseUrl);
          return `- [${formatIndexHeading(child.title, cleanup)}](${markdownRelativeLink(secDirRel, childIdx)}) · [Moodle](${childUrl})`;
        });
        contentBlocks.push(`### Subsections\n\n${subLines.join('\n')}`);
      }

      const secItems = itemsBySectionKey.get(sec.pathParts.join('/')) ?? [];
      contentBlocks.push(...renderGroupedSectionItems(secItems, courseFolder, secDirRel, actualPaths, duplicateNotes, itemDates));

      const secForms = notedBySectionKey.get(sec.pathParts.join('/')) ?? [];
      if (secForms.length > 0) {
        const formLines = secForms.map((form) => {
          const noteText = form.note ?? `form/poll module: \`${form.moduleType}\`, not downloaded`;
          return `- ${form.title} *(${noteText})*`;
        });
        contentBlocks.push(`### Not Downloaded\n\n${formLines.join('\n')}`);
      }

      if (contentBlocks.length === 0) {
        parts.push('## Contents\n\n_No downloadable items in this section._');
      } else {
        parts.push(`## Contents\n\n${contentBlocks.join('\n\n')}`);
      }
      outputs.push({ relPath: secIndexRel, content: `${parts.join('\n\n')}\n`, isSection: true });
    }

    // Build course index (clean nav + description/note + compact deadlines + scannable Sections table).
    const courseNav = [
      `[← Archive Index](${markdownRelativeLink(courseFolder, ROOT_INDEX_FILENAME)})`,
      `[Open Course on Moodle](${courseMoodleUrl})`,
    ].join(' · ');
    const courseParts: string[] = [`# ${courseDisplayTitle}`, courseNav];

    const courseSummaryMd = scan.courseSummaryHtml?.trim()
      ? htmlToMarkdown(scan.courseSummaryHtml, baseUrl, undefined, cleanup).trim()
      : '';
    if (courseSummaryMd) {
      courseParts.push(courseSummaryMd);
    } else {
      courseParts.push('> [!NOTE]\n> *No course description was provided on Moodle.*');
    }
    courseParts.push('---');

    if (courseAssessments.length > 0) {
      courseParts.push(`## Assessments & Deadlines\n\n${renderAssessmentTable(courseAssessments, courseFolder)}`);
    }

    // Compact Sections Overview table (easy side-by-side comparison with Moodle; no raw HTML <details>).
    const secTableRows: string[] = [
      '| # | Section | Items | Moodle |',
      '| --- | --- | ---: | --- |',
    ];

    for (const sec of topSections) {
      const secIndex = sectionIndexRel(sec.pathParts);
      const secUrl = sectionMoodleUrl(scan, sec, baseUrl);
      const childSubs = childSubsectionsByParent.get(sec.id) ?? [];
      const directItems = itemsBySectionKey.get(sec.pathParts.join('/')) ?? [];
      const subItemCount = childSubs.reduce((sum, c) => sum + (itemsBySectionKey.get(c.pathParts.join('/'))?.length ?? 0), 0);
      const totalSecItems = directItems.length + subItemCount;

      secTableRows.push(
        `| ${String(sec.number).padStart(2, '0')} | [${escapeCell(formatIndexHeading(sec.title, cleanup))}](${markdownRelativeLink(courseFolder, secIndex)}) | ${totalSecItems} | [Open](${secUrl}) |`,
      );

      for (const child of childSubs) {
        const childIdx = sectionIndexRel(child.pathParts);
        const childUrl = sectionMoodleUrl(scan, child, baseUrl);
        const childCount = itemsBySectionKey.get(child.pathParts.join('/'))?.length ?? 0;
        secTableRows.push(
          `| ↳ | [${escapeCell(formatIndexHeading(child.title, cleanup))}](${markdownRelativeLink(courseFolder, childIdx)}) | ${childCount} | [Open](${childUrl}) |`,
        );
      }
    }

    courseParts.push(`## Sections\n\n${secTableRows.join('\n')}`);
    outputs.push({ relPath: courseIndexRel, content: `${courseParts.join('\n\n')}\n`, isCourse: true });
  }

  // Build clean root vault index.
  const updatedDay = new Date().toISOString().slice(0, 10);
  const rootParts: string[] = [
    '# Moodle Archive Index',
    `[Open Moodle Site](${baseUrl}) · Updated \`${updatedDay}\``,
    '---',
  ];

  if (courseTableRows.length > 0) {
    rootParts.push(
      `## Courses\n\n| Course | Sections | Items | Moodle |\n| --- | ---: | ---: | --- |\n${courseTableRows.join('\n')}`,
    );
  } else {
    rootParts.push('## Courses\n\n_No courses archived yet._');
  }

  if (assessmentsByCourse.length > 0) {
    const blocks = assessmentsByCourse.map(
      (grp) => `### [${grp.courseName}](${markdownRelativeLink('', grp.courseIndexRel)})\n\n${renderAssessmentTable(grp.rows, '')}`,
    );
    rootParts.push(`## Assessments & Deadlines\n\n${blocks.join('\n\n')}`);
  }

  outputs.unshift({ relPath: ROOT_INDEX_FILENAME, content: `${rootParts.join('\n\n')}\n` });

  return outputs;
}

export async function writeObsidianIndexes(
  outDir: string,
  indexes: GeneratedIndexFile[],
  useLongPaths = process.platform === 'win32',
): Promise<void> {
  for (const idx of indexes) {
    const absPath = toFsPath(outDir, idx.relPath, useLongPaths);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, idx.content, 'utf8');
    // Remove stale legacy `_Index.md` next to the new named index (archives synced before v1.0.3).
    if (path.posix.basename(idx.relPath) !== LEGACY_INDEX_FILENAME) {
      const legacyRel = joinRelativePath([path.posix.dirname(idx.relPath), LEGACY_INDEX_FILENAME]);
      await fs.rm(toFsPath(outDir, legacyRel, useLongPaths), { force: true }).catch(() => undefined);
    }
    // Remove stale standalone `_Section Summary.md` / `_Course Summary.md` now merged into named indexes.
    if (idx.isSection) {
      const legacySummaryRel = joinRelativePath([path.posix.dirname(idx.relPath), LEGACY_SECTION_SUMMARY_FILENAME]);
      await fs.rm(toFsPath(outDir, legacySummaryRel, useLongPaths), { force: true }).catch(() => undefined);
    }
    if (idx.isCourse) {
      const legacyCourseSummaryRel = joinRelativePath([path.posix.dirname(idx.relPath), LEGACY_COURSE_SUMMARY_FILENAME]);
      await fs.rm(toFsPath(outDir, legacyCourseSummaryRel, useLongPaths), { force: true }).catch(() => undefined);
    }
  }
}
