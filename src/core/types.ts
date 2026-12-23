export type FetchMode = 'ajax-session' | 'dom-fallback' | 'mobile-api';

export type ItemKind =
  | 'file'
  | 'markdown'
  | 'html'
  | 'link';

export type ModuleKind =
  | 'resource'
  | 'folder'
  | 'assign'
  | 'page'
  | 'url'
  | 'quiz'
  | 'book'
  | 'forum'
  | 'lesson'
  | 'workshop'
  | 'label'
  | 'section_summary'
  | 'course_summary'
  | 'description_link'
  | 'other';

export type FileNameSource = 'site' | 'original';
export type CourseLabelMode = 'fullname' | 'shortname' | 'custom';
export type NamingVerbosity = 'full' | 'balanced' | 'compact' | 'minimal';

export interface NamingSettings {
  /** 'site' keeps the Moodle display title; 'original' prefers the server filename (Content-Disposition). */
  fileNameSource: FileNameSource;
  /** Naming verbosity level from most verbose ('full') to shortest ('minimal') for Windows MAX_PATH friendliness. */
  verbosity: NamingVerbosity;
  /** Prefix sections, subsections, and activity folders with Moodle display order (e.g. "01 Week 1"). */
  indexFolders: boolean;
  /** Prefix individual files with Moodle display order (e.g. "01 Slides.pdf"). */
  indexFiles: boolean;
  /** Zero-padding width for indices (2 -> "01", 3 -> "001"). */
  indexPadWidth: 2 | 3;
  /** Prefix filenames with the course label (layered on top of indexing / fileNameSource). */
  prefixWithCourse: boolean;
  /** Which course label to use for the course prefix / {course} token. */
  courseLabelMode: CourseLabelMode;
  /** Custom label used when courseLabelMode is 'custom'. */
  customCourseLabel: string;
  /** Separator used between layered filename parts (e.g. " - ", "_", " "). */
  separator: string;
  /** Optional custom filename template. When blank, defaults to "{file}".
   * Supports {course}, {course_short}, {section}, {subsection}, {week}, {index}, {index:3}, {file}/{title}, {orig}, {date},
   * plus optional :short or :<maxLen> modifiers (e.g. {file:40}, {section:short}).
   */
  customTemplate: string;
  /** Optional folder schema template for Course/Section layout (e.g. "{course_short}/{index} {section}"). Blank uses default. */
  folderTemplate?: string;
  /** Optional per-course custom short alias map (keyed by String(courseId), e.g. { "42": "NVidia DL" }). */
  courseAliases?: Record<string, string>;
  /** Clean accidental copy-paste noise like "(1)", "(2)", "Copy of", "_copy", or repeated separators. */
  cleanHumanNoise: boolean;
  /** Opt-in: shorten "Week XX" / "Week X & Week Y" labels to "WXX" / "WXX & WYY" (default: false). */
  shortenWeekLabels: boolean;
}

export interface CleanupSettings {
  /** Add read-only duplicate badges (e.g. "same file as Week 03") in <Section> Index.md (default: true). */
  markDuplicates: boolean;
  /** Clean Markdown formatting noise (NBSP, trailing blank-line spaces, loose lists, escaped bold list dots) while keeping code blocks & 2-space line breaks intact (default: false). */
  cleanMarkdownBody: boolean;
  /** Replace underscores with spaces in generated Markdown # headings, skipping code/data filenames and backticks (default: false). */
  cleanHeadingUnderscores: boolean;
  /** Insert missing space after explicit academic prefixes like "Week 01What" -> "Week 01 What" without splitting camelCase (default: false). */
  cleanGluedPrefixes: boolean;
  /** Within each course, keep only the canonical (earliest-section, shallowest) copy of byte-identical non-code files and link later indexes to it (default: false). */
  dedupeFiles: boolean;
  /** Within the same section, suppress Label notes that duplicate a Forum post (>=90% similarity, >=120 chars, no unique extra links/files) (default: false). */
  dedupeSectionLabels: boolean;
}

export interface ContentFilters {
  resource: boolean;
  folder: boolean;
  assign: boolean;
  page: boolean;
  url: boolean;
  quiz: boolean;
  book: boolean;
  forum: boolean;
  lesson: boolean;
  workshop: boolean;
  summaries: boolean;
  labels: boolean;
  descriptionLinks: boolean;
}

export interface SiteProbe {
  baseUrl: string;
  reachable: boolean;
  siteName: string;
  moodleVersion: string | null;
  loginType: number | null;
  enableWebServices: boolean;
  enableMobileWebService: boolean;
  recommendedMode: FetchMode;
  notes: string[];
}

export interface CourseSummary {
  id: number;
  fullname: string;
  shortname?: string;
  viewUrl: string;
  category?: string;
}

export interface CourseSectionNode {
  id: string;
  number: number;
  title: string;
  /** Nesting chain of sanitized folder names, e.g. ["01 Week 1", "Lectures"]. */
  pathParts: string[];
  parentId?: string;
  isSubsection: boolean;
  summaryHtml: string;
  /** Direct Moodle URL for this section/subsection (for quick side-by-side comparison). */
  viewUrl?: string;
}

export interface ArchiveItem {
  /** Stable unique identifier used in the incremental manifest. */
  key: string;
  courseId: number;
  courseName: string;
  courseShortName?: string;
  /** Display order within its parent section/module (1-based) for layered indexing. */
  orderIndex?: number;
  sectionPath: string[];
  sectionTitle?: string;
  subsectionTitle?: string;
  /** Optional activity subfolder inside the section (e.g. folder, assign, quiz, book). */
  moduleFolder?: string;
  moduleId?: string;
  moduleType: ModuleKind;
  kind: ItemKind;
  title: string;
  /** Relative path within course folder (before filename collision resolution). */
  relativePath: string;
  /** Remote URL to fetch (for files or deferred link target lookup). */
  url?: string;
  /** Pre-rendered text content (for markdown, html, or .url files). */
  content?: string;
  /** Content hash for change detection on generated markdown/html/link files. */
  contentHash?: string;
  /** Known size in bytes if reported by Moodle or pre-rendered. */
  sizeBytes?: number;
  /** Moodle creation, upload, or last-modified date (ISO 8601 when parseable, else cleaned date string). */
  moodleDate?: string;
  /** Extra status/warnings discovered during scanning. */
  warning?: string;
  /** Optional file name hint when the server must supply the final name via Content-Disposition. */
  filenameFromResponse?: boolean;
  /** True for generated metadata files (summaries/descriptions) that keep leading "_" sorting. */
  isMetaFile?: boolean;
  /** Structured assessment metadata (populated for assignments to build Obsidian deadline/status indexes). */
  assessmentMeta?: {
    submitted: boolean | null;
    submissionStatus: string;
    grade: string;
    deadlines: Array<{ label: string; value: string }>;
  };
}

export interface NotedFormItem {
  sectionPath: string[];
  title: string;
  moduleType: string;
  /** Optional custom note (e.g. "empty forum — no posts"). Defaults to form/poll note when omitted. */
  note?: string;
}

export interface CourseScanResult {
  course: CourseSummary;
  source: 'ajax' | 'dom';
  courseSummaryHtml?: string;
  /** Detected Moodle built-in "Download course content" bulk-ZIP endpoint (`downloadcontent.php`), if enabled on this site. */
  downloadContentUrl?: string;
  /** Optional in-memory parsed Moodle course ZIP (non-JSON-serialized runtime cache reused by syncCourses). */
  courseZip?: unknown;
  sections: CourseSectionNode[];
  items: ArchiveItem[];
  /** Form/poll modules (feedback, choice, survey, questionnaire) noted unlinked in indexes. */
  notedForms?: NotedFormItem[];
  warnings: string[];
  scannedAt: string;
}

export interface DryRunCourseReport {
  courseId: number;
  courseName: string;
  source: 'ajax' | 'dom';
  /** True when Moodle's built-in "Download course content" bulk-ZIP endpoint was detected on the course page. */
  downloadContentAvailable?: boolean;
  totalItems: number;
  newItems: number;
  modifiedItems: number;
  /** Items whose local file will be renamed/upgraded in-place to match changed naming/format settings (0 re-downloads). */
  migratedItems: number;
  unchangedItems: number;
  /** True when the active naming/link format differs from the previously synced archive format. */
  formatChanged: boolean;
  sectionCount: number;
  subsectionCount: number;
  knownBytes: number;
  byModuleType: Record<string, number>;
  byKind: Record<string, number>;
  warnings: string[];
}

export interface DuplicateGroupReport {
  courseName: string;
  /** Canonical POSIX relative path kept on disk. */
  kept: string;
  /** Duplicate POSIX relative paths detected (either linked/removed or marked read-only). */
  duplicates: string[];
  action: 'deduplicated' | 'marked';
}

export interface DownloadProgressEvent {
  phase: 'start' | 'item-start' | 'item-done' | 'item-skip' | 'item-migrate' | 'item-error' | 'complete';
  completed: number;
  total: number;
  bytesWritten: number;
  /** Running count of brand-new files saved so far in this sync. */
  newCount?: number;
  /** Running count of existing files whose content was updated so far in this sync. */
  updatedCount?: number;
  /** Running count of files upgraded/renamed locally so far in this sync. */
  migratedCount?: number;
  /** Running count of unchanged or size-capped skipped files so far in this sync. */
  skippedCount?: number;
  /** Running count of failed items so far in this sync. */
  failedCount?: number;
  item?: ArchiveItem;
  savedPath?: string;
  /** Previous relative path when an item was renamed/upgraded to a new naming format. */
  previousPath?: string;
  /** Reason a file/note was written: new file, content update, or naming/format upgrade. */
  changeKind?: 'new' | 'updated' | 'format-upgraded';
  /** Reason an item was skipped (e.g. 'unchanged' or 'exceeds-size-limit'). */
  skipReason?: 'unchanged' | 'exceeds-size-limit';
  error?: string;
}

export interface SyncOptions {
  outDir: string;
  dryRun?: boolean;
  concurrency?: number;
  /** Optional per-file download size limit in MiB (0 or omitted = unlimited). */
  maxFileSizeMb?: number;
  force?: boolean;
  /** When Moodle's built-in "Download course content" ZIP is available, download 1 bulk ZIP per course instead of individual file GETs. */
  useCourseZip?: boolean;
  linkFormat?: 'url' | 'html';
  includeHtmlSnapshots?: boolean;
  useLongPaths?: boolean;
  naming?: Partial<NamingSettings>;
  cleanup?: Partial<CleanupSettings>;
  selectedKeys?: string[];
  onProgress?: (event: DownloadProgressEvent) => void;
  signal?: AbortSignal;
}

export interface SyncSummary {
  dryRun: boolean;
  outDir: string;
  courses: DryRunCourseReport[];
  /** Total files written (new + updated). */
  downloaded: number;
  /** Existing files whose content changed and were overwritten/updated. */
  updated: number;
  /** Items upgraded/renamed locally to a new naming or link format without re-downloading. */
  migrated: number;
  /** Stale legacy files or verified byte-identical duplicates purged during sync. */
  purged: number;
  /** Cross-section byte-identical files collapsed to a canonical copy when dedupeFiles is enabled. */
  deduplicated: number;
  /** Files skipped because they exceeded the configured maxFileSizeMb limit. */
  skippedLarge: number;
  skipped: number;
  failed: number;
  bytesWritten: number;
  /** Per-course summary of detected duplicate groups showing which canonical file was kept. */
  duplicateGroups: DuplicateGroupReport[];
  /** Number of Course Bulk-ZIP downloads (downloadcontent.php) used in this sync. */
  courseZipsUsed?: number;
  /** Number of Folder Bulk-ZIP downloads (download_folder.php) used in this sync. */
  folderZipsUsed?: number;
  /** Number of files extracted directly from Course/Folder Bulk ZIPs (0 individual file GETs). */
  zipExtracted?: number;
  /** Number of files that fell back to individual HTTP GET despite a Course/Folder ZIP being loaded. */
  zipMissed?: number;
  /** Exact HTTP request delta issued during this sync run (excluding prior session requests). */
  requestsUsed?: { get: number; post: number; total: number };
  errors: Array<{ key: string; title: string; url?: string; error: string }>;
  durationMs: number;
}

export interface ManifestEntry {
  key: string;
  courseId: number;
  relativePath: string;
  savedPath: string;
  /** Original server filename (Content-Disposition / URL basename) for offline format re-naming. */
  originalFilename?: string;
  url?: string;
  contentHash?: string;
  /** SHA-1 hash of the saved file bytes (used for per-course duplicate detection & deduplication). */
  fileSha1?: string;
  /** Canonical POSIX relative path when this item was deduplicated onto an earlier-section copy. */
  duplicateOf?: string;
  sizeBytes: number;
  etag?: string;
  lastModified?: string;
  /** Moodle creation, upload, or last-modified date (ISO 8601 when parseable, else cleaned date string). */
  moodleDate?: string;
  downloadedAt: string;
}

export interface ArchiveManifest {
  version: 1;
  baseUrl: string;
  updatedAt: string;
  /** Deterministic fingerprint of the last-used naming & linkFormat settings. */
  formatSignature?: string;
  entries: Record<string, ManifestEntry>;
}
