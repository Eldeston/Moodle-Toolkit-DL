import { sanitizeSegment } from './paths.js';
import type { ContentFilters, NamingSettings } from './types.js';

export const DEFAULT_NAMING_SETTINGS: NamingSettings = {
  fileNameSource: 'site',
  indexFolders: true,
  indexFiles: false,
  indexPadWidth: 2,
  prefixWithCourse: false,
  courseLabelMode: 'fullname',
  customCourseLabel: '',
  separator: ' - ',
  customTemplate: '',
  cleanHumanNoise: false,
};

export const DEFAULT_CONTENT_FILTERS: ContentFilters = {
  resource: true,
  folder: true,
  assign: true,
  page: true,
  url: true,
  quiz: true,
  book: true,
  forum: true,
  lesson: true,
  workshop: true,
  summaries: true,
  labels: true,
  descriptionLinks: true,
};

export function resolveNamingSettings(input?: Partial<NamingSettings>): NamingSettings {
  const pad = input?.indexPadWidth === 3 ? 3 : 2;
  return {
    fileNameSource: input?.fileNameSource === 'original' ? 'original' : 'site',
    indexFolders: input?.indexFolders ?? DEFAULT_NAMING_SETTINGS.indexFolders,
    indexFiles: input?.indexFiles ?? DEFAULT_NAMING_SETTINGS.indexFiles,
    indexPadWidth: pad,
    prefixWithCourse: input?.prefixWithCourse ?? DEFAULT_NAMING_SETTINGS.prefixWithCourse,
    courseLabelMode:
      input?.courseLabelMode === 'shortname' || input?.courseLabelMode === 'custom'
        ? input.courseLabelMode
        : 'fullname',
    customCourseLabel: (input?.customCourseLabel ?? '').trim(),
    separator: typeof input?.separator === 'string' ? input.separator : DEFAULT_NAMING_SETTINGS.separator,
    customTemplate: (input?.customTemplate ?? '').trim(),
    cleanHumanNoise: Boolean(input?.cleanHumanNoise),
  };
}

/**
 * Conservatively clean accidental human copy-paste noise from a filename stem
 * (e.g. "Copy of ", "(1)", "(2)", "[1]", "- copy", "_final_final", repeated dashes/spaces)
 * while preserving meaningful identifiers like "Lecture 1", "Part 2", or "2026".
 */
export function cleanHumanErrorNoise(rawStem: string): string {
  let s = rawStem.trim();
  if (!s) return s;

  // Replace stray underscore runs with single spaces only when mixed or duplicated.
  s = s.replace(/_{2,}/g, ' ').replace(/\s*-\s*-\s*/g, ' - ');

  // Repeatedly peel accidental leading "Copy of " / "Copy (2) of " prefixes.
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/^copy\s*(?:\(\d+\)|\[\d+\])?\s+of\s+/i, '');
  }

  // Remove explicit copy markers anywhere ("- copy", "_copy", "(copy)", "[copy]")
  // and collapse duplicate "final final" chains into a single "final".
  s = s
    .replace(/\s*\(\s*copy(?:\s+\d+)?\s*\)/gi, ' ')
    .replace(/\s*\[\s*copy(?:\s+\d+)?\s*\]/gi, ' ')
    .replace(/[\s_-]+copy(?:\s+\d+)?(?=$|[\s_-])/gi, ' ')
    .replace(/([\s_-]+final)(?:[\s_-]+final)+/gi, '$1');

  // Repeatedly peel accidental trailing duplicate numbers/markers like "(1)", "[2]".
  prev = '';
  while (prev !== s) {
    prev = s;
    s = s
      .replace(/[\s_-]*\(\s*\d+\s*\)(?=$|[\s_-]+(?:final|v\d+)$)/i, '')
      .replace(/[\s_-]*\[\s*\d+\s*\](?=$|[\s_-]+(?:final|v\d+)$)/i, '')
      .replace(/[\s_-]+$/g, '')
      .trim();
  }

  // Also strip obvious mid-string "(1)" / "(2)" duplicate tags right before a status/word separator.
  s = s.replace(/\s+\(\s*\d+\s*\)(?=\s)/g, '');

  // Collapse extra internal whitespace & tidy stray punctuation before separators.
  s = s.replace(/\s{2,}/g, ' ').replace(/^[\s_-]+|[\s_-]+$/g, '').trim();
  return s || rawStem.trim();
}

export function resolveContentFilters(input?: Partial<ContentFilters>): ContentFilters {
  return {
    ...DEFAULT_CONTENT_FILTERS,
    ...input,
  };
}

export function padIndex(index: number, width: 2 | 3): string {
  return String(Math.max(0, Math.floor(index))).padStart(width, '0');
}

export function resolveCourseLabel(
  courseName: string,
  courseShortName: string | undefined,
  naming: NamingSettings,
): string {
  if (naming.courseLabelMode === 'custom' && naming.customCourseLabel) {
    return naming.customCourseLabel;
  }
  if (naming.courseLabelMode === 'shortname' && courseShortName?.trim()) {
    return courseShortName.trim();
  }
  return courseName;
}

export function formatFolderSegment(rawTitle: string, orderIndex: number | undefined, naming: NamingSettings): string {
  const base = sanitizeSegment(rawTitle || 'Folder', { fallback: 'folder' });
  if (!naming.indexFolders || orderIndex === undefined || orderIndex < 0) {
    return base;
  }
  const prefix = padIndex(orderIndex, naming.indexPadWidth);
  return sanitizeSegment(`${prefix} ${base}`, { fallback: prefix });
}

export interface FileNameContext {
  courseName: string;
  courseShortName?: string;
  sectionTitle?: string;
  subsectionTitle?: string;
  orderIndex?: number;
  siteTitle: string;
  originalFilename?: string;
  ext?: string; // includes dot, e.g. ".pdf"
  isMetaFile?: boolean;
}

function splitStemAndExt(name: string): { stem: string; ext: string } {
  const cleaned = name.replace(/\s+\.(?=[A-Za-z0-9]{1,10}$)/, '.').trim();
  // Collapse accidental duplicate extensions like "notes.pdf.pdf" -> "notes.pdf".
  const deduped = cleaned.replace(/(\.[A-Za-z0-9]{1,10})\1$/i, '$1');
  const dotIdx = deduped.lastIndexOf('.');
  if (dotIdx <= 0 || deduped.length - dotIdx > 18) {
    return { stem: deduped, ext: '' };
  }
  return { stem: deduped.slice(0, dotIdx), ext: deduped.slice(dotIdx) };
}

/**
 * Layer naming rules cleanly into a final Windows-safe filename:
 *   1. Choose base name ('site' title vs 'original' server filename)
 *   2. Optionally apply customTemplate ({course}, {section}, {subsection}, {index}, {title})
 *   3. Otherwise layer: [courseLabel] [sep] [paddedIndex] [baseName] [ext]
 */
export function formatLayeredFileName(ctx: FileNameContext, rawNaming?: Partial<NamingSettings>): string {
  const naming = resolveNamingSettings(rawNaming);
  const useOriginal = naming.fileNameSource === 'original' && Boolean(ctx.originalFilename?.trim());
  const chosenRaw = useOriginal ? ctx.originalFilename!.trim() : ctx.siteTitle.trim();
  const parsed = splitStemAndExt(chosenRaw);
  const ext = ctx.ext !== undefined ? ctx.ext : parsed.ext || (ctx.originalFilename ? splitStemAndExt(ctx.originalFilename).ext : '');
  let baseStem = parsed.stem || chosenRaw || 'file';

  if (ctx.isMetaFile) {
    return sanitizeSegment(`${baseStem}${ext}`, { isFile: true, fallback: `note${ext}` });
  }

  if (naming.cleanHumanNoise) {
    baseStem = cleanHumanErrorNoise(baseStem);
  }

  const courseLabel = resolveCourseLabel(ctx.courseName, ctx.courseShortName, naming);
  const indexStr =
    naming.indexFiles && ctx.orderIndex !== undefined && ctx.orderIndex > 0
      ? padIndex(ctx.orderIndex, naming.indexPadWidth)
      : '';

  if (naming.customTemplate) {
    const rendered = naming.customTemplate
      .replace(/\{course\}/gi, courseLabel)
      .replace(/\{section\}/gi, ctx.sectionTitle ?? '')
      .replace(/\{subsection\}/gi, ctx.subsectionTitle ?? '')
      .replace(/\{index\}/gi, indexStr)
      .replace(/\{title\}/gi, baseStem)
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-_]+|[\s\-_]+$/g, '');
    const stem = rendered || baseStem;
    return sanitizeSegment(`${stem}${ext}`, { isFile: true, fallback: `file${ext}` });
  }

  const parts: string[] = [];
  if (naming.prefixWithCourse && courseLabel) {
    parts.push(courseLabel);
  }
  const titleWithIndex = indexStr ? `${indexStr} ${baseStem}` : baseStem;
  parts.push(titleWithIndex);

  const sep = naming.separator;
  const stem = parts.length > 1 ? parts.join(sep) : parts[0]!;
  return sanitizeSegment(`${stem}${ext}`, { isFile: true, fallback: `file${ext}` });
}

/**
 * Generate realistic sample paths demonstrating how the current layered settings compose.
 */
export function buildNamingPreview(rawNaming?: Partial<NamingSettings>): Array<{ label: string; path: string }> {
  const naming = resolveNamingSettings(rawNaming);
  const courseFolder = sanitizeSegment(resolveCourseLabel('Intro to AI', 'AI101', naming));
  const sec1 = formatFolderSegment('Week 1', 1, naming);
  const sub1 = formatFolderSegment('Lectures', 1, naming);
  const folder1 = formatFolderSegment('Reading Pack', 2, naming);

  const sample1 = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 1',
      subsectionTitle: 'Lectures',
      orderIndex: 1,
      siteTitle: 'Lecture 1 Slides',
      originalFilename: 'AI101_w01_final_v2.pdf',
      ext: '.pdf',
    },
    naming,
  );

  const sample2 = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 1',
      orderIndex: 2,
      siteTitle: 'Course Handbook',
      originalFilename: 'handbook_2026.pdf',
      ext: '.pdf',
    },
    naming,
  );

  const sample3 = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 1',
      subsectionTitle: 'Lectures',
      orderIndex: 3,
      siteTitle: 'Copy of Lecture 1 Notes (2) - copy__FINAL_final',
      originalFilename: 'Copy (2) of lec1_notes (1)_copy.pdf',
      ext: '.pdf',
    },
    naming,
  );

  return [
    { label: 'Subsection file', path: `${courseFolder}/${sec1}/${sub1}/${sample1}` },
    { label: 'Folder attachment', path: `${courseFolder}/${sec1}/${folder1}/${sample2}` },
    { label: 'Messy filename test', path: `${courseFolder}/${sec1}/${sub1}/${sample3}` },
  ];
}
