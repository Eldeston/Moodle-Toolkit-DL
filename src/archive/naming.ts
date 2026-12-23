import { sanitizeSegment } from '../core/paths.js';
import type { CleanupSettings, ContentFilters, NamingSettings, NamingVerbosity } from '../core/types.js';

export const DEFAULT_NAMING_SETTINGS: NamingSettings = {
  fileNameSource: 'site',
  verbosity: 'full',
  indexFolders: true,
  indexFiles: false,
  indexPadWidth: 2,
  prefixWithCourse: false,
  courseLabelMode: 'fullname',
  customCourseLabel: '',
  separator: ' - ',
  customTemplate: '',
  folderTemplate: '',
  courseAliases: {},
  cleanHumanNoise: false,
  shortenWeekLabels: false,
};

export interface VerbosityProfile {
  folderMaxLength: number;
  fileMaxLength: number;
  indexLabelMaxLength: number;
  stripParentPrefix: boolean;
  abbreviateAcademic: boolean;
  preferShortCourseFolder: boolean;
  dropFillerWords: boolean;
}

const VERBOSITY_PROFILES: Record<NamingVerbosity, VerbosityProfile> = {
  full: {
    folderMaxLength: 120,
    fileMaxLength: 120,
    indexLabelMaxLength: 110,
    stripParentPrefix: false,
    abbreviateAcademic: false,
    preferShortCourseFolder: false,
    dropFillerWords: false,
  },
  balanced: {
    folderMaxLength: 64,
    fileMaxLength: 80,
    indexLabelMaxLength: 48,
    stripParentPrefix: true,
    abbreviateAcademic: false,
    preferShortCourseFolder: false,
    dropFillerWords: false,
  },
  compact: {
    folderMaxLength: 44,
    fileMaxLength: 56,
    indexLabelMaxLength: 32,
    stripParentPrefix: true,
    abbreviateAcademic: true,
    preferShortCourseFolder: true,
    dropFillerWords: false,
  },
  minimal: {
    folderMaxLength: 28,
    fileMaxLength: 40,
    indexLabelMaxLength: 24,
    stripParentPrefix: true,
    abbreviateAcademic: true,
    preferShortCourseFolder: true,
    dropFillerWords: true,
  },
};

export function resolveVerbosity(raw?: string): NamingVerbosity {
  if (raw === 'balanced' || raw === 'compact' || raw === 'minimal') return raw;
  return 'full';
}

export function getVerbosityProfile(verbosity: NamingVerbosity = 'full'): VerbosityProfile {
  return VERBOSITY_PROFILES[resolveVerbosity(verbosity)];
}

export const DEFAULT_CLEANUP_SETTINGS: CleanupSettings = {
  markDuplicates: true,
  cleanMarkdownBody: false,
  cleanHeadingUnderscores: false,
  cleanGluedPrefixes: false,
  dedupeFiles: false,
  dedupeSectionLabels: false,
};

/**
 * Return the safest, lowest-request default configuration ("Reset to Safe Defaults"):
 * - Zero information loss (full titles, no destructive dedupe, no text/filename rewrites, all content types on)
 * - Lowest HTTP request footprint (skipKnownModules ON, Bulk ZIP ON, polite concurrency 3, force OFF)
 */
export function getSafeDefaultSettings(preserveCourseAliases?: Record<string, string>) {
  return {
    naming: {
      ...DEFAULT_NAMING_SETTINGS,
      courseAliases: preserveCourseAliases ? { ...preserveCourseAliases } : {},
    },
    cleanup: { ...DEFAULT_CLEANUP_SETTINGS },
    filters: { ...DEFAULT_CONTENT_FILTERS },
    linkFormat: 'url' as const,
    includeHtmlSnapshots: false,
    concurrency: 3,
    maxFileSizeMb: 0,
    skipKnownModules: true,
    useCourseZip: true,
    force: false,
  };
}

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

function normalizeCourseAliases(raw?: Record<string, string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const keys = Object.keys(raw).sort((a, b) => a.localeCompare(b));
  const out: Record<string, string> = {};
  for (const k of keys) {
    const val = typeof raw[k] === 'string' ? raw[k]!.trim() : '';
    if (k.trim() && val) out[k.trim()] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveNamingSettings(input?: Partial<NamingSettings>): NamingSettings {
  const pad = input?.indexPadWidth === 3 ? 3 : 2;
  return {
    fileNameSource: input?.fileNameSource === 'original' ? 'original' : 'site',
    verbosity: resolveVerbosity(input?.verbosity),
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
    folderTemplate: (input?.folderTemplate ?? '').trim() || undefined,
    courseAliases: normalizeCourseAliases(input?.courseAliases),
    cleanHumanNoise: Boolean(input?.cleanHumanNoise),
    shortenWeekLabels: Boolean(input?.shortenWeekLabels),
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
 * Shorten "Week 1", "Week 05: Topic", "Week 01What is AI", or arbitrary multi-week chains
 * like "Week 3 & Week 5 - Topic", "Weeks 3, 4 & 5 Topic", or "Week 3-6: Topic" into readable
 * "W01", "W05 - Topic", "W03 & W05 - Topic", "W03, W04 & W05 - Topic", or "W03-W06 - Topic"
 * (respecting the chosen separator when followed by a title).
 */
export function shortenWeekLabel(raw: string, separator = ' - '): string {
  if (!raw) return raw;
  const sep = separator || ' - ';
  const pad2 = (n: string) => `W${String(Number(n)).padStart(2, '0')}`;

  // 1. Multi-week chains: "Week 3, Week 4 & Week 5", "Weeks 1, 2, and 4", "Week 3 & Week 6", "Week 3-6".
  const multiRe =
    /\bWeeks?\s*0*(\d{1,2})((?:\s*(?:,\s*(?:and\s+|&\s*)?|&|and|[-–—])\s*(?:Weeks?\s*)?0*\d{1,2})+)(?:\s*[-:–—]\s*|\s+(?=\S)|(?=[A-Z][a-z]))?/gi;
  let out = raw.replace(multiRe, (match, firstNum: string, tail: string, offset: number, full: string) => {
    const parts: string[] = [pad2(firstNum)];
    const segRe = /\s*(,\s*(?:and\s+|&\s*)?|&|and|[-–—])\s*(?:Weeks?\s*)?0*(\d{1,2})/gi;
    let m: RegExpExecArray | null;
    while ((m = segRe.exec(tail)) !== null) {
      const rawJoin = m[1]!.trim().toLowerCase();
      const num = pad2(m[2]!);
      if (rawJoin === '-' || rawJoin === '–' || rawJoin === '—') {
        parts.push(`-${num}`);
      } else if (rawJoin === '&' || rawJoin === 'and') {
        parts.push(` & ${num}`);
      } else if (rawJoin.includes('&') || rawJoin.includes('and')) {
        parts.push(` & ${num}`);
      } else {
        parts.push(`, ${num}`);
      }
    }
    const code = parts.join('');
    const after = full.slice(offset + match.length);
    return after.trim().length > 0 ? `${code}${sep}` : code;
  });

  // 2. Single-week labels: "Week 1", "Week 05: Topic", "Week 01What is AI".
  out = out.replace(
    /\bWeek\s*0*(\d{1,2})(?:\s*[-:–—]\s*|\s+(?=\S)|(?=[A-Z][a-z]))?/gi,
    (match, numStr: string, offset: number, full: string) => {
      const code = pad2(numStr);
      const after = full.slice(offset + match.length);
      return after.trim().length > 0 ? `${code}${sep}` : code;
    },
  );

  return out
    .replace(/\s*-\s*-\s*/g, ' - ')
    .replace(/_{2,}/g, '_')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const ACADEMIC_ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bIntroduction\b/gi, 'Intro'],
  [/\bAssignments\b/gi, 'Assigns'],
  [/\bAssignment\b/gi, 'Assign'],
  [/\bAssessments?\b/gi, 'Assess'],
  [/\bPresentations?\b/gi, 'Slides'],
  [/\bLectures\b/gi, 'Lecs'],
  [/\bLecture\b/gi, 'Lec'],
  [/\bTutorials\b/gi, 'Tuts'],
  [/\bTutorial\b/gi, 'Tut'],
  [/\bWorkshops\b/gi, 'Wkshps'],
  [/\bWorkshop\b/gi, 'Wkshp'],
  [/\bLaboratory\b/gi, 'Lab'],
  [/\bSemester\b/gi, 'Sem'],
  [/\bSession\b/gi, 'Sess'],
  [/\bDocuments\b/gi, 'Docs'],
  [/\bDocument\b/gi, 'Doc'],
  [/\bSubmissions\b/gi, 'Subs'],
  [/\bSubmission\b/gi, 'Sub'],
  [/\bFeedback\b/gi, 'FB'],
  [/\bModule\b/gi, 'Mod'],
  [/\bChapter\b/gi, 'Ch'],
  [/\bSection\b/gi, 'Sec'],
  [/\bMaterials\b/gi, 'Mats'],
  [/\bResources\b/gi, 'Res'],
];

/**
 * Conservatively abbreviate verbose academic words on non-code folders & document titles.
 */
export function abbreviateAcademicTerms(raw: string): string {
  if (!raw) return raw;
  let out = raw;
  for (const [re, rep] of ACADEMIC_ABBREVIATIONS) {
    out = out.replace(re, rep);
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function escapeRegExpSimple(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip a redundant leading parent prefix (course shortname or parent section/week label)
 * from a child filename when enough descriptive text remains (>= 4 chars).
 */
export function stripRedundantParentPrefix(
  stem: string,
  parents: { courseShortName?: string; sectionTitle?: string; subsectionTitle?: string },
): string {
  let s = stem.trim();
  if (!s) return s;
  const candidates: string[] = [];
  if (parents.courseShortName?.trim()) candidates.push(parents.courseShortName.trim());
  if (parents.sectionTitle?.trim()) {
    const sec = parents.sectionTitle.trim();
    candidates.push(sec);
    // Only strip a single "Week X" / "WX" prefix if the parent section is a single-week section
    // (keep "Week 3" / "Week 5" on files inside a combined "Week 3 & Week 5" / "Weeks 3, 4 & 5" section!).
    const isMultiWeek = /\bWeeks?\s*0*\d{1,2}\s*(?:,|&|and|[-–—])\s*(?:Weeks?\s*)?0*\d{1,2}\b/i.test(sec);
    if (!isMultiWeek) {
      const weekMatch = sec.match(/\b(?:Week\s*0*(\d{1,2})|W0*(\d{1,2}))\b/i);
      if (weekMatch) {
        const n = Number(weekMatch[1] ?? weekMatch[2]);
        candidates.push(`Week ${n}`, `Week ${String(n).padStart(2, '0')}`, `W${n}`, `W${String(n).padStart(2, '0')}`);
      }
    }
  }
  if (parents.subsectionTitle?.trim()) candidates.push(parents.subsectionTitle.trim());

  for (const prefix of candidates) {
    if (prefix.length < 2) continue;
    const re = new RegExp(`^${escapeRegExpSimple(prefix)}(?:\\s*[-:_–—]\\s*|\\s+)`, 'i');
    if (re.test(s)) {
      const stripped = s.replace(re, '').trim();
      if (stripped.length >= 4) {
        s = stripped;
      }
    }
  }
  return s;
}

const FILLER_WORDS_RE = /\b(?:and|the|for|of|with|in|on|to|a|an)\b/gi;

/**
 * Trim a stem cleanly on a word boundary so filenames/folders don't get chopped mid-word.
 */
export function trimStemAtWordBoundary(raw: string, maxLen: number): string {
  const s = raw.trim();
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  let out = lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice;
  out = out.replace(/[\s,;:.\-_–—/]+$/g, '').trim();
  if ((out.match(/\(/g) ?? []).length > (out.match(/\)/g) ?? []).length) {
    out = out.replace(/\s*\([^)]*$/, '').trim();
  }
  if ((out.match(/\[/g) ?? []).length > (out.match(/\]/g) ?? []).length) {
    out = out.replace(/\s*\[[^\]]*$/, '').trim();
  }
  out = out.replace(/[\s,;:.\-_–—/]+$/g, '').trim();
  // Avoid awkward dangling trailing prepositions/articles/conjunctions when truncated
  // (e.g. "00 Welcome to Artificial Intelligence for" -> "00 Welcome to Artificial Intelligence").
  const DANGLING_TAIL_RE = /\s+(?:for|of|to|in|on|at|by|with|from|and|or|the|a|an|as|&)$/i;
  while (DANGLING_TAIL_RE.test(out)) {
    const candidate = out.replace(DANGLING_TAIL_RE, '').replace(/[\s,;:.\-_–—/]+$/g, '').trim();
    if (!candidate.includes(' ')) break;
    out = candidate;
  }
  return out || slice.trim();
}

/**
 * Apply the active NamingVerbosity level (full -> balanced -> compact -> minimal)
 * to a folder name or non-code filename stem. Always protects code/data extensions.
 */
export function applyVerbosityToStem(
  raw: string,
  verbosity: NamingVerbosity,
  options: {
    isFolder?: boolean;
    ext?: string;
    separator?: string;
    shortenWeekLabels?: boolean;
    parents?: { courseShortName?: string; sectionTitle?: string; subsectionTitle?: string };
  } = {},
): string {
  const profile = getVerbosityProfile(verbosity);
  let s = raw.trim();
  if (!s) return s;

  const isCode = !options.isFolder && isCodeOrDataExtension(options.ext);
  if (isCode) {
    return s;
  }

  if (verbosity !== 'full' && profile.stripParentPrefix && !options.isFolder && options.parents) {
    s = stripRedundantParentPrefix(s, options.parents);
  }
  if (options.shortenWeekLabels) {
    s = shortenWeekLabel(s, options.separator);
  }
  if (verbosity === 'full') {
    return s;
  }
  if (profile.abbreviateAcademic) {
    s = abbreviateAcademicTerms(s);
  }
  if (profile.dropFillerWords && s.length > 24) {
    const compacted = s
      .replace(FILLER_WORDS_RE, ' ')
      .replace(/\s*-\s*-\s*/g, ' - ')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s-]+|[\s-]+$/g, '')
      .trim();
    if (compacted.length >= 6) s = compacted;
  }

  const maxLen = options.isFolder
    ? profile.folderMaxLength
    : Math.max(12, profile.fileMaxLength - (options.ext?.length ?? 0));
  return trimStemAtWordBoundary(s, maxLen);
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

/**
 * Deterministically suggest a concise, human-readable short alias for a Moodle course
 * (100% offline, 0 requests). Strips academic year/degree/term boilerplate and abbreviates
 * verbose academic terms while preserving mixed-case proper nouns (NVidia, PyTorch, macOS,
 * JavaScript) and all-caps acronyms (AI, GPU, CUDA, NLP, CNN).
 */
export function suggestShortCourseAlias(fullname: string, shortname?: string, maxLen = 28): string {
  const rawFull = (fullname ?? '').trim();
  const rawShort = (shortname ?? '').trim();
  if (rawShort && rawShort.length <= 16 && !/[_]{2,}|20\d{2}[-_/]\d{2}/.test(rawShort)) {
    return sanitizeSegment(rawShort, { maxLength: maxLen, fallback: 'Course' });
  }
  let s = rawFull || rawShort || 'Course';
  s = s
    .replace(/\b20\d{2}\s*[-/]\s*(?:20)?\d{2}\b/g, ' ')
    .replace(/\((?:\s*(?:Hons|Term\s*\d+|Sem(?:ester)?\s*\d+|Fall|Spring|Summer|Winter|20\d{2}[-/]?\d{0,4})\s*)\)/gi, ' ')
    .replace(/\b(?:BSc|MSc|BA|MA|BEng|MEng|PhD)\s*(?:\(\s*Hons\s*\))?/gi, ' ')
    .replace(/\b(?:Term|Semester)\s*\d+\b/gi, ' ')
    .replace(/\s*[:–—]\s*/g, ' - ')
    .replace(/_/g, ' ')
    .replace(/\s*-\s*(?:-\s*)+/g, ' - ')
    .replace(/^[\s\-_]+|[\s\-_]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  s = abbreviateAcademicTerms(s);
  if (s.length > maxLen) {
    const noFillers = s
      .replace(FILLER_WORDS_RE, ' ')
      .replace(/\s*-\s*-\s*/g, ' - ')
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s-]+|[\s-]+$/g, '')
      .trim();
    if (noFillers.length >= 4) s = noFillers;
  }
  const trimmed = trimStemAtWordBoundary(s, maxLen);
  return sanitizeSegment(trimmed || rawFull || 'Course', { maxLength: maxLen, fallback: 'Course' });
}

export function resolveCourseShortLabel(
  courseId: number | string | undefined,
  courseName: string,
  courseShortName: string | undefined,
  naming: NamingSettings,
): string {
  const alias = courseId !== undefined ? naming.courseAliases?.[String(courseId)]?.trim() : undefined;
  if (alias) return alias;
  if (naming.courseLabelMode === 'custom' && naming.customCourseLabel) {
    return naming.customCourseLabel;
  }
  if (courseShortName?.trim()) return courseShortName.trim();
  return courseName;
}

export function resolveCourseLabel(
  courseName: string,
  courseShortName: string | undefined,
  naming: NamingSettings,
  courseId?: number | string,
): string {
  const alias = courseId !== undefined ? naming.courseAliases?.[String(courseId)]?.trim() : undefined;
  if (alias && naming.courseLabelMode !== 'fullname') {
    return alias;
  }
  if (naming.courseLabelMode === 'custom' && naming.customCourseLabel) {
    return naming.customCourseLabel;
  }
  if (naming.courseLabelMode === 'shortname') {
    return alias || courseShortName?.trim() || courseName;
  }
  return courseName;
}

function splitFolderTemplate(folderTemplate?: string): { courseTpl: string; sectionTpl: string } {
  const raw = (folderTemplate ?? '').trim();
  if (!raw) return { courseTpl: '', sectionTpl: '' };
  const parts = raw.split('/').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return { courseTpl: parts[0]!, sectionTpl: parts[1]! };
  }
  if (/\{course/i.test(parts[0] ?? '')) {
    return { courseTpl: parts[0]!, sectionTpl: '' };
  }
  return { courseTpl: '', sectionTpl: parts[0] ?? '' };
}

/**
 * Compute the sanitized course root folder name using the active NamingSettings & verbosity.
 * Honors `folderTemplate` (e.g. `{course_short}/...`), per-course `courseAliases`, and `verbosity`.
 */
export function resolveCourseFolderName(
  courseName: string,
  courseShortName: string | undefined,
  rawNaming?: Partial<NamingSettings>,
  cleanup?: Partial<CleanupSettings>,
  fallback = 'course',
  courseId?: number | string,
): string {
  const naming = resolveNamingSettings(rawNaming);
  const profile = getVerbosityProfile(naming.verbosity);
  const shortLabel = resolveCourseShortLabel(courseId, courseName, courseShortName, naming);
  const { courseTpl } = splitFolderTemplate(naming.folderTemplate);

  if (courseTpl) {
    const rendered = renderCustomTemplate(courseTpl, {
      course: courseName,
      courseShort: shortLabel,
      section: '',
      subsection: '',
      week: '',
      index: '',
      title: courseName,
      orig: courseName,
      date: '',
    });
    const cleaned = naming.cleanHumanNoise ? cleanHumanErrorNoise(rendered || courseName, { isFolder: true }) : rendered || courseName;
    return sanitizeSegment(cleaned, { maxLength: profile.folderMaxLength, fallback });
  }

  let rawLabel = courseName;
  const alias = courseId !== undefined ? naming.courseAliases?.[String(courseId)]?.trim() : undefined;
  if (alias) {
    rawLabel = alias;
  } else if (naming.courseLabelMode === 'custom' && naming.customCourseLabel) {
    rawLabel = naming.customCourseLabel;
  } else if ((naming.courseLabelMode === 'shortname' || profile.preferShortCourseFolder) && courseShortName?.trim()) {
    rawLabel = courseShortName.trim();
  }
  if (cleanup?.cleanGluedPrefixes) {
    rawLabel = fixGluedAcademicPrefixes(rawLabel);
  }
  if (naming.cleanHumanNoise) {
    rawLabel = cleanHumanErrorNoise(rawLabel, { isFolder: true });
  }
  if (naming.verbosity !== 'full' || naming.shortenWeekLabels) {
    rawLabel = applyVerbosityToStem(rawLabel, naming.verbosity, {
      isFolder: true,
      separator: naming.separator,
      shortenWeekLabels: naming.shortenWeekLabels,
    });
  }
  return sanitizeSegment(rawLabel, { maxLength: profile.folderMaxLength, fallback });
}

export function formatFolderSegment(
  rawTitle: string,
  orderIndex: number | undefined,
  naming: NamingSettings,
  cleanup?: Partial<CleanupSettings>,
): string {
  const profile = getVerbosityProfile(naming.verbosity);
  let title = rawTitle || 'Folder';
  if (cleanup?.cleanGluedPrefixes) {
    title = fixGluedAcademicPrefixes(title);
  }
  let cleaned = naming.cleanHumanNoise ? cleanHumanErrorNoise(title, { isFolder: true }) : title;
  if (naming.verbosity !== 'full' || naming.shortenWeekLabels) {
    cleaned = applyVerbosityToStem(cleaned, naming.verbosity, {
      isFolder: true,
      separator: naming.separator,
      shortenWeekLabels: naming.shortenWeekLabels,
    });
  }

  const { sectionTpl } = splitFolderTemplate(naming.folderTemplate);
  if (sectionTpl) {
    const idxNum = orderIndex !== undefined && orderIndex >= 0 ? orderIndex : undefined;
    const rendered = renderCustomTemplate(sectionTpl, {
      course: '',
      courseShort: '',
      section: cleaned,
      subsection: cleaned,
      week: extractWeekNumber(rawTitle, naming.indexPadWidth),
      index: idxNum !== undefined ? padIndex(idxNum, naming.indexPadWidth) : '',
      indexNum: idxNum,
      title: cleaned,
      orig: cleaned,
      date: '',
    });
    return sanitizeSegment(rendered || cleaned, { maxLength: profile.folderMaxLength, fallback: 'folder' });
  }

  const hasIndex = naming.indexFolders && orderIndex !== undefined && orderIndex >= 0;
  const prefix = hasIndex ? padIndex(orderIndex!, naming.indexPadWidth) : '';
  const bodyMax = hasIndex ? Math.max(12, profile.folderMaxLength - prefix.length - 1) : profile.folderMaxLength;
  const trimmedBody = naming.verbosity !== 'full' ? trimStemAtWordBoundary(cleaned, bodyMax) : cleaned;
  const base = sanitizeSegment(trimmedBody, { maxLength: bodyMax, fallback: 'folder' });
  if (!hasIndex) {
    return base;
  }
  return sanitizeSegment(`${prefix} ${base}`, { maxLength: profile.folderMaxLength, fallback: prefix });
}

export interface FileNameContext {
  courseId?: number | string;
  courseName: string;
  courseShortName?: string;
  sectionTitle?: string;
  subsectionTitle?: string;
  orderIndex?: number;
  siteTitle: string;
  originalFilename?: string;
  ext?: string; // includes dot, e.g. ".pdf"
  isMetaFile?: boolean;
  /** Optional Moodle date (ISO or raw) used by the `{date}` custom template token. */
  moodleDate?: string;
}

/**
 * Extract a zero-padded week number (or range like "03-04" for "Week 3 & Week 4")
 * from a section title. Returns empty string when the section has no week number (e.g. "General").
 */
export function extractWeekNumber(sectionTitle?: string, padWidth: 2 | 3 = 2): string {
  if (!sectionTitle) return '';
  const multi = sectionTitle.match(
    /\bWeeks?\s*0*(\d{1,2})((?:\s*(?:,\s*(?:and\s+|&\s*)?|&|and|[-–—])\s*(?:Weeks?\s*)?0*\d{1,2})+)/i,
  );
  if (multi?.[1] && multi?.[2]) {
    const nums = [multi[1], ...Array.from(multi[2].matchAll(/\d{1,2}/g), (x) => x[0])];
    const first = String(Number(nums[0])).padStart(padWidth, '0');
    const last = String(Number(nums[nums.length - 1])).padStart(padWidth, '0');
    return `${first}-${last}`;
  }
  const m = sectionTitle.match(/\b(?:Week\s*0*(\d{1,2})|W0*(\d{1,2}))(?:\b|(?=[A-Z][a-z]))/i);
  const raw = m?.[1] ?? m?.[2];
  if (!raw) return '';
  return String(Number(raw)).padStart(padWidth, '0');
}

const KNOWN_TEMPLATE_TOKEN_RE =
  /^\{(?:course(?:_short)?|section|subsection|week(?:[\s_]*no\.?)?|index|title|file|orig|date)(?::(?:short|\d{1,3}))?\}$/i;

/**
 * Validate a user-supplied custom filename template and return human-readable warnings
 * for common human errors (e.g. missing `{file}`/`{orig}`/`{title}` or typo'd `{token}` names).
 */
export function validateCustomTemplate(template?: string): string[] {
  const t = (template ?? '').trim();
  if (!t) return [];
  const warnings: string[] = [];
  if (!/\{(?:file|title|orig)(?::(?:short|\d{1,3}))?\}/i.test(t)) {
    warnings.push('Missing {file} (or {orig} / {title}) — files in the same folder will collide as (2), (3).');
  }
  const unknown: string[] = [];
  for (const match of t.matchAll(/\{[^}]*\}/g)) {
    if (!KNOWN_TEMPLATE_TOKEN_RE.test(match[0])) {
      unknown.push(match[0]);
    }
  }
  if (unknown.length > 0) {
    warnings.push(
      `Unknown token(s): ${unknown.join(', ')}. Supported: {course}, {course_short}, {section}, {subsection}, {week}, {index}, {file}, {orig}, {date} (+ optional :short or :40).`,
    );
  }
  return warnings;
}

function extractIsoDateOnly(raw?: string): string {
  if (!raw) return '';
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return m?.[1] ?? '';
}

function applyTokenModifier(value: string, modifier?: string): string {
  if (!value || !modifier) return value;
  const mod = modifier.toLowerCase();
  if (mod === 'short') {
    return trimStemAtWordBoundary(abbreviateAcademicTerms(value), 36);
  }
  const num = Number(mod);
  if (Number.isInteger(num) && num >= 4) {
    return trimStemAtWordBoundary(value, Math.min(120, num));
  }
  return value;
}

/**
 * Render a user-supplied custom filename or folder template with inline modifiers
 * (`:short`, `:<N>`, `{index:3}`) and smart empty-token collapsing.
 */
export function renderCustomTemplate(
  template: string,
  tokens: {
    course: string;
    courseShort?: string;
    section: string;
    subsection: string;
    week: string;
    index: string;
    indexNum?: number;
    title: string;
    orig?: string;
    date: string;
  },
): string {
  const resolveToken = (rawName: string, modifier?: string): string => {
    const name = rawName.toLowerCase().trim();
    if (name === 'index') {
      if (tokens.indexNum !== undefined && modifier && /^\d+$/.test(modifier)) {
        const w = Math.max(1, Math.min(4, Number(modifier)));
        return String(Math.max(0, Math.floor(tokens.indexNum))).padStart(w, '0');
      }
      return tokens.index;
    }
    let val = '';
    if (name === 'course') val = tokens.course;
    else if (name === 'course_short') val = tokens.courseShort || tokens.course;
    else if (name === 'section') val = tokens.section;
    else if (name === 'subsection') val = tokens.subsection;
    else if (/^week(?:[\s_]*no\.?)?$/.test(name)) val = tokens.week;
    else if (name === 'title' || name === 'file') val = tokens.title;
    else if (name === 'orig') val = tokens.orig || tokens.title;
    else if (name === 'date') val = tokens.date;
    else return `{${rawName}${modifier ? `:${modifier}` : ''}}`;

    return applyTokenModifier(val, modifier);
  };

  const out = template.replace(
    /((?:\b[A-Za-z]{1,3}|#)?)?\{([^}:]+)(?::([^}]+))?\}/g,
    (fullMatch, gluedPrefix: string | undefined, rawName: string, modifier: string | undefined) => {
      const resolved = resolveToken(rawName, modifier);
      if (resolved === `{${rawName}${modifier ? `:${modifier}` : ''}}`) {
        return fullMatch;
      }
      if (!resolved) {
        return '';
      }
      return `${gluedPrefix ?? ''}${resolved}`;
    },
  );

  return out
    .replace(/\s*-\s*(?:-\s*)+/g, ' - ')
    .replace(/_{2,}/g, '_')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-_]+|[\s\-_]+$/g, '')
    .trim();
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

  const profile = getVerbosityProfile(naming.verbosity);
  if (naming.verbosity !== 'full' || naming.shortenWeekLabels) {
    baseStem = applyVerbosityToStem(baseStem, naming.verbosity, {
      isFolder: false,
      ext,
      separator: naming.separator,
      shortenWeekLabels: naming.shortenWeekLabels,
      parents: {
        courseShortName: ctx.courseShortName,
        sectionTitle: ctx.sectionTitle,
        subsectionTitle: ctx.subsectionTitle,
      },
    });
  }

  const courseLabel = resolveCourseLabel(ctx.courseName, ctx.courseShortName, naming, ctx.courseId);
  const courseShortLabel = resolveCourseShortLabel(ctx.courseId, ctx.courseName, ctx.courseShortName, naming);
  const origStem = ctx.originalFilename ? splitStemAndExt(ctx.originalFilename).stem || baseStem : baseStem;
  const rawIndexStr =
    ctx.orderIndex !== undefined && ctx.orderIndex > 0
      ? padIndex(ctx.orderIndex, naming.indexPadWidth)
      : '';
  const indexStr = naming.indexFiles ? rawIndexStr : '';

  const isCode = isCodeOrDataExtension(ext);
  const maxFileLen = isCode ? 120 : profile.fileMaxLength;

  if (naming.customTemplate) {
    const rendered = renderCustomTemplate(naming.customTemplate, {
      course: courseLabel,
      courseShort: courseShortLabel,
      section: ctx.sectionTitle ?? '',
      subsection: ctx.subsectionTitle ?? '',
      week: extractWeekNumber(ctx.sectionTitle, naming.indexPadWidth),
      index: rawIndexStr,
      indexNum: ctx.orderIndex !== undefined && ctx.orderIndex > 0 ? ctx.orderIndex : undefined,
      title: baseStem,
      orig: origStem,
      date: extractIsoDateOnly(ctx.moodleDate),
    });
    const stem = rendered || baseStem;
    return sanitizeSegment(`${stem}${ext}`, { isFile: true, maxLength: maxFileLen, fallback: `file${ext}` });
  }

  const parts: string[] = [];
  if (naming.prefixWithCourse && courseLabel) {
    parts.push(courseLabel);
  }
  const titleWithIndex = indexStr ? `${indexStr} ${baseStem}` : baseStem;
  parts.push(titleWithIndex);

  const sep = naming.separator;
  const stem = parts.length > 1 ? parts.join(sep) : parts[0]!;
  return sanitizeSegment(`${stem}${ext}`, { isFile: true, maxLength: maxFileLen, fallback: `file${ext}` });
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
  const courseFolder = resolveCourseFolderName('Intro to AI', 'AI101', naming, cleanup);
  const sec1 = formatFolderSegment('Week 1', 1, naming, cleanup);
  const secVerbose = formatFolderSegment('Week 01What is AI', 1, naming, cleanup);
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
      moodleDate: '2026-09-14T10:30:00.000Z',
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
      siteTitle: 'AI101 - Week 1 - Course Assignment Document',
      originalFilename: 'handbook_2026.pdf',
      ext: '.pdf',
      moodleDate: '2026-09-18T14:00:00.000Z',
    },
    naming,
    cleanup,
  );

  const sample3 = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 01What is AI',
      subsectionTitle: 'Lectures',
      orderIndex: 3,
      siteTitle: 'Copy of Lecture 1 Notes (2) - copy__FINAL_final',
      originalFilename: 'Copy (2) of lec1_notes (1)_copy.pdf',
      ext: '.pdf',
      moodleDate: '2026-09-20T09:00:00.000Z',
    },
    naming,
    cleanup,
  );

  const secGeneral = formatFolderSegment('General', 0, naming, cleanup);
  const sampleGeneral = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'General',
      orderIndex: 1,
      siteTitle: 'Course Syllabus',
      originalFilename: 'syllabus.pdf',
      ext: '.pdf',
      moodleDate: '2026-09-01T08:00:00.000Z',
    },
    naming,
    cleanup,
  );

  return [
    { label: 'Subsection file', path: `${courseFolder}/${sec1}/${sub1}/${sample1}` },
    { label: 'Folder attachment', path: `${courseFolder}/${sec1}/${folder1}/${sample2}` },
    { label: 'Messy filename & prefix test', path: `${courseFolder}/${secVerbose}/${sub1}/${sample3}` },
    { label: 'General section (no week #)', path: `${courseFolder}/${secGeneral}/${sampleGeneral}` },
  ];
}
