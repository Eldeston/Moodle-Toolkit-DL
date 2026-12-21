import { sanitizeSegment } from './paths.js';
import type { CleanupSettings, ContentFilters, NamingSettings } from './types.js';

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

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = {
  markDuplicates: true,
  cleanMarkdownBody: false,
  cleanHeadingUnderscores: false,
  cleanGluedPrefixes: false,
  dedupeFiles: false,
  dedupeSectionLabels: false,
};

export function resolveCleanupSettings(input?: Partial<CleanupSettings>): CleanupSettings {
  return {
    markDuplicates: input?.markDuplicates ?? DEFAULT_CLEANUP_SETTINGS.markDuplicates,
    cleanMarkdownBody: Boolean(input?.cleanMarkdownBody),
    cleanHeadingUnderscores: Boolean(input?.cleanHeadingUnderscores),
    cleanGluedPrefixes: Boolean(input?.cleanGluedPrefixes),
    dedupeFiles: Boolean(input?.dedupeFiles),
    dedupeSectionLabels: Boolean(input?.dedupeSectionLabels),
  };
}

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

export interface CleanNoiseOptions {
  /** File extension (with leading dot, e.g. ".pdf", ".ipynb"). Code/data files preserve underscores. */
  ext?: string;
  /** True when cleaning a folder/section name rather than a file. */
  isFolder?: boolean;
  /** Explicitly keep underscores even for non-code names. */
  preserveUnderscores?: boolean;
}

/**
 * Extensions whose filenames may be referenced by code/scripts/notebooks (e.g. `pd.read_csv('used_cars_data.csv')`)
 * and should NEVER have underscores converted into spaces during noise cleaning.
 */
export const CODE_DATA_EXTENSIONS = new Set([
  '.py', '.ipynb', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.xml', '.sql',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss', '.html', '.htm',
  '.sh', '.bash', '.bat', '.cmd', '.ps1', '.c', '.cpp', '.h', '.hpp', '.java', '.kt', '.swift', '.go', '.rs',
  '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.db', '.sqlite', '.parquet', '.pkl', '.h5', '.pt', '.onnx',
  '.env', '.ini', '.cfg', '.toml', '.lock',
]);

export function isCodeOrDataExtension(ext?: string): boolean {
  if (!ext) return false;
  return CODE_DATA_EXTENSIONS.has(ext.toLowerCase());
}

/**
 * Strictly scoped academic prefix spacing: fixes accidental glued prefixes like
 * "Week 01What is AI" -> "Week 01 What is AI" or "Module 3Overview" -> "Module 3 Overview".
 * Never splits general camelCase identifiers (e.g. iPhone, macOS, useState, IndexedDB, andMachine).
 */
const GLUED_ACADEMIC_PREFIX_RE =
  /\b(Week|Module|Unit|Section|Lecture|Lab|Part|Chapter|Topic)(\s*\d{1,3})([A-Z][a-z])/g;

export function fixGluedAcademicPrefixes(raw: string): string {
  if (!raw) return raw;
  return raw.replace(GLUED_ACADEMIC_PREFIX_RE, '$1$2 $3');
}

/**
 * Conservatively clean accidental human copy-paste noise and ugly separator artifacts from a
 * filename stem or folder name while preserving meaningful identifiers ("Lecture 1", "Part 2", "2026")
 * and protecting snake_case in code/dataset files (.ipynb, .py, .csv, .zip, etc.).
 *
 * Methods applied:
 *  1. Leading copy prefixes: "Copy of ", "Copy (2) of ", "Copy [2] of "
 *  2. Copy markers anywhere: "(copy)", "[copy]", "- copy", "_copy", "(copy 2)"
 *  3. Duplicate "final" chains: "final_final" / "final - final" -> "final"
 *  4. Trailing/stray duplicate indices: "(1)", "(2)", "[1]" (preserving "Part 2", "Lecture 1", "2026")
 *  5. Punctuation-to-separator tidy (folders & documents):
 *     - "Title: Subtitle" -> "Title - Subtitle" (avoids ugly "Title_ Subtitle" after Windows sanitization)
 *     - Time colons "23:59" -> "23-59"
 *     - Stray "?" / "!" runs ("What is AI? Coding" -> "What is AI - Coding", "!!" -> "")
 *     - Middle dots / Unicode dashes (" · ", " – ", " — ") -> " - "
 *     - Underscores -> spaces on folders & human documents (skipped for code/data extensions)
 *  6. Collapse repeated spaces/dashes and strip unbalanced trailing "(" or "[".
 */
export function cleanHumanErrorNoise(rawStem: string, options: CleanNoiseOptions = {}): string {
  let s = rawStem.trim();
  if (!s) return s;

  const keepUnderscores = Boolean(options.preserveUnderscores) || (!options.isFolder && isCodeOrDataExtension(options.ext));

  // 1. Repeatedly peel accidental leading "Copy of " / "Copy (2) of " prefixes.
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/^copy\s*(?:\(\d+\)|\[\d+\])?\s+of\s+/i, '');
  }

  // 2. Remove explicit copy markers anywhere ("- copy", "_copy", "(copy)", "[copy]")
  //    and collapse duplicate "final final" chains into a single "final".
  s = s
    .replace(/\s*\(\s*copy(?:\s+\d+)?\s*\)/gi, ' ')
    .replace(/\s*\[\s*copy(?:\s+\d+)?\s*\]/gi, ' ')
    .replace(/[\s_-]+copy(?:\s+\d+)?(?=$|[\s_-])/gi, ' ')
    .replace(/([\s_-]+final)(?:[\s_-]+final)+/gi, '$1');

  // 3. Repeatedly peel accidental trailing duplicate numbers/markers like "(1)", "[2]".
  prev = '';
  while (prev !== s) {
    prev = s;
    s = s
      .replace(/[\s_-]*\(\s*\d+\s*\)(?=$|[\s_-]+(?:final|v\d+)$)/i, '')
      .replace(/[\s_-]*\[\s*\d+\s*\](?=$|[\s_-]+(?:final|v\d+)$)/i, '')
      .replace(/[\s_-]+$/g, '')
      .trim();
  }

  // 4. Strip obvious mid-string "(1)" / "(2)" duplicate tags right before a word separator.
  s = s.replace(/\s+\(\s*\d+\s*\)(?=\s)/g, '');

  // 5. Tidy punctuation & separators.
  s = s.replace(/_{2,}/g, ' ').replace(/\s*-\s*-\s*/g, ' - ');

  if (!keepUnderscores) {
    // Convert "Title: Subtitle" or "Week:5" -> "Title - Subtitle" / "Week - 5" and "23:59" -> "23-59".
    s = s
      .replace(/(\d):(\d)/g, '$1-$2')
      .replace(/\s*:\s*/g, ' - ')
      .replace(/:\s*$/g, '')
      // Question marks mid-title -> " - "; trailing "?" or repeated "!" -> removed.
      .replace(/\?\s+(?=\S)/g, ' - ')
      .replace(/\?+$/g, '')
      .replace(/!{2,}/g, '')
      // Decorative bullets / en-dash / em-dash surrounded by spaces -> clean " - ".
      .replace(/\s+[·•–—]\s+/g, ' - ')
      // Convert remaining underscores to spaces (folders & human documents only).
      .replace(/_/g, ' ');
  }

  // 6. Collapse repeated dashes/spaces and strip stray leading/trailing separators.
  s = s
    .replace(/\s*-\s*(?:-\s*)+/g, ' - ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s_-]+|[\s_-]+$/g, '')
    .trim();

  // Strip an unbalanced trailing "(" or "[" fragment left by truncated titles.
  const openParens = (s.match(/\(/g) ?? []).length;
  const closeParens = (s.match(/\)/g) ?? []).length;
  if (openParens > closeParens) {
    s = s.replace(/\s*\([^)]*$/, '').trim();
  }
  const openBrackets = (s.match(/\[/g) ?? []).length;
  const closeBrackets = (s.match(/\]/g) ?? []).length;
  if (openBrackets > closeBrackets) {
    s = s.replace(/\s*\[[^\]]*$/, '').trim();
  }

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

export function formatFolderSegment(
  rawTitle: string,
  orderIndex: number | undefined,
  naming: NamingSettings,
  cleanup?: Partial<CleanupSettings>,
): string {
  let title = rawTitle || 'Folder';
  if (cleanup?.cleanGluedPrefixes) {
    title = fixGluedAcademicPrefixes(title);
  }
  const cleaned = naming.cleanHumanNoise ? cleanHumanErrorNoise(title, { isFolder: true }) : title;
  const base = sanitizeSegment(cleaned, { fallback: 'folder' });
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

const VALID_EXT_RE = /^\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}$/;

function splitStemAndExt(name: string): { stem: string; ext: string } {
  const cleaned = name.replace(/\s+\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}$/, (m) => m.trim()).trim();
  // Collapse accidental duplicate extensions like "notes.pdf.pdf" -> "notes.pdf".
  const deduped = cleaned.replace(/(\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10})\1$/i, '$1');
  const dotIdx = deduped.lastIndexOf('.');
  if (dotIdx <= 0) {
    return { stem: deduped, ext: '' };
  }
  const candidateExt = deduped.slice(dotIdx);
  if (!VALID_EXT_RE.test(candidateExt)) {
    return { stem: deduped, ext: '' };
  }
  return { stem: deduped.slice(0, dotIdx), ext: candidateExt };
}

/**
 * Layer naming rules cleanly into a final Windows-safe filename:
 *   1. Choose base name ('site' title vs 'original' server filename)
 *   2. Optionally apply customTemplate ({course}, {section}, {subsection}, {index}, {title})
 *   3. Otherwise layer: [courseLabel] [sep] [paddedIndex] [baseName] [ext]
 */
export function formatLayeredFileName(
  ctx: FileNameContext,
  rawNaming?: Partial<NamingSettings>,
  cleanup?: Partial<CleanupSettings>,
): string {
  const naming = resolveNamingSettings(rawNaming);
  const useOriginal = naming.fileNameSource === 'original' && Boolean(ctx.originalFilename?.trim());
  const chosenRaw = useOriginal ? ctx.originalFilename!.trim() : ctx.siteTitle.trim();
  const parsed = splitStemAndExt(chosenRaw);
  const origExt = ctx.originalFilename ? splitStemAndExt(ctx.originalFilename).ext : '';
  let ext: string;
  let baseStem: string;
  if (ctx.ext !== undefined) {
    ext = ctx.ext;
    baseStem = parsed.ext.toLowerCase() === ctx.ext.toLowerCase() ? parsed.stem : chosenRaw;
  } else if (!useOriginal && origExt && parsed.ext.toLowerCase() !== origExt.toLowerCase()) {
    // Keep dotted titles intact (e.g. "Intro to Node.js" with a .pptx file, or "Calendar 10.10.2026" with .pdf).
    ext = origExt;
    baseStem = chosenRaw;
  } else {
    ext = parsed.ext || origExt;
    baseStem = parsed.stem || chosenRaw;
  }
  baseStem = baseStem || 'file';

  if (ctx.isMetaFile) {
    return sanitizeSegment(`${baseStem}${ext}`, { isFile: true, fallback: `note${ext}` });
  }

  if (cleanup?.cleanGluedPrefixes && !isCodeOrDataExtension(ext)) {
    baseStem = fixGluedAcademicPrefixes(baseStem);
  }

  if (naming.cleanHumanNoise) {
    baseStem = cleanHumanErrorNoise(baseStem, { ext });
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
export function buildNamingPreview(
  rawNaming?: Partial<NamingSettings>,
  rawCleanup?: Partial<CleanupSettings>,
): Array<{ label: string; path: string }> {
  const naming = resolveNamingSettings(rawNaming);
  const cleanup = resolveCleanupSettings(rawCleanup);
  const courseFolder = sanitizeSegment(resolveCourseLabel('Intro to AI', 'AI101', naming));
  const sec1 = formatFolderSegment('Week 1', 1, naming, cleanup);
  const secMessy = formatFolderSegment('Week 01What is AI', 1, naming, cleanup);
  const sub1 = formatFolderSegment('Lectures', 1, naming, cleanup);
  const folder1 = formatFolderSegment('Reading Pack', 2, naming, cleanup);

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
    cleanup,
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
    cleanup,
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
    cleanup,
  );

  return [
    { label: 'Subsection file', path: `${courseFolder}/${sec1}/${sub1}/${sample1}` },
    { label: 'Folder attachment', path: `${courseFolder}/${sec1}/${folder1}/${sample2}` },
    { label: 'Messy filename & prefix test', path: `${courseFolder}/${secMessy}/${sub1}/${sample3}` },
  ];
}
