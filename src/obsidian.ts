import fs from 'node:fs/promises';
import path from 'node:path';
import { htmlToMarkdown } from './html.js';
import { joinRelativePath, sanitizeSegment, toFsPath } from './paths.js';
import type { ArchiveItem, CourseScanResult } from './types.js';

/** Legacy fixed index name (pre-v1.0.3); removed automatically when a named index is written. */
export const LEGACY_INDEX_FILENAME = '_Index.md';
/** Legacy standalone section summary file (pre-v1.0.7); now merged into `<Section> Index.md`. */
export const LEGACY_SECTION_SUMMARY_FILENAME = '_Section Summary.md';
/** Root vault index (no single course to name it after). */
export const ROOT_INDEX_FILENAME = 'Moodle Archive Index.md';

/**
 * Build a descriptive index filename from its folder label, e.g.
 * "AI Systems" -> "AI Systems Index.md", "01 Week 1" -> "01 Week 1 Index.md".
 */
export function indexFileName(folderLabel: string): string {
  const label = sanitizeSegment(folderLabel, { maxLength: 110, fallback: 'Course' });
  return `${label} Index.md`;
}

/**
 * Encode a POSIX relative path for standard GitHub Flavored Markdown links
 * (never uses [[wikilinks]]).
 */
export function encodeMarkdownPath(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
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
  deadlinesText: string;
  instructionsPath?: string;
  feedbackPath?: string;
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function renderAssessmentTable(rows: AssessmentRow[], fromDir: string): string {
  if (rows.length === 0) return '';
  const header = '| Course | Assessment | Submitted | Grade | Deadlines | Files |';
  const sep = '| --- | --- | --- | --- | --- | --- |';
  const lines = rows.map((r) => {
    const subText = r.submitted === true ? 'Yes' : r.submitted === false ? 'No' : r.submissionStatus || '—';
    const links: string[] = [];
    if (r.instructionsPath) links.push(`[Instructions](${markdownRelativeLink(fromDir, r.instructionsPath)})`);
    if (r.feedbackPath) links.push(`[Feedback](${markdownRelativeLink(fromDir, r.feedbackPath)})`);
    return `| ${escapeCell(r.courseName)} | ${escapeCell(r.title)} | ${escapeCell(subText)} | ${escapeCell(r.grade || '—')} | ${escapeCell(r.deadlinesText || '—')} | ${links.join(' · ') || '—'} |`;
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
        deadlinesText: '',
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
      if (item.assessmentMeta.deadlines.length > 0 && !row.deadlinesText) {
        row.deadlinesText = item.assessmentMeta.deadlines.map((d) => `${d.label}: ${d.value}`).join('; ');
      }
    }
  }
  return Array.from(byModule.values());
}

export interface GeneratedIndexFile {
  /** POSIX path relative to outDir (e.g. "Moodle Archive Index.md" or "Course/01 Week 1/01 Week 1 Index.md"). */
  relPath: string;
  content: string;
  /** True for section and subsection index files (used to clean up legacy `_Section Summary.md`). */
  isSection?: boolean;
}

/**
 * Pure generator for Obsidian-ready standard GFM index files:
 *  - Root `<outDir>/Moodle Archive Index.md` (all courses + all assessments/deadlines/submissions)
 *  - Course `<Course>/<Course> Index.md` (course summary at top + `---` + assessments + full outline)
 *  - Section & subsection `<.../<Section> Index.md>` (section summary at top + `---` + contents outline)
 */
export function buildObsidianIndexes(
  scans: CourseScanResult[],
  baseUrl: string,
  actualPaths: Map<string, string> = new Map(),
): GeneratedIndexFile[] {
  const outputs: GeneratedIndexFile[] = [];
  const allAssessments: AssessmentRow[] = [];
  const courseLinks: string[] = [];

  for (const scan of scans) {
    const courseFolder = sanitizeSegment(scan.course.fullname, { fallback: `course-${scan.course.id}` });
    const courseIndexRel = joinRelativePath([courseFolder, indexFileName(courseFolder)]);
    const courseAssessments = collectAssessments(scan, courseFolder, actualPaths);
    allAssessments.push(...courseAssessments);

    const topSections = scan.sections.filter((s) => !s.isSubsection);
    const subSections = scan.sections.filter((s) => s.isSubsection);
    courseLinks.push(
      `- [${scan.course.fullname}](${markdownRelativeLink('', courseIndexRel)}) — ${topSections.length} section(s), ${subSections.length} subsection(s), ${scan.items.length} item(s)`,
    );

    // Group items and unlinked form/poll modules by their exact sectionPath string.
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

    // Build section & subsection index files (named after their own folder).
    const sectionIndexRel = (pathParts: string[]): string =>
      joinRelativePath([courseFolder, ...pathParts, indexFileName(pathParts[pathParts.length - 1] ?? courseFolder)]);
    const childSubsectionsByParent = new Map<string, typeof scan.sections>();
    for (const sec of scan.sections) {
      if (sec.parentId) {
        const list = childSubsectionsByParent.get(sec.parentId) ?? [];
        list.push(sec);
        childSubsectionsByParent.set(sec.parentId, list);
      }
    }

    for (const sec of scan.sections) {
      const secDirRel = joinRelativePath([courseFolder, ...sec.pathParts]);
      const secIndexRel = sectionIndexRel(sec.pathParts);
      const parts: string[] = [`# ${sec.title}`];

      const summaryMd = sec.summaryHtml.trim() ? htmlToMarkdown(sec.summaryHtml, baseUrl).trim() : '';
      if (summaryMd) {
        parts.push(summaryMd);
      }
      parts.push('---');

      const outlineLines: string[] = ['## Contents'];
      const childSubs = childSubsectionsByParent.get(sec.id) ?? [];
      for (const child of childSubs) {
        const childIndexRel = sectionIndexRel(child.pathParts);
        outlineLines.push(`- **Subsection:** [${child.title}](${markdownRelativeLink(secDirRel, childIndexRel)})`);
      }
      const secItems = itemsBySectionKey.get(sec.pathParts.join('/')) ?? [];
      for (const item of secItems) {
        const target = actualPaths.get(item.key) ?? joinRelativePath([courseFolder, item.relativePath]);
        outlineLines.push(`- [${item.title}](${markdownRelativeLink(secDirRel, target)}) \`${item.moduleType}\``);
      }
      const secForms = notedBySectionKey.get(sec.pathParts.join('/')) ?? [];
      for (const form of secForms) {
        outlineLines.push(`- ${form.title} *(form/poll module: \`${form.moduleType}\`, not downloaded)*`);
      }
      if (outlineLines.length === 1) {
        outlineLines.push('_No downloadable items in this section._');
      }
      parts.push(outlineLines.join('\n'));
      outputs.push({ relPath: secIndexRel, content: `${parts.join('\n\n')}\n`, isSection: true });
    }

    // Build course index (summary at top, horizontal rule, assessments + outline below).
    const courseParts: string[] = [`# ${scan.course.fullname}`];
    const courseSummaryMd = scan.courseSummaryHtml?.trim()
      ? htmlToMarkdown(scan.courseSummaryHtml, baseUrl).trim()
      : '';
    if (courseSummaryMd) {
      courseParts.push(courseSummaryMd);
    }
    courseParts.push('---');

    if (courseAssessments.length > 0) {
      courseParts.push(`## Assessments & Deadlines\n\n${renderAssessmentTable(courseAssessments, courseFolder)}`);
    }

    const outlineLines: string[] = ['## Course Outline'];
    for (const sec of topSections) {
      const secIndexRel = sectionIndexRel(sec.pathParts);
      outlineLines.push(`- [${sec.title}](${markdownRelativeLink(courseFolder, secIndexRel)})`);
      const childSubs = childSubsectionsByParent.get(sec.id) ?? [];
      for (const child of childSubs) {
        const childIndexRel = sectionIndexRel(child.pathParts);
        outlineLines.push(`  - [${child.title}](${markdownRelativeLink(courseFolder, childIndexRel)})`);
        for (const item of itemsBySectionKey.get(child.pathParts.join('/')) ?? []) {
          const target = actualPaths.get(item.key) ?? joinRelativePath([courseFolder, item.relativePath]);
          outlineLines.push(`    - [${item.title}](${markdownRelativeLink(courseFolder, target)}) \`${item.moduleType}\``);
        }
        for (const form of notedBySectionKey.get(child.pathParts.join('/')) ?? []) {
          outlineLines.push(`    - ${form.title} *(form/poll module: \`${form.moduleType}\`, not downloaded)*`);
        }
      }
      for (const item of itemsBySectionKey.get(sec.pathParts.join('/')) ?? []) {
        const target = actualPaths.get(item.key) ?? joinRelativePath([courseFolder, item.relativePath]);
        outlineLines.push(`  - [${item.title}](${markdownRelativeLink(courseFolder, target)}) \`${item.moduleType}\``);
      }
      for (const form of notedBySectionKey.get(sec.pathParts.join('/')) ?? []) {
        outlineLines.push(`  - ${form.title} *(form/poll module: \`${form.moduleType}\`, not downloaded)*`);
      }
    }
    courseParts.push(outlineLines.join('\n'));
    outputs.push({ relPath: courseIndexRel, content: `${courseParts.join('\n\n')}\n` });
  }

  // Build root vault index.
  const rootParts: string[] = ['# Moodle Archive Index'];
  rootParts.push(`Source: ${baseUrl}\n\n_Updated: ${new Date().toISOString()}_`);
  rootParts.push('---');
  rootParts.push(`## Courses\n\n${courseLinks.join('\n') || '_No courses archived yet._'}`);
  if (allAssessments.length > 0) {
    rootParts.push(`## All Assessments, Submissions & Deadlines\n\n${renderAssessmentTable(allAssessments, '')}`);
  }
  outputs.unshift({ relPath: ROOT_INDEX_FILENAME, content: `${rootParts.join('\n\n')}\n` });

  return outputs;
}

export async function writeObsidianIndexes(
  outDir: string,
  indexes: GeneratedIndexFile[],
  useLongPaths = false,
): Promise<void> {
  for (const idx of indexes) {
    const absPath = toFsPath(outDir, idx.relPath, useLongPaths);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, idx.content, 'utf8');
    // Remove the stale legacy `_Index.md` next to the new named index (archives synced before v1.0.3).
    if (path.posix.basename(idx.relPath) !== LEGACY_INDEX_FILENAME) {
      const legacyRel = joinRelativePath([path.posix.dirname(idx.relPath), LEGACY_INDEX_FILENAME]);
      await fs.rm(toFsPath(outDir, legacyRel, useLongPaths), { force: true }).catch(() => undefined);
    }
    // Remove stale standalone `_Section Summary.md` now that summaries are merged into `<Section> Index.md` (v1.0.7).
    if (idx.isSection) {
      const legacySummaryRel = joinRelativePath([path.posix.dirname(idx.relPath), LEGACY_SECTION_SUMMARY_FILENAME]);
      await fs.rm(toFsPath(outDir, legacySummaryRel, useLongPaths), { force: true }).catch(() => undefined);
    }
  }
}
