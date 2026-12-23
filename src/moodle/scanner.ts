import * as cheerio from 'cheerio';
import fs from 'node:fs/promises';
import path from 'node:path';
import { detectAccessWarning, isLoginPageHtml, type MoodleClient } from './client.js';
import { describeError, redactUrl } from '../core/logger.js';
import {
  computeFormatSignature,
  getRawHtmlDir,
  loadCourseAudit,
  saveRawMoodleHtml,
  type CourseAuditEntry,
  type CourseAuditFile,
} from '../archive/manifest.js';
import {
  detectCourseDownloadContent,
  extractUrlFromZipModule,
  findModuleInMoodleZip,
  parseMoodleCourseZip,
  parseZipBuffer,
  type ParsedMoodleCourseZip,
} from './moodle-zip.js';
import {
  applyMarkdownCleanup,
  buildLinkExport,
  buildStandaloneHtml,
  formatMoodleDateShort,
  htmlToMarkdown,
  normalizeMoodleDate,
  normalizeMoodleHtmlForHash,
  safeHttpUrl,
  sha1,
  withMoodleSourceLink,
} from './html.js';
import {
  formatFolderSegment,
  formatLayeredFileName,
  resolveCleanupSettings,
  resolveContentFilters,
  resolveCourseFolderName,
  resolveNamingSettings,
} from '../archive/naming.js';
import { cleanLabel, joinRelativePath, safeDecodeSegment, sanitizeSegment, toFsPath } from '../core/paths.js';
import type {
  ArchiveItem,
  CleanupSettings,
  ContentFilters,
  CourseScanResult,
  CourseSectionNode,
  CourseSummary,
  ModuleKind,
  NamingSettings,
  NotedFormItem,
} from '../core/types.js';

interface RawStateSection {
  id: number | string;
  number?: number;
  title?: string;
  name?: string;
  component?: string | null;
  parentsectionid?: number | string | null;
  uservisible?: boolean;
  summary?: string;
  sectionurl?: string;
}

interface RawStateCm {
  id: number | string;
  name?: string;
  module?: string;
  modname?: string;
  url?: string;
  sectionid?: number | string;
  sectionnumber?: number;
  uservisible?: boolean;
}

export interface RawCourseFormatState {
  section?: RawStateSection[];
  cm?: RawStateCm[];
}

export interface DiscoveredModule {
  id: string;
  name: string;
  module: ModuleKind;
  rawModule: string;
  url?: string;
  sectionId: string;
  sectionPath: string[];
  sectionTitle?: string;
  subsectionTitle?: string;
  orderIndex: number;
  /** Upload/modified/opened date scraped from the course page DOM when Moodle shows it. */
  moodleDate?: string;
}

export interface ScanCourseOptions {
  expandActivities?: boolean;
  linkFormat?: 'url' | 'html';
  includeHtmlSnapshots?: boolean;
  naming?: Partial<NamingSettings>;
  filters?: Partial<ContentFilters>;
  cleanup?: Partial<CleanupSettings>;
  signal?: AbortSignal;
  /** Output directory containing existing course audits & `.audits/` (used with `skipKnownModules` and `saveRawHtml`). */
  outDir?: string;
  /** Skip re-expanding static modules (folder, page, url, book, lesson, workshop) already archived on disk. */
  skipKnownModules?: boolean;
  /** Save exact sesskey-redacted Moodle HTML pages & AJAX state into `<outDir>/.audits/raw-html/` (0 extra requests; default: true when outDir is set). */
  saveRawHtml?: boolean;
  /** When Moodle's built-in "Download course content" ZIP is available, fetch 1 bulk ZIP and reuse its static pages/folders/files. */
  useCourseZip?: boolean;
  /** True when forcing a full re-download (always permits Course Bulk ZIP even if an existing audit is present). */
  force?: boolean;
}

const STATIC_SKIPPABLE_MODULES = new Set<ModuleKind>(['folder', 'page', 'url', 'book', 'lesson', 'workshop']);

/**
 * Trim text cleanly on a word boundary without chopping words mid-character
 * or leaving unbalanced opening brackets/parentheses (e.g. "(dead" -> "").
 */
export function trimAtWordBoundary(raw: string, maxLen = 56): string {
  let text = cleanLabel(raw);
  if (!text) return '';
  if (text.length > maxLen) {
    const slice = text.slice(0, maxLen);
    const lastSpace = slice.lastIndexOf(' ');
    text = lastSpace >= Math.floor(maxLen * 0.45) ? slice.slice(0, lastSpace) : slice;
  }
  text = text.replace(/[\s,;:.\-_–—/]+$/g, '').trim();
  if ((text.match(/\(/g) ?? []).length > (text.match(/\)/g) ?? []).length) {
    text = text.replace(/\s*\([^)]*$/, '').trim();
  }
  if ((text.match(/\[/g) ?? []).length > (text.match(/\]/g) ?? []).length) {
    text = text.replace(/\s*\[[^\]]*$/, '').trim();
  }
  return text.replace(/[\s,;:.\-_–—/]+$/g, '').trim();
}

/**
 * Derive a clean, human-readable title for a Moodle Text/Media label from its HTML:
 * prefers a short heading or first bold phrase, otherwise trims the first sentence/line at a word boundary.
 */
export function buildCleanLabelTitle(labelHtml: string, fallback: string): string {
  const $ = cheerio.load(labelHtml);
  const heading = cleanLabel($('h1, h2, h3, h4, h5').first().text());
  if (heading && heading.length >= 3) {
    return trimAtWordBoundary(heading, 56) || fallback;
  }
  const firstStrong = cleanLabel($('p > strong, p > b, strong, b').first().text());
  if (firstStrong && firstStrong.length >= 4 && firstStrong.length <= 64) {
    return trimAtWordBoundary(firstStrong, 56) || fallback;
  }
  const firstBlock = cleanLabel($('p, li, div').first().text()) || cleanLabel(labelHtml);
  return trimAtWordBoundary(firstBlock, 56) || fallback;
}

/**
 * Turn raw URL link labels (e.g. "https://www.mongodb.com/try/download/compass") into
 * clean human-readable labels ("mongodb.com - try download compass") instead of "https___www...".
 */
export function readableLinkLabel(rawLabel: string, parsedUrl: URL): string {
  const cleaned = cleanLabel(rawLabel);
  if (cleaned && !/^https?:\/\//i.test(cleaned)) {
    return trimAtWordBoundary(cleaned, 60) || parsedUrl.hostname.replace(/^www\./i, '');
  }
  const host = parsedUrl.hostname.replace(/^www\./i, '');
  const slug = parsedUrl.pathname
    .split('/')
    .map((s) => safeDecodeSegment(s).replace(/[-_]+/g, ' ').trim())
    .filter((s) => s && !/^(index|default)\.(html?|php)$/i.test(s))
    .slice(0, 3)
    .join(' ');
  const combined = slug ? `${host} - ${slug}` : host;
  return trimAtWordBoundary(combined, 60) || host;
}

function normalizeModuleKind(raw: string): ModuleKind {
  switch (raw.toLowerCase()) {
    case 'resource':
    case 'folder':
    case 'assign':
    case 'page':
    case 'url':
    case 'quiz':
    case 'book':
    case 'forum':
    case 'lesson':
    case 'workshop':
    case 'label':
    case 'section_summary':
    case 'course_summary':
      return raw.toLowerCase() as ModuleKind;
    default:
      return 'other';
  }
}

/**
 * Pure parser for Moodle 4.0+/4.5+ core_courseformat_get_state JSON payloads.
 * Resolves nested mod_subsection hierarchies recursively with order-aware naming.
 */
export function parseAjaxCourseState(
  state: RawCourseFormatState,
  baseUrl: string,
  rawNaming?: Partial<NamingSettings>,
  rawCleanup?: Partial<CleanupSettings>,
): { sections: CourseSectionNode[]; modules: DiscoveredModule[] } {
  const naming = resolveNamingSettings(rawNaming);
  const cleanup = resolveCleanupSettings(rawCleanup);
  const rawSections = state.section ?? [];
  const sectionMap = new Map<string, RawStateSection>();
  const childCounters = new Map<string, number>();
  const subsectionOrder = new Map<string, number>();

  for (const s of rawSections) {
    sectionMap.set(String(s.id), s);
    if (s.component === 'mod_subsection' && s.parentsectionid != null) {
      const parentKey = String(s.parentsectionid);
      const next = (childCounters.get(parentKey) ?? 0) + 1;
      childCounters.set(parentKey, next);
      subsectionOrder.set(String(s.id), next);
    }
  }

  const resolvedPaths = new Map<string, string[]>();
  const resolvedTitles = new Map<string, { sectionTitle: string; subsectionTitle?: string }>();

  const resolveSectionPath = (section: RawStateSection, visited = new Set<string>()): string[] => {
    const key = String(section.id);
    const cached = resolvedPaths.get(key);
    if (cached) return cached;
    if (visited.has(key)) {
      const fallback = formatFolderSegment(section.title || section.name || `Section ${key}`, undefined, naming, cleanup);
      return [fallback];
    }
    visited.add(key);

    const rawTitle = cleanLabel(section.title || section.name || '');
    const isSubsection = section.component === 'mod_subsection' && section.parentsectionid != null;
    if (isSubsection) {
      const parent = sectionMap.get(String(section.parentsectionid));
      if (parent) {
        const parentPath = resolveSectionPath(parent, visited);
        const parentTitles = resolvedTitles.get(String(parent.id));
        const subTitle = rawTitle || `Subsection ${section.number ?? key}`;
        const childFolder = formatFolderSegment(subTitle, subsectionOrder.get(key), naming, cleanup);
        const chain = [...parentPath, childFolder];
        resolvedPaths.set(key, chain);
        resolvedTitles.set(key, {
          sectionTitle: parentTitles?.sectionTitle ?? cleanLabel(parent.title || parent.name || ''),
          subsectionTitle: subTitle,
        });
        return chain;
      }
    }

    const secNum = Number(section.number ?? 0);
    const titleText = rawTitle || `Section ${String(secNum).padStart(naming.indexPadWidth, '0')}`;
    const folder = formatFolderSegment(titleText, secNum, naming, cleanup);
    const single = [folder];
    resolvedPaths.set(key, single);
    resolvedTitles.set(key, { sectionTitle: titleText });
    return single;
  };

  const sections: CourseSectionNode[] = rawSections
    .filter((s) => s.uservisible !== false)
    .map((s) => {
      const isSubsection = s.component === 'mod_subsection' && s.parentsectionid != null;
      return {
        id: String(s.id),
        number: Number(s.number ?? 0),
        title: cleanLabel(s.title || s.name || `Section ${s.number ?? s.id}`),
        pathParts: resolveSectionPath(s),
        parentId: isSubsection ? String(s.parentsectionid) : undefined,
        isSubsection,
        summaryHtml: s.summary ?? '',
        viewUrl: s.sectionurl ? safeAbsoluteUrl(s.sectionurl, baseUrl) : undefined,
      };
    });

  const nodeById = new Map(sections.map((s) => [s.id, s]));
  const perSectionCount = new Map<string, number>();
  const modules: DiscoveredModule[] = [];

  for (const cm of state.cm ?? []) {
    if (cm.uservisible === false) continue;
    const rawModule = (cm.module || cm.modname || '').toLowerCase();
    if (!rawModule) continue;
    const sectionId = String(cm.sectionid ?? '');
    const orderIndex = (perSectionCount.get(sectionId) ?? 0) + 1;
    perSectionCount.set(sectionId, orderIndex);
    const secNode = nodeById.get(sectionId);
    const titles = resolvedTitles.get(sectionId);
    const sectionPath = secNode
      ? secNode.pathParts
      : [formatFolderSegment(`Section ${cm.sectionnumber ?? 0}`, Number(cm.sectionnumber ?? 0), naming, cleanup)];

    modules.push({
      id: String(cm.id),
      name: cleanLabel(cm.name || rawModule),
      module: normalizeModuleKind(rawModule),
      rawModule,
      url: cm.url ? safeAbsoluteUrl(cm.url, baseUrl) : undefined,
      sectionId,
      sectionPath,
      sectionTitle: titles?.sectionTitle ?? secNode?.title,
      subsectionTitle: titles?.subsectionTitle,
      orderIndex,
    });
  }

  return { sections, modules };
}

const ACTIVITY_DATE_PHRASE_RE =
  /(?:Last\s+modified|Modified|Uploaded|Updated|Created|Opened)\s*:?\s*([^|\n•·]+?)(?=(?:\s+(?:Due|Closes|Cut-off|PDF|Word|Excel|PowerPoint|Archive|Audio|Video|Image|\d+(?:\.\d+)?\s*(?:KB|MB|GB|bytes))\b)|$)/i;

/**
 * Extract a Moodle creation/upload/modified date from an activity element on `/course/view.php`
 * (e.g. `.resourcelinkdetails` "1.2 MB PDF document Uploaded 14/09/26, 10:30" or `<time datetime>`).
 */
export function extractActivityDomDate($: cheerio.CheerioAPI, act: cheerio.Cheerio<any>): string | undefined {
  const timeAttr = act.find('time[datetime]').first().attr('datetime');
  const fromTime = normalizeMoodleDate(timeAttr);
  if (fromTime) return fromTime;

  const modText = cleanLabel(act.find('.modified').first().text());
  const fromMod = normalizeMoodleDate(modText);
  if (fromMod) return fromMod;

  const detailsText = cleanLabel(
    act.find('.resourcelinkdetails, .activity-altcontent .resourcelinkdetails, .activity-info, .activity-dates').text(),
  );
  if (detailsText) {
    const match = detailsText.match(ACTIVITY_DATE_PHRASE_RE);
    if (match?.[1]) {
      const parsed = normalizeMoodleDate(match[1]);
      if (parsed) return parsed;
    }
  }
  return undefined;
}

/**
 * Extract a Moodle creation/upload/last-modified date from an expanded activity page
 * (e.g. `<div class="modified">Last modified: ...</div>`, `<time datetime>`, or `Opened:` date).
 */
export function extractMoodlePageDate($: cheerio.CheerioAPI, fallbackHttpLastModified?: string): string | undefined {
  const hasMain = $('#region-main').length > 0;
  const select = (sel: string) => (hasMain ? $('#region-main').find(sel) : $(sel));

  const modEl = select('.modified').first();
  if (modEl.length > 0) {
    const dt = normalizeMoodleDate(modEl.find('time[datetime]').first().attr('datetime') || cleanLabel(modEl.text()));
    if (dt) return dt;
  }

  // Prefer explicit <time datetime> outside due/close countdowns.
  const timeEls = select('time[datetime]').toArray();
  for (const el of timeEls) {
    const parentText = cleanLabel($(el).parent().text()).toLowerCase();
    if (/\b(?:due|closes|cut-off|deadline)\b/.test(parentText)) continue;
    const dt = normalizeMoodleDate($(el).attr('datetime'));
    if (dt) return dt;
  }

  // Check Moodle 4.x .activity-dates for "Opened:" (creation/availability date).
  const dateDivs = select('.activity-dates div').toArray();
  for (const div of dateDivs) {
    const text = cleanLabel($(div).text());
    if (/^(?:opened|available|modified|uploaded|created)\s*:/i.test(text)) {
      const dt = normalizeMoodleDate(text);
      if (dt) return dt;
    }
  }

  return normalizeMoodleDate(fallbackHttpLastModified);
}

/**
 * Pure DOM parser for Moodle 3.9–4.5 course pages.
 * Extracts course summary, sections, subsections, section summaries, labels, and modules.
 */
export function parseCourseDom(
  html: string,
  baseUrl: string,
  rawNaming?: Partial<NamingSettings>,
  rawCleanup?: Partial<CleanupSettings>,
): {
  courseTitle: string | null;
  courseSummaryHtml: string;
  sections: CourseSectionNode[];
  modules: DiscoveredModule[];
  moduleDates: Map<string, string>;
  sectionSummaries: Map<string, string>;
  sectionSummariesByNumber: Map<number, string>;
  inlineFolders: Map<string, string>;
  labels: Array<{
    id: string;
    sectionId: string;
    sectionPath: string[];
    sectionTitle?: string;
    subsectionTitle?: string;
    orderIndex: number;
    title: string;
    html: string;
    moodleDate?: string;
  }>;
} {
  const naming = resolveNamingSettings(rawNaming);
  const cleanup = resolveCleanupSettings(rawCleanup);
  const $ = cheerio.load(html);
  const courseTitle =
    cleanLabel($('header#page-header h1, .page-header-headings h1, h1').first().text()) || null;

  const courseSummaryHtml =
    $('.course-content > .summary, #course-header-summary, .course-description, .block_course_summary .content .no-overflow')
      .first()
      .html() || '';

  const sections: CourseSectionNode[] = [];
  const modules: DiscoveredModule[] = [];
  const moduleDates = new Map<string, string>();
  const sectionSummaries = new Map<string, string>();
  const sectionSummariesByNumber = new Map<number, string>();
  const inlineFolders = new Map<string, string>();
  const labels: Array<{
    id: string;
    sectionId: string;
    sectionPath: string[];
    sectionTitle?: string;
    subsectionTitle?: string;
    orderIndex: number;
    title: string;
    html: string;
    moodleDate?: string;
  }> = [];
  const seenModules = new Set<string>();
  const subsectionCounters = new Map<string, number>();

  const sectionEls = $('li.section[data-sectionid], li.section[id^="section-"], section[data-sectionid]').toArray();
  sectionEls.forEach((el, idx) => {
    const node = $(el);
    const sectionId =
      node.attr('data-id') ||
      node.attr('data-sectionid') ||
      node.attr('id')?.replace(/^section-/, '') ||
      String(idx);
    const numberAttr = node.attr('data-section') ?? node.attr('data-number') ?? String(idx);
    const sectionNum = Number.isFinite(Number(numberAttr)) ? Number(numberAttr) : idx;
    const rawTitle = cleanLabel(
      node.find('> .course-section-header .sectionname, > .content .sectionname, .sectionname').first().text() ||
        node.attr('aria-label') ||
        '',
    );
    const isSubsection =
      node.hasClass('delegated-section') ||
      node.attr('data-component') === 'mod_subsection' ||
      node.parents('li.section[data-sectionid]').length > 0;

    let pathParts: string[];
    let sectionTitle = rawTitle || `Section ${sectionNum}`;
    let subsectionTitle: string | undefined;

    const parentEl = node.parents('li.section[data-sectionid], li.section[id^="section-"]').first();
    if (isSubsection && parentEl.length > 0) {
      const parentId =
        parentEl.attr('data-sectionid') || parentEl.attr('id')?.replace(/^section-/, '') || '';
      const parentNode = sections.find((s) => s.id === parentId);
      const nextOrder = (subsectionCounters.get(parentId) ?? 0) + 1;
      subsectionCounters.set(parentId, nextOrder);
      subsectionTitle = rawTitle || `Subsection ${nextOrder}`;
      sectionTitle = parentNode?.title ?? sectionTitle;
      const childName = formatFolderSegment(subsectionTitle, nextOrder, naming, cleanup);
      pathParts = parentNode ? [...parentNode.pathParts, childName] : [childName];
    } else {
      pathParts = [formatFolderSegment(sectionTitle, sectionNum, naming, cleanup)];
    }

    const summaryCandidates = node
      .find(
        '> .content > .summary, > .section-item > .summary, [data-for="sectioninfo"] .summarytext, [data-for="sectioninfo"] .description, .course-description-item.summarytext .description-inner',
      )
      .toArray();
    const summaryEl = summaryCandidates.find((cand) => {
      const closestSec = $(cand).closest('li.section[data-sectionid], li.section[id^="section-"], section[data-sectionid]');
      return closestSec.length === 0 || closestSec[0] === el;
    });
    const summaryHtml = summaryEl ? $(summaryEl).html() || '' : '';
    if (summaryHtml.trim()) {
      sectionSummaries.set(sectionId, summaryHtml);
      const dataSectionId = node.attr('data-sectionid');
      if (dataSectionId && dataSectionId !== sectionId) {
        sectionSummaries.set(dataSectionId, summaryHtml);
      }
      if (!isSubsection && Number.isFinite(sectionNum)) {
        sectionSummariesByNumber.set(sectionNum, summaryHtml);
      }
    }

    const secHref = node.find('> .course-section-header .sectionname a[href], > .content .sectionname a[href]').first().attr('href');
    sections.push({
      id: sectionId,
      number: sectionNum,
      title: rawTitle || `Section ${sectionNum}`,
      pathParts,
      isSubsection,
      summaryHtml,
      viewUrl: secHref ? safeAbsoluteUrl(secHref, baseUrl) : undefined,
    });

    let itemCounter = 0;
    node.find('li.activity').each((_, actEl) => {
      const act = $(actEl);
      const closestSection = act.closest('li.section[data-sectionid], li.section[id^="section-"]');
      if (closestSection.length > 0 && closestSection[0] !== el) return;

      itemCounter += 1;

      if (act.hasClass('modtype_label') || act.hasClass('label')) {
        const actId = act.attr('data-id') || act.attr('id')?.replace(/^module-/, '') || `${sectionId}-label-${itemCounter}`;
        const contentEl = act.find('.description-inner, .contentwithoutlink, .activity-altcontent').first();
        const labelHtml = contentEl.html() || '';
        if (!labelHtml.trim()) return;
        const snippet = buildCleanLabelTitle(labelHtml, `Note ${itemCounter}`);
        const labelDate = extractActivityDomDate($, act);
        labels.push({
          id: actId,
          sectionId,
          sectionPath: pathParts,
          sectionTitle,
          subsectionTitle,
          orderIndex: itemCounter,
          title: snippet,
          html: labelHtml,
          moodleDate: labelDate,
        });
        return;
      }

      // Detect inline-displayed mod_folder trees directly on the course page (saves 1 GET per folder).
      if (act.hasClass('modtype_folder') && act.find('.foldertree a[href*="/pluginfile.php/"]').length > 0) {
        const folderId =
          act.attr('data-id') ||
          act.attr('id')?.replace(/^module-/, '') ||
          act.find('a[href*="/mod/folder/view.php"]').first().attr('href')?.match(/[?&]id=(\d+)/)?.[1];
        if (folderId) {
          inlineFolders.set(folderId, act.html() || '');
        }
      }

      const anchor = act.find('a.aalink[href*="/mod/"], a[href*="/mod/"]').first();
      const href = anchor.attr('href');
      if (!href) return;
      const absUrl = safeAbsoluteUrl(href, baseUrl);
      const modMatch = absUrl?.match(/\/mod\/(\w+)\/view\.php/);
      if (!absUrl || !modMatch?.[1]) return;

      const parsedUrl = new URL(absUrl);
      const modId =
        parsedUrl.searchParams.get('id') ||
        act.attr('data-id') ||
        act.attr('id')?.replace(/^module-/, '') ||
        absUrl;
      if (seenModules.has(modId)) return;
      seenModules.add(modId);

      const nameEl = anchor.find('.instancename').first();
      let name = '';
      if (nameEl.length > 0) {
        const clone = nameEl.clone();
        clone.find('.accesshide').remove();
        name = cleanLabel(clone.text());
      }
      if (!name) name = cleanLabel(anchor.text() || modMatch[1]);

      const actDate = extractActivityDomDate($, act);
      if (actDate) moduleDates.set(modId, actDate);

      modules.push({
        id: modId,
        name,
        module: normalizeModuleKind(modMatch[1]),
        rawModule: modMatch[1].toLowerCase(),
        url: absUrl,
        sectionId,
        sectionPath: pathParts,
        sectionTitle,
        subsectionTitle,
        orderIndex: itemCounter,
        moodleDate: actDate,
      });
    });
  });

  return {
    courseTitle,
    courseSummaryHtml,
    sections,
    modules,
    moduleDates,
    sectionSummaries,
    sectionSummariesByNumber,
    inlineFolders,
    labels,
  };
}

function safeAbsoluteUrl(raw: string, baseUrl: string): string | undefined {
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return undefined;
  }
}

function collectStylesheetHrefs($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const hrefs: string[] = [];
  $('link[rel="stylesheet"][href]').each((_, el) => {
    const href = $(el).attr('href');
    const abs = href ? safeAbsoluteUrl(href, baseUrl) : undefined;
    if (abs) hrefs.push(abs);
  });
  return hrefs;
}

/**
 * Extract external http(s) links, video/content embeds, and inline same-origin
 * /pluginfile.php/ attachments embedded inside HTML descriptions or summaries.
 */
export function extractEmbeddedAssets(
  rawHtml: string,
  baseUrl: string,
  origin: string,
  existingUrls: Set<string>,
): {
  externalLinks: Array<{ url: string; label: string }>;
  embeddedFiles: Array<{ url: string; filename: string }>;
  hasDraftFileLinks: boolean;
} {
  const externalLinks: Array<{ url: string; label: string }> = [];
  const embeddedFiles: Array<{ url: string; filename: string }> = [];
  let hasDraftFileLinks = false;
  if (!rawHtml.trim()) return { externalLinks, embeddedFiles, hasDraftFileLinks };

  const $ = cheerio.load(rawHtml, null, false);
  const seenExt = new Set<string>();
  const seenFiles = new Set<string>();

  const candidates: Array<{ raw?: string; label: string }> = [];
  $('a[href]').each((_, el) => {
    candidates.push({ raw: $(el).attr('href'), label: cleanLabel($(el).text()) });
  });
  $('iframe[src]').each((_, el) => {
    candidates.push({ raw: $(el).attr('src'), label: cleanLabel($(el).attr('title') || 'Embedded video') });
  });
  $('embed[src]').each((_, el) => {
    candidates.push({ raw: $(el).attr('src'), label: cleanLabel($(el).attr('title') || 'Embedded file') });
  });
  $('object[data]').each((_, el) => {
    candidates.push({ raw: $(el).attr('data'), label: cleanLabel($(el).attr('title') || 'Embedded object') });
  });
  $('video[src], source[src]').each((_, el) => {
    candidates.push({ raw: $(el).attr('src'), label: 'Embedded media' });
  });

  for (const { raw, label } of candidates) {
    if (!raw) continue;
    if (/\/draftfile\.php\//i.test(raw)) {
      hasDraftFileLinks = true;
      continue;
    }
    const safe = safeHttpUrl(raw, baseUrl);
    if (!safe) continue;
    const parsed = new URL(safe);
    if (parsed.origin === origin) {
      if (
        /\/pluginfile\.php\//i.test(parsed.pathname) &&
        !/\/(?:theme|user|core_admin)\//i.test(parsed.pathname)
      ) {
        const cleanUrl = `${parsed.origin}${parsed.pathname}`;
        if (!existingUrls.has(cleanUrl) && !seenFiles.has(cleanUrl)) {
          seenFiles.add(cleanUrl);
          const rawName = safeDecodeSegment(parsed.pathname.split('/').pop() || 'embedded_file');
          embeddedFiles.push({ url: `${cleanUrl}?forcedownload=1`, filename: rawName });
        }
      }
      continue;
    }
    if (existingUrls.has(safe) || seenExt.has(safe)) continue;
    seenExt.add(safe);
    externalLinks.push({ url: safe, label: readableLinkLabel(label, parsed) });
  }

  return { externalLinks, embeddedFiles, hasDraftFileLinks };
}

const ASSIGN_PATTERNS: Array<[RegExp, string]> = [
  [/^\/pluginfile\.php\/\d+\/mod_assign\/introattachment\/\d+\/(.+)$/, 'Brief'],
  [/^\/pluginfile\.php\/\d+\/assignfeedback_file\/feedback_files\/\d+\/(.+)$/, 'Feedback'],
  [/^\/pluginfile\.php\/\d+\/assignfeedback_editpdf\/(?:download|combined)\/\d+\/(.+)$/, 'Feedback'],
];

const FOLDER_PATTERN = /^\/pluginfile\.php\/\d+\/mod_folder\/content\/\d+\/(.+)$/;
const WORKSHOP_PATTERN = /^\/pluginfile\.php\/\d+\/mod_workshop\/(?:introattachment|instructauthors|instructreviewers|submission_attachment)\/\d+\/(.+)$/;
export const LEGACY_UNDERSCORE_CONTENT_FILES = [
  '_Assessment Instructions.md',
  '_Graded Feedback.md',
  '_Description.md',
  '_Lesson.md',
  '_Workshop.md',
] as const;

export const ASSESSMENT_INSTRUCTIONS_FILENAME = 'Assessment Instructions.md';
export const GRADED_FEEDBACK_FILENAME = 'Graded Feedback.md';
export const DESCRIPTION_FILENAME = 'Description.md';
export const LESSON_FILENAME = 'Lesson.md';
export const WORKSHOP_FILENAME = 'Workshop.md';

const DEFAULT_FORUM_BOILERPLATE_RE = /^(?:general news and announcements\.?|news and announcements\.?)$/i;
const FORM_MODULES = new Set(['feedback', 'choice', 'survey', 'questionnaire']);

/**
 * Scan an entire Moodle course using AJAX core_courseformat_get_state as primary source
 * with Cheerio DOM scraping for summaries, labels, and fallback module discovery.
 */
export async function scanCourse(
  client: MoodleClient,
  course: CourseSummary,
  options: ScanCourseOptions = {},
): Promise<CourseScanResult> {
  const {
    expandActivities = true,
    linkFormat = 'url',
    includeHtmlSnapshots = false,
    signal,
  } = options;
  const naming = resolveNamingSettings(options.naming);
  const filters = resolveContentFilters(options.filters);
  const cleanup = resolveCleanupSettings(options.cleanup);
  const warnings: string[] = [];

  const saveRaw = (filename: string, rawContent: string): Promise<string | null> =>
    options.outDir && options.saveRawHtml !== false
      ? saveRawMoodleHtml(options.outDir, course.id, filename, rawContent)
      : Promise.resolve(null);

  const courseViewUrl = `${client.baseUrl}/course/view.php?id=${course.id}`;
  const pageRes = await client.getText(courseViewUrl, signal);
  const accessWarn = detectAccessWarning(pageRes.status, new Headers(), pageRes.text.slice(0, 1500), courseViewUrl);
  if (accessWarn) {
    throw new Error(accessWarn.message);
  }
  if (pageRes.status >= 400 || isLoginPageHtml(pageRes.text, pageRes.finalUrl)) {
    throw new Error(`Cannot access course ${course.id} (HTTP ${pageRes.status} or login required).`);
  }

  await saveRaw('course.html', pageRes.text);
  const downloadContent = detectCourseDownloadContent(pageRes.text, client.baseUrl);
  const domData = parseCourseDom(pageRes.text, client.baseUrl, naming, cleanup);
  client.logger.snapshot(`course-${course.id}.html`, pageRes.text);
  const $courseDom = cheerio.load(pageRes.text);
  const summarySelectorHits = {
    courseContentSummary: $courseDom('.course-content > .summary').length,
    courseHeaderSummary: $courseDom('#course-header-summary').length,
    courseDescription: $courseDom('.course-description').length,
    blockCourseSummary: $courseDom('.block_course_summary .content .no-overflow').length,
    sectionContentSummary: $courseDom('li.section > .content > .summary').length,
    sectionItemSummary: $courseDom('li.section > .section-item > .summary').length,
    summarytextInner: $courseDom('.course-description-item.summarytext .description-inner').length,
    sectionDescItem: $courseDom('[data-for="sectioninfo"] .summarytext, [data-for="sectioninfo"] .description').length,
    modSubsection: $courseDom('[data-component="mod_subsection"], .delegated-section').length,
    sectionElements: $courseDom('li.section[data-sectionid], li.section[id^="section-"], section[data-sectionid]').length,
  };
  client.logger.info('scan', 'course.dom-parsed', {
    courseId: course.id,
    courseTitle: domData.courseTitle,
    courseSummaryChars: domData.courseSummaryHtml.trim().length,
    domSections: domData.sections.length,
    domSubsections: domData.sections.filter((s) => s.isSubsection).length,
    domSectionSummaries: domData.sectionSummaries.size,
    domLabels: domData.labels.length,
    domModules: domData.modules.length,
    summarySelectorHits,
  });
  const resolvedCourse: CourseSummary = {
    ...course,
    fullname: course.fullname || domData.courseTitle || `Course ${course.id}`,
  };

  let source: 'ajax' | 'dom' = 'dom';
  let sections: CourseSectionNode[] = domData.sections;
  let modules: DiscoveredModule[] = domData.modules;

  try {
    const rawState = await client.callAjax<string | RawCourseFormatState>(
      'core_courseformat_get_state',
      { courseid: Number(course.id) },
      signal,
    );
    const parsedState = typeof rawState === 'string' ? (JSON.parse(rawState) as RawCourseFormatState) : rawState;
    const stateJsonStr = JSON.stringify(parsedState, null, 2);
    client.logger.snapshot(`course-${course.id}-state.json`, stateJsonStr);
    await saveRaw('state.json', stateJsonStr);
    const ajaxResult = parseAjaxCourseState(parsedState, client.baseUrl, naming, cleanup);
    const ajaxRawSections = parsedState.section ?? [];
    const ajaxSectionsWithSummary = ajaxRawSections.filter((s) => Boolean(s.summary && s.summary.trim())).length;
    const ajaxSectionKeys = ajaxRawSections[0] ? Object.keys(ajaxRawSections[0]) : [];
    client.logger.info('scan', 'course.ajax-parsed', {
      courseId: course.id,
      ajaxSections: ajaxResult.sections.length,
      ajaxSubsections: ajaxResult.sections.filter((s) => s.isSubsection).length,
      ajaxModules: ajaxResult.modules.length,
      ajaxSectionsWithSummary,
      ajaxSectionKeys,
      hiddenSections: ajaxRawSections.filter((s) => s.uservisible === false).length,
      hiddenModules: (parsedState.cm ?? []).filter((cm) => cm.uservisible === false).length,
    });
    if (ajaxResult.sections.length > 0 || ajaxResult.modules.length > 0) {
      source = 'ajax';
      sections = ajaxResult.sections.map((s) => {
        const fromDomById = domData.sectionSummaries.get(s.id) || '';
        const fromDomByNum = !s.isSubsection ? domData.sectionSummariesByNumber.get(s.number) || '' : '';
        const fromDom = fromDomById || fromDomByNum;
        const merged = s.summaryHtml || fromDom;
        if (!merged.trim() && client.logger.isDebug()) {
          client.logger.debug('scan', 'section.summary-missing', {
            courseId: course.id,
            sectionId: s.id,
            sectionNumber: s.number,
            sectionTitle: s.title,
            isSubsection: s.isSubsection,
            inAjax: Boolean(s.summaryHtml?.trim()),
            inDomById: Boolean(fromDomById.trim()),
            inDomByNum: Boolean(fromDomByNum.trim()),
          });
        }
        return {
          ...s,
          summaryHtml: merged,
          viewUrl: s.viewUrl ?? `${client.baseUrl}/course/view.php?id=${course.id}#section-${s.number}`,
        };
      });
      modules = ajaxResult.modules.map((m) => {
        const domDate = domData.moduleDates.get(m.id);
        return domDate && !m.moodleDate ? { ...m, moodleDate: domDate } : m;
      });
    } else {
      client.logger.warn('scan', 'course.ajax-empty', { courseId: course.id, fallback: 'dom' });
    }
  } catch (err) {
    const msg = `AJAX state fetch failed; used DOM fallback (${(err as Error).message}).`;
    warnings.push(msg);
    client.logger.warn('scan', 'course.ajax-failed', { courseId: course.id, fallback: 'dom', ...describeError(err) });
  }

  client.logger.info('scan', 'course.summary-audit', {
    courseId: course.id,
    source,
    courseSummaryFound: Boolean(domData.courseSummaryHtml.trim()),
    totalSections: sections.length,
    sectionsWithSummary: sections.filter((s) => Boolean(s.summaryHtml.trim())).length,
    subsectionsTotal: sections.filter((s) => s.isSubsection).length,
    subsectionsWithSummary: sections.filter((s) => s.isSubsection && Boolean(s.summaryHtml.trim())).length,
    filtersSummariesEnabled: filters.summaries,
  });

  // Ensure every section (including DOM-fallback sections) has a direct Moodle section link.
  sections = sections.map((s) => ({
    ...s,
    viewUrl: s.viewUrl ?? `${client.baseUrl}/course/view.php?id=${course.id}#section-${s.number}`,
  }));

  const sectionById = new Map(sections.map((s) => [s.id, s]));
  const items: ArchiveItem[] = [];
  const knownExternalUrls = new Set<string>();

  const pushDescriptionLinks = (
    rawHtml: string,
    sectionPath: string[],
    parentKey: string,
    sectionTitle?: string,
    subsectionTitle?: string,
  ) => {
    if (!filters.descriptionLinks) return;
    const { externalLinks, embeddedFiles, hasDraftFileLinks } = extractEmbeddedAssets(
      rawHtml,
      client.baseUrl,
      client.origin,
      knownExternalUrls,
    );
    if (hasDraftFileLinks) {
      warnings.push(`Detected broken professor draftfile.php link in ${sectionTitle ?? 'course summary'} (only accessible to the editor).`);
    }
    embeddedFiles.forEach((emb, idx) => {
      knownExternalUrls.add(emb.url.replace(/\?forcedownload=1$/, ''));
      const fname = formatLayeredFileName(
        {
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          sectionTitle,
          subsectionTitle,
          orderIndex: idx + 1,
          siteTitle: emb.filename,
          originalFilename: emb.filename,
        },
        naming,
        cleanup,
      );
      items.push({
        key: `${parentKey}:embed:${sha1(emb.url).slice(0, 10)}`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: idx + 1,
        sectionPath,
        sectionTitle,
        subsectionTitle,
        moduleType: 'resource',
        kind: 'file',
        title: emb.filename,
        relativePath: joinRelativePath([...sectionPath, 'Embedded', fname]),
        url: emb.url,
        filenameFromResponse: true,
      });
    });
    externalLinks.forEach((lnk, idx) => {
      knownExternalUrls.add(lnk.url);
      const exported = buildLinkExport(lnk.label, lnk.url, linkFormat);
      const fname = formatLayeredFileName(
        {
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          sectionTitle,
          subsectionTitle,
          orderIndex: idx + 1,
          siteTitle: lnk.label,
          ext: `.${exported.ext}`,
        },
        naming,
        cleanup,
      );
      items.push({
        key: `${parentKey}:link:${sha1(lnk.url).slice(0, 10)}`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: idx + 1,
        sectionPath,
        sectionTitle,
        subsectionTitle,
        moduleType: 'description_link',
        kind: 'link',
        title: lnk.label,
        relativePath: joinRelativePath([...sectionPath, 'Links', fname]),
        url: lnk.url,
        content: exported.content,
        contentHash: sha1(exported.content),
        sizeBytes: Buffer.byteLength(exported.content, 'utf8'),
      });
    });
  };

  // 0. Course-level summary (merged directly into `<Course> Index.md` above `---`;
  //    no standalone `_Course Summary.md` is generated — still extract embedded links/files).
  if (filters.summaries && domData.courseSummaryHtml.trim()) {
    pushDescriptionLinks(domData.courseSummaryHtml, [], `course:${course.id}:course-summary`);
  }

  // 1. Section & subsection summaries (merged directly into `<Section> Index.md` above `---`;
  //    no standalone `_Section Summary.md` file is generated — still extract embedded links/files).
  if (filters.summaries) {
    for (const section of sections) {
      if (!section.summaryHtml.trim()) continue;
      pushDescriptionLinks(
        section.summaryHtml,
        section.pathParts,
        `course:${course.id}:section-summary:${section.id}`,
        section.title,
      );
    }
  }

  // 2. Labels (text & media areas).
  if (filters.labels) {
    for (const label of domData.labels) {
      const secNode = sectionById.get(label.sectionId);
      const sectionPath = secNode ? secNode.pathParts : label.sectionPath;
      const rawMd = htmlToMarkdown(label.html, client.baseUrl);
      if (!rawMd) continue;
      const labelMoodleUrl =
        secNode?.viewUrl ?? `${client.baseUrl}/course/view.php?id=${course.id}#module-${label.id}`;
      const md = withMoodleSourceLink(rawMd, labelMoodleUrl, 'Open Section on Moodle', label.moodleDate);
      const fname = formatLayeredFileName(
        {
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          sectionTitle: label.sectionTitle,
          subsectionTitle: label.subsectionTitle,
          orderIndex: label.orderIndex,
          siteTitle: label.title,
          ext: '.md',
        },
        naming,
        cleanup,
      );
      items.push({
        key: `course:${course.id}:label:${label.id}`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: label.orderIndex,
        sectionPath,
        sectionTitle: label.sectionTitle,
        subsectionTitle: label.subsectionTitle,
        moduleId: label.id,
        moduleType: 'label',
        kind: 'markdown',
        title: label.title,
        relativePath: joinRelativePath([...sectionPath, 'Notes', fname]),
        url: labelMoodleUrl,
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(md)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: label.moodleDate,
      });
      pushDescriptionLinks(
        label.html,
        sectionPath,
        `course:${course.id}:label:${label.id}`,
        label.sectionTitle,
        label.subsectionTitle,
      );
    }
  }

  // Load existing course audit when skipKnownModules is enabled so static modules already on disk
  // can be rehydrated without issuing redundant HTTP GET requests.
  let existingAudit: CourseAuditFile | null = null;
  const courseFolder = resolveCourseFolderName(
    resolvedCourse.fullname,
    resolvedCourse.shortname,
    naming,
    cleanup,
    `course-${course.id}`,
    course.id,
  );
  if ((options.skipKnownModules || options.useCourseZip) && options.outDir) {
    existingAudit = await loadCourseAudit(options.outDir, courseFolder);
    if (!existingAudit) {
      const legacyCourseFolder = sanitizeSegment(resolvedCourse.fullname, { fallback: `course-${course.id}` });
      if (legacyCourseFolder !== courseFolder) {
        existingAudit = await loadCourseAudit(options.outDir, legacyCourseFolder);
      }
    }
  }

  // Smart incremental threshold for Course Bulk ZIP:
  // Use downloadcontent.php on first sync (!existingAudit), force sync, or when >= 3 static modules are new/missing.
  // On incremental syncs with 0–2 new modules, skip pulling the whole course ZIP to save bandwidth & server load.
  let courseZip: ParsedMoodleCourseZip | undefined;
  if (options.useCourseZip && expandActivities && downloadContent && typeof client.downloadCourseZip === 'function') {
    let shouldFetchCourseZip = Boolean(options.force || !existingAudit);
    let pendingStaticCount = 0;
    if (!shouldFetchCourseZip && existingAudit) {
      const auditKeys = Object.keys(existingAudit.items).filter((k) => existingAudit!.items[k]?.status !== 'failed');
      for (const mod of modules) {
        if (!STATIC_SKIPPABLE_MODULES.has(mod.module)) continue;
        const exactKey = `course:${course.id}:${mod.module}:${mod.id}`;
        const prefixKey = `${exactKey}:`;
        const hasKnown = auditKeys.some((k) => k === exactKey || k.startsWith(prefixKey));
        if (!hasKnown) pendingStaticCount += 1;
      }
      shouldFetchCourseZip = pendingStaticCount >= 3;
    }
    if (shouldFetchCourseZip) {
      const zipBuf = await client.downloadCourseZip(downloadContent.url, signal).catch(() => null);
      if (zipBuf) {
        try {
          courseZip = parseMoodleCourseZip(parseZipBuffer(zipBuf));
          await saveRaw(
            'zip-inventory.json',
            JSON.stringify(
              {
                courseId: course.id,
                modulesInZip: courseZip.byCmid.size,
                filesInZip: courseZip.totalFiles,
                modules: Array.from(courseZip.byCmid.values()).map((m) => ({
                  id: m.cmid,
                  type: m.folderType,
                  title: m.title,
                  files: m.files.map((f) => ({ relPath: f.relPath, sizeBytes: f.sizeBytes })),
                  htmlPages: m.contentHtmlFiles.map((h) => h.relPath),
                  hasIndexHtml: Boolean(m.indexHtml),
                })),
              },
              null,
              2,
            ),
          );
          client.logger.info('scan', 'course.zip-loaded', {
            courseId: course.id,
            modulesInZip: courseZip.byCmid.size,
            filesInZip: courseZip.totalFiles,
            ...(courseZip.byCmid.size === 0 ? { sampleEntries: courseZip.sampleEntries } : {}),
          });
        } catch (err) {
          warnings.push(
            `Could not parse Moodle course ZIP for "${course.fullname}" (falling back to normal sync): ${(err as Error).message}`,
          );
        }
      }
    } else {
      client.logger.info('scan', 'course.zip-skipped-incremental', {
        courseId: course.id,
        pendingStaticCount,
        threshold: 3,
      });
    }
  }
  const currentFormatSig = computeFormatSignature(naming, linkFormat, cleanup);
  const existingFormatSig = existingAudit
    ? existingAudit.formatSignature ?? computeFormatSignature(existingAudit.naming, existingAudit.linkFormat ?? 'url')
    : undefined;
  const formatChangedSinceAudit = Boolean(existingAudit && existingFormatSig !== currentFormatSig);
  const linkFormatChangedSinceAudit = Boolean(existingAudit && (existingAudit.linkFormat ?? 'url') !== linkFormat);

  const useLongPaths = process.platform === 'win32';
  const tryRehydrateKnownModule = async (mod: DiscoveredModule): Promise<ArchiveItem[] | null> => {
    if (!options.skipKnownModules || !existingAudit || !options.outDir || !STATIC_SKIPPABLE_MODULES.has(mod.module)) return null;
    // If linkFormat changed (url <-> html), re-expand url modules so they upgrade to the new format cleanly.
    if (mod.module === 'url' && linkFormatChangedSinceAudit) return null;
    const exactKey = `course:${course.id}:${mod.module}:${mod.id}`;
    const prefixKey = `${exactKey}:`;
    const introKey = `course:${course.id}:${mod.module}-intro:${mod.id}`;
    const matched: CourseAuditEntry[] = Object.values(existingAudit.items).filter(
      (entry) =>
        entry.status !== 'failed' &&
        (entry.key === exactKey || entry.key.startsWith(prefixKey) || entry.key === introKey),
    );
    if (matched.length === 0) return null;
    // Verify every archived file still exists on disk (or its canonical copy when deduplicated);
    // if any is missing, re-fetch the module cleanly.
    const auditCourseFolder = existingAudit.courseFolder || courseFolder;
    for (const entry of matched) {
      const checkRel =
        cleanup.dedupeFiles && entry.duplicateOf
          ? entry.duplicateOf
          : joinRelativePath([auditCourseFolder, entry.localPath]);
      try {
        await fs.access(toFsPath(options.outDir, checkRel, useLongPaths));
      } catch {
        return null;
      }
    }
    const moduleFolder =
      mod.module === 'folder' || mod.module === 'book' || mod.module === 'workshop'
        ? formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup)
        : undefined;
    return matched.map((entry, idx) => {
      let relativePath = entry.localPath;
      // When naming customization changed (or legacy leading "_" metadata filename exists), compute upgraded target path.
      const baseFile = entry.localPath.split('/').pop() ?? entry.title;
      const isLegacyMeta = (LEGACY_UNDERSCORE_CONTENT_FILES as readonly string[]).includes(baseFile);
      const isMeta =
        isLegacyMeta ||
        baseFile === ASSESSMENT_INSTRUCTIONS_FILENAME ||
        baseFile === GRADED_FEEDBACK_FILENAME ||
        baseFile === DESCRIPTION_FILENAME ||
        baseFile === LESSON_FILENAME ||
        baseFile === WORKSHOP_FILENAME;
      if (formatChangedSinceAudit || isLegacyMeta) {
        const normalizedMeta = isLegacyMeta ? baseFile.replace(/^_/, '') : baseFile;
        const nextFile = isMeta
          ? normalizedMeta
          : formatLayeredFileName(
              {
                courseName: resolvedCourse.fullname,
                courseShortName: resolvedCourse.shortname,
                sectionTitle: mod.sectionTitle,
                subsectionTitle: mod.subsectionTitle,
                orderIndex: mod.module === 'page' || mod.module === 'url' ? mod.orderIndex : idx + 1,
                siteTitle: entry.title,
                originalFilename: entry.originalFilename ?? baseFile,
                isMetaFile: isMeta,
              },
              naming,
              cleanup,
            );
        relativePath = joinRelativePath([...mod.sectionPath, moduleFolder, nextFile]);
      }
      return {
        key: entry.key,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: mod.module === 'page' || mod.module === 'url' ? mod.orderIndex : idx + 1,
        sectionPath: mod.sectionPath,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        moduleFolder,
        moduleId: mod.id,
        moduleType: mod.module,
        kind: (entry.kind as ArchiveItem['kind']) || 'file',
        title: entry.title,
        relativePath,
        url: entry.sourceUrl,
        contentHash: entry.contentHash,
        sizeBytes: entry.sizeBytes,
        moodleDate: entry.moodleDate ?? normalizeMoodleDate(entry.lastModified) ?? mod.moodleDate,
      };
    });
  };

  // 3. Collect and expand course modules (bounded concurrency for fast scans while staying polite).
  const modulesToExpand: DiscoveredModule[] = [];
  const notedForms: NotedFormItem[] = [];
  let inlineFoldersExtracted = 0;
  let skippedKnownModules = 0;
  for (const mod of modules) {
    if (mod.module === 'label' || mod.rawModule === 'subsection') continue;
    // Note poll/form modules unlinked in Obsidian indexes without fetching or downloading them.
    if (FORM_MODULES.has(mod.rawModule)) {
      notedForms.push({
        sectionPath: mod.sectionPath,
        title: mod.name,
        moduleType: mod.rawModule,
      });
      continue;
    }
    if (!mod.url) continue;

    // Respect per-module content filters.
    if (
      (mod.module === 'resource' && !filters.resource) ||
      (mod.module === 'folder' && !filters.folder) ||
      (mod.module === 'assign' && !filters.assign) ||
      (mod.module === 'page' && !filters.page) ||
      (mod.module === 'url' && !filters.url) ||
      (mod.module === 'quiz' && !filters.quiz) ||
      (mod.module === 'book' && !filters.book) ||
      (mod.module === 'forum' && !filters.forum) ||
      (mod.module === 'lesson' && !filters.lesson) ||
      (mod.module === 'workshop' && !filters.workshop)
    ) {
      continue;
    }

    if (mod.module === 'resource') {
      const previewName = formatLayeredFileName(
        {
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          orderIndex: mod.orderIndex,
          siteTitle: mod.name,
        },
        naming,
        cleanup,
      );
      items.push({
        key: `course:${course.id}:resource:${mod.id}`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: mod.orderIndex,
        sectionPath: mod.sectionPath,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        moduleId: mod.id,
        moduleType: 'resource',
        kind: 'file',
        title: mod.name,
        relativePath: joinRelativePath([...mod.sectionPath, previewName]),
        url: mod.url,
        moodleDate: mod.moodleDate,
        filenameFromResponse: true,
      });
      continue;
    }

    if (!expandActivities) {
      const supported = ['folder', 'assign', 'page', 'url', 'quiz', 'book', 'forum', 'lesson', 'workshop'];
      if (supported.includes(mod.module)) {
        const folderName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
        items.push({
          key: `course:${course.id}:${mod.module}:${mod.id}`,
          courseId: course.id,
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          orderIndex: mod.orderIndex,
          sectionPath: mod.sectionPath,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          moduleFolder: folderName,
          moduleId: mod.id,
          moduleType: mod.module,
          kind: mod.module === 'url' ? 'link' : mod.module === 'page' || mod.module === 'forum' || mod.module === 'lesson' ? 'markdown' : 'file',
          title: mod.name,
          relativePath: joinRelativePath([...mod.sectionPath, folderName]),
          url: mod.url,
          moodleDate: mod.moodleDate,
        });
      }
      continue;
    }

    // Lossless optimization: if Moodle rendered this folder inline on /course/view.php, parse it with 0 extra HTTP requests.
    if (mod.module === 'folder' && domData.inlineFolders.has(mod.id)) {
      const inlineItems = parseFolderHtml(
        domData.inlineFolders.get(mod.id)!,
        client.baseUrl,
        client.origin,
        resolvedCourse,
        mod,
        naming,
        cleanup,
      );
      if (inlineItems.length > 0) {
        items.push(...inlineItems);
        inlineFoldersExtracted += 1;
        continue;
      }
    }

    // Opt-in incremental optimization: skip re-fetching static modules already verified on disk.
    const cachedItems = await tryRehydrateKnownModule(mod);
    if (cachedItems) {
      items.push(...cachedItems);
      skippedKnownModules += 1;
      continue;
    }

    // Hybrid bulk-ZIP optimization: if this folder or page is already inside Moodle's bulk course ZIP,
    // extract it locally with 0 extra HTTP activity requests!
    const zipMod = findModuleInMoodleZip(courseZip, mod.id, mod.name, mod.module);
    if (zipMod && mod.module === 'page' && zipMod.contentHtmlFiles.length > 0) {
      const pageHtml = zipMod.contentHtmlFiles[0]!.html;
      await saveRaw(`page-${mod.id}.html`, pageHtml);
      const $p = cheerio.load(pageHtml);
      const bodyHtml = $p('#region-main [role="main"], .generalbox, body').first().html() || pageHtml;
      const md = withMoodleSourceLink(
        htmlToMarkdown(bodyHtml, client.baseUrl, mod.name, cleanup),
        mod.url,
        'Open Page on Moodle',
        mod.moodleDate,
      );
      const fname = formatLayeredFileName(
        {
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          orderIndex: mod.orderIndex,
          siteTitle: mod.name,
          ext: '.md',
        },
        naming,
        cleanup,
      );
      items.push({
        key: `course:${course.id}:page:${mod.id}:md`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        orderIndex: mod.orderIndex,
        sectionPath: mod.sectionPath,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        moduleId: mod.id,
        moduleType: 'page',
        kind: 'markdown',
        title: mod.name,
        relativePath: joinRelativePath([...mod.sectionPath, fname]),
        url: mod.url,
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(md)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: mod.moodleDate,
      });
      skippedKnownModules += 1;
      continue;
    }
    if (zipMod && mod.module === 'folder' && zipMod.files.length > 0) {
      const folderName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
      for (let fi = 0; fi < zipMod.files.length; fi += 1) {
        const zf = zipMod.files[fi]!;
        const subParts = zf.relPath.split('/').slice(0, -1).map((seg) => sanitizeSegment(seg, { fallback: 'Subfolder' }));
        const fname = formatLayeredFileName(
          {
            courseName: resolvedCourse.fullname,
            courseShortName: resolvedCourse.shortname,
            sectionTitle: mod.sectionTitle,
            subsectionTitle: mod.subsectionTitle,
            orderIndex: fi + 1,
            siteTitle: zf.filename,
            originalFilename: zf.filename,
          },
          naming,
          cleanup,
        );
        items.push({
          key: `course:${course.id}:folder:${mod.id}:${sha1(zf.relPath).slice(0, 12)}`,
          courseId: course.id,
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          orderIndex: fi + 1,
          sectionPath: mod.sectionPath,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          moduleFolder: folderName,
          moduleId: mod.id,
          moduleType: 'folder',
          kind: 'file',
          title: zf.filename,
          relativePath: joinRelativePath([...mod.sectionPath, folderName, ...subParts, fname]),
          url: mod.url,
          sizeBytes: zf.sizeBytes,
          moodleDate: mod.moodleDate,
        });
      }
      skippedKnownModules += 1;
      continue;
    }

    if (zipMod && mod.module === 'url') {
      const extUrl = extractUrlFromZipModule(zipMod, client.origin);
      if (extUrl) {
        knownExternalUrls.add(extUrl);
        const link = buildLinkExport(mod.name, extUrl, linkFormat);
        const fname = formatLayeredFileName(
          {
            courseName: resolvedCourse.fullname,
            courseShortName: resolvedCourse.shortname,
            sectionTitle: mod.sectionTitle,
            subsectionTitle: mod.subsectionTitle,
            orderIndex: mod.orderIndex,
            siteTitle: mod.name,
            ext: `.${link.ext}`,
          },
          naming,
          cleanup,
        );
        items.push({
          key: `course:${course.id}:url:${mod.id}`,
          courseId: course.id,
          courseName: resolvedCourse.fullname,
          courseShortName: resolvedCourse.shortname,
          orderIndex: mod.orderIndex,
          sectionPath: mod.sectionPath,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          moduleId: mod.id,
          moduleType: 'url',
          kind: 'link',
          title: mod.name,
          relativePath: joinRelativePath([...mod.sectionPath, fname]),
          url: extUrl,
          content: link.content,
          contentHash: sha1(extUrl),
          sizeBytes: Buffer.byteLength(link.content, 'utf8'),
          moodleDate: mod.moodleDate,
        });
        skippedKnownModules += 1;
        continue;
      }
    }

    modulesToExpand.push(mod);
  }
  if (inlineFoldersExtracted > 0 || skippedKnownModules > 0) {
    client.logger.info('scan', 'scan.requests-saved', {
      courseId: course.id,
      inlineFoldersExtracted,
      skippedKnownModules,
      remainingToExpand: modulesToExpand.length,
    });
  }

  // Expand up to 4 activities concurrently while preserving Moodle display order in output.
  const expandedByIndex = new Array<ArchiveItem[]>(modulesToExpand.length);
  let expandCursor = 0;
  const expandWorker = async (): Promise<void> => {
    while (expandCursor < modulesToExpand.length) {
      if (signal?.aborted) break;
      const idx = expandCursor;
      expandCursor += 1;
      const mod = modulesToExpand[idx]!;
      try {
        let result: ArchiveItem[] = [];
        if (mod.module === 'folder') {
          result = await expandFolder(client, resolvedCourse, mod, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'assign') {
          result = await expandAssignment(client, resolvedCourse, mod, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'page') {
          result = await expandPage(client, resolvedCourse, mod, includeHtmlSnapshots, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'url') {
          const linkItem = await expandLink(client, resolvedCourse, mod, linkFormat, naming, cleanup, signal, saveRaw);
          if (linkItem.url) knownExternalUrls.add(linkItem.url);
          result = [linkItem];
        } else if (mod.module === 'quiz') {
          result = await expandQuiz(client, resolvedCourse, mod, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'book') {
          result = await expandBook(client, resolvedCourse, mod, includeHtmlSnapshots, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'forum') {
          result = await expandForum(client, resolvedCourse, mod, includeHtmlSnapshots, naming, cleanup, signal, saveRaw);
          if (result.length === 0) {
            notedForms.push({
              sectionPath: mod.sectionPath,
              title: mod.name,
              moduleType: 'forum',
              note: 'empty forum — no discussions yet',
            });
          }
        } else if (mod.module === 'lesson') {
          result = await expandLesson(client, resolvedCourse, mod, naming, cleanup, signal, saveRaw);
        } else if (mod.module === 'workshop') {
          result = await expandWorkshop(client, resolvedCourse, mod, naming, cleanup, signal, saveRaw);
        }
        expandedByIndex[idx] = result;
      } catch (err) {
        warnings.push(`Failed to expand ${mod.module} "${mod.name}": ${(err as Error).message}`);
        client.logger.error('scan', 'module.expand-failed', {
          courseId: course.id,
          moduleId: mod.id,
          moduleType: mod.module,
          rawModule: mod.rawModule,
          title: mod.name,
          url: mod.url ? redactUrl(mod.url) : undefined,
          ...describeError(err),
        });
        expandedByIndex[idx] = [];
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, Math.max(1, modulesToExpand.length)) }, expandWorker));
  for (const batch of expandedByIndex) {
    if (batch) items.push(...batch);
  }

  // Apply opted-in Markdown body/heading/prefix cleanup uniformly across all generated Markdown exports.
  if (cleanup.cleanMarkdownBody || cleanup.cleanHeadingUnderscores || cleanup.cleanGluedPrefixes) {
    for (const item of items) {
      if (item.kind !== 'markdown' || !item.content) continue;
      const cleaned = applyMarkdownCleanup(item.content, cleanup);
      if (cleaned !== item.content) {
        item.content = cleaned;
        item.contentHash = sha1(normalizeMoodleHtmlForHash(cleaned));
        item.sizeBytes = Buffer.byteLength(cleaned, 'utf8');
      }
    }
  }

  // Opt-in same-section Label-vs-Forum duplicate suppression (high similarity + no unique extra links/files).
  let finalItems = items;
  if (cleanup.dedupeSectionLabels) {
    const deduped = deduplicateSectionLabels(items, notedForms);
    finalItems = deduped.items;
    if (deduped.suppressed > 0) {
      client.logger.info('scan', 'scan.labels-deduplicated', {
        courseId: course.id,
        suppressed: deduped.suppressed,
      });
    }
  }

  client.logger.info('scan', 'course.scan-complete', {
    courseId: course.id,
    courseName: resolvedCourse.fullname,
    source,
    expandActivities,
    items: finalItems.length,
    sections: sections.length,
    subsections: sections.filter((s) => s.isSubsection).length,
    notedForms: notedForms.length,
    warnings: warnings.length,
  });

  return {
    course: resolvedCourse,
    source,
    courseSummaryHtml: domData.courseSummaryHtml,
    downloadContentUrl: downloadContent?.url,
    courseZip,
    sections,
    items: finalItems,
    notedForms,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}

function normalizeTextForLabelCompare(markdown: string): string {
  const withoutHeader = markdown
    .replace(/^\[Open [^\]]+\]\(https?:\/\/[^)]+\)(?:\s*·\s*\*[^*\n]+\*)?\s*\n+---\s*\n+/im, '')
    .replace(/^#\s+[^\n]+\n+\[Open [^\]]+\]\(https?:\/\/[^)]+\)(?:\s*·\s*\*[^*\n]+\*)?\s*\n+---\s*\n+/im, '')
    .replace(/^\*By [^\n]+\*\s*$/gim, '');
  return withoutHeader
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[`*_#>~|[\]()]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractBodyUrls(markdown: string, ownSourceUrl?: string): Set<string> {
  const urls = new Set<string>();
  for (const match of markdown.matchAll(/https?:\/\/[^\s)>"']+/gi)) {
    const clean = match[0].replace(/[.,;:!?]+$/, '');
    if (ownSourceUrl && clean === ownSourceUrl) continue;
    urls.add(clean);
  }
  return urls;
}

/**
 * Pure helper for opt-in same-section Label-vs-Forum duplicate suppression.
 * Suppresses a Label note only when a Forum discussion post in the exact same section contains
 * >=90% of its words and >=80% of its word bigrams, the Label is >=120 normalized chars (>=15 words),
 * and the Label carries zero unique extra URLs or embedded child files/links.
 */
export function deduplicateSectionLabels(
  items: ArchiveItem[],
  notedForms: NotedFormItem[],
): { items: ArchiveItem[]; suppressed: number } {
  const forumsBySection = new Map<
    string,
    Array<{ title: string; wordCounts: Map<string, number>; bigrams: Set<string>; urls: Set<string> }>
  >();

  for (const item of items) {
    if (item.moduleType !== 'forum' || item.kind !== 'markdown' || !item.content) continue;
    if (item.key.includes(':forum-intro:')) continue;
    const norm = normalizeTextForLabelCompare(item.content);
    const words = norm.match(/[a-z0-9]{2,}/g) ?? [];
    if (words.length < 15) continue;
    const wordCounts = new Map<string, number>();
    for (const w of words) wordCounts.set(w, (wordCounts.get(w) ?? 0) + 1);
    const bigrams = new Set<string>();
    for (let i = 0; i < words.length - 1; i += 1) {
      bigrams.add(`${words[i]} ${words[i + 1]}`);
    }
    const sk = item.sectionPath.join('/');
    const list = forumsBySection.get(sk) ?? [];
    list.push({ title: item.title, wordCounts, bigrams, urls: extractBodyUrls(item.content, item.url) });
    forumsBySection.set(sk, list);
  }

  if (forumsBySection.size === 0) return { items, suppressed: 0 };

  // Detect any label that spawned embedded files or links so we never hide unique attachments.
  const labelsWithChildren = new Set<string>();
  for (const item of items) {
    const idx = item.key.indexOf(':label:');
    if (idx === -1) continue;
    const afterLabel = item.key.slice(idx + ':label:'.length);
    if (afterLabel.includes(':')) {
      const parentKey = item.key.slice(0, idx + ':label:'.length + afterLabel.indexOf(':'));
      labelsWithChildren.add(parentKey);
    }
  }

  const kept: ArchiveItem[] = [];
  let suppressed = 0;

  for (const item of items) {
    if (item.moduleType !== 'label' || item.kind !== 'markdown' || !item.content) {
      kept.push(item);
      continue;
    }
    const candidates = forumsBySection.get(item.sectionPath.join('/'));
    if (!candidates || candidates.length === 0 || labelsWithChildren.has(item.key)) {
      kept.push(item);
      continue;
    }

    const norm = normalizeTextForLabelCompare(item.content);
    const words = norm.match(/[a-z0-9]{2,}/g) ?? [];
    if (norm.length < 120 || words.length < 15) {
      kept.push(item);
      continue;
    }

    const labelUrls = extractBodyUrls(item.content, item.url);
    const labelWordCounts = new Map<string, number>();
    for (const w of words) labelWordCounts.set(w, (labelWordCounts.get(w) ?? 0) + 1);

    let matchedForumTitle: string | null = null;
    for (const forum of candidates) {
      // Safety guardrail: every body URL in the label must also appear in the forum post.
      let hasUniqueUrl = false;
      for (const u of labelUrls) {
        if (!forum.urls.has(u)) {
          hasUniqueUrl = true;
          break;
        }
      }
      if (hasUniqueUrl) continue;

      let matchedWords = 0;
      for (const [w, cnt] of labelWordCounts.entries()) {
        matchedWords += Math.min(cnt, forum.wordCounts.get(w) ?? 0);
      }
      const wordContainment = matchedWords / words.length;
      if (wordContainment < 0.9) continue;

      let matchedBigrams = 0;
      for (let i = 0; i < words.length - 1; i += 1) {
        if (forum.bigrams.has(`${words[i]} ${words[i + 1]}`)) matchedBigrams += 1;
      }
      const bigramContainment = matchedBigrams / Math.max(1, words.length - 1);
      if (bigramContainment >= 0.8) {
        matchedForumTitle = forum.title;
        break;
      }
    }

    if (matchedForumTitle) {
      suppressed += 1;
      notedForms.push({
        sectionPath: item.sectionPath,
        title: item.title,
        moduleType: 'label',
        note: `duplicate of forum post "${matchedForumTitle}"`,
      });
    } else {
      kept.push(item);
    }
  }

  return { items: kept, suppressed };
}

export function parseFolderHtml(
  html: string,
  baseUrl: string,
  origin: string,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup?: Partial<CleanupSettings>,
  fallbackHttpLastModified?: string,
): ArchiveItem[] {
  const $ = cheerio.load(html);
  const folderName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const pageDate = extractMoodlePageDate($, fallbackHttpLastModified) ?? mod.moodleDate;
  const links =
    $('.foldertree').first().length > 0
      ? $('.foldertree').first().find('a[href*="/pluginfile.php/"]')
      : $('#region-main').length > 0
        ? $('#region-main').find('a[href*="/pluginfile.php/"]')
        : $('a[href*="/pluginfile.php/"]');
  const found = new Map<string, ArchiveItem>();
  let fileIdx = 0;

  links.each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let url: URL;
    try {
      url = new URL(href, baseUrl);
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const match = url.pathname.match(FOLDER_PATTERN);
    if (!match?.[1]) return;
    const cleanUrl = `${url.origin}${url.pathname}`;
    if (found.has(cleanUrl)) return;
    fileIdx += 1;
    const rawParts = match[1].split('/').map((part) => safeDecodeSegment(part));
    const subDirs = rawParts.slice(0, -1).map((d) => sanitizeSegment(d, { fallback: 'sub' }));
    // Collapse redundant leading subfolder when the instructor uploaded a folder with the exact same name as the mod_folder activity.
    const cleanModTitle = sanitizeSegment(mod.name, { fallback: '' }).toLowerCase();
    if (subDirs.length > 0 && cleanModTitle && subDirs[0]!.toLowerCase() === cleanModTitle) {
      subDirs.shift();
    }
    const origName = rawParts[rawParts.length - 1] ?? 'file';
    const labelText = cleanLabel($(el).text()) || origName;
    const rowDate = normalizeMoodleDate(
      $(el).closest('li, tr, .fp-filename-icon').find('time[datetime]').first().attr('datetime') ||
        cleanLabel($(el).closest('li, tr').find('.fp-date, .fp-modified').first().text()),
    );
    const finalName = formatLayeredFileName(
      {
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        orderIndex: fileIdx,
        siteTitle: labelText,
        originalFilename: origName,
      },
      naming,
      cleanup,
    );

    found.set(cleanUrl, {
      key: `course:${course.id}:folder:${mod.id}:${sha1(cleanUrl).slice(0, 12)}`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: fileIdx,
      sectionPath: mod.sectionPath,
      sectionTitle: mod.sectionTitle,
      subsectionTitle: mod.subsectionTitle,
      moduleFolder: folderName,
      moduleId: mod.id,
      moduleType: 'folder',
      kind: 'file',
      title: labelText,
      relativePath: joinRelativePath([...mod.sectionPath, folderName, ...subDirs, finalName]),
      url: `${cleanUrl}?forcedownload=1`,
      moodleDate: rowDate ?? pageDate,
    });
  });

  const introHtml = $('.activity-description, #intro').first().html() || '';
  if (introHtml.trim()) {
    const rawMd = htmlToMarkdown(introHtml, baseUrl, mod.name);
    if (rawMd) {
      const md = withMoodleSourceLink(rawMd, mod.url, 'Open Folder on Moodle', pageDate);
      found.set(`${mod.url}#intro`, {
        key: `course:${course.id}:folder-intro:${mod.id}`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionPath: mod.sectionPath,
        moduleFolder: folderName,
        moduleId: mod.id,
        moduleType: 'folder',
        kind: 'markdown',
        title: `${mod.name} — Description`,
        relativePath: joinRelativePath([...mod.sectionPath, folderName, DESCRIPTION_FILENAME]),
        url: mod.url,
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(md)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: pageDate,
        isMetaFile: true,
      });
    }
  }

  return Array.from(found.values());
}

type RawHtmlSaver = (filename: string, rawContent: string) => Promise<string | null>;

async function expandFolder(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`folder-${mod.id}.html`, text);
  return parseFolderHtml(text, client.baseUrl, client.origin, course, mod, naming, cleanup, lastModified);
}

export interface ParsedAssignment {
  instructionsMd: string;
  instructionsHash: string;
  feedbackMd: string;
  feedbackHash: string;
  submitted: boolean | null;
  submissionStatus: string;
  grade: string;
  deadlines: Array<{ label: string; value: string }>;
  instructionsDate?: string;
  feedbackDate?: string;
  attachments: Array<{ url: string; subfolder: string; rawPath: string; label: string }>;
}

/**
 * Pure parser for Moodle assignment pages.
 * Separates assessment instructions (+ deadlines) from graded feedback (+ submission indicator & grade),
 * and intentionally excludes the student's own uploaded submission files.
 */
export function parseAssignmentHtml(
  html: string,
  modName: string,
  baseUrl: string,
  origin: string,
): ParsedAssignment {
  const $ = cheerio.load(html);
  const deadlines: Array<{ label: string; value: string }> = [];
  const seenDeadlines = new Set<string>();

  const pushDeadline = (label: string, value: string) => {
    const l = cleanLabel(label).replace(/:$/, '');
    const v = cleanLabel(value);
    if (!l || !v) return;
    const key = `${l.toLowerCase()}:${v.toLowerCase()}`;
    if (seenDeadlines.has(key)) return;
    seenDeadlines.add(key);
    deadlines.push({ label: l, value: v });
  };

  // Extract Moodle 4.x activity dates (Opened, Due, Cut-off date, etc.).
  $('.activity-dates div').each((_, el) => {
    const strong = cleanLabel($(el).find('strong').first().text());
    const full = cleanLabel($(el).text());
    if (strong && full.startsWith(strong)) {
      pushDeadline(strong, full.slice(strong.length).trim());
    } else if (full.includes(':')) {
      const idx = full.indexOf(':');
      pushDeadline(full.slice(0, idx), full.slice(idx + 1));
    }
  });

  // Extract submission status & time remaining (never downloading student's own submission files).
  let submissionStatus = '';
  let submitted: boolean | null = null;
  let lastModifiedText = '';
  $('.submissionstatustable tr').each((_, tr) => {
    const label = cleanLabel($(tr).find('th, td').first().text()).toLowerCase();
    const val = cleanLabel($(tr).find('td').last().text());
    if (!val) return;
    if (label.includes('submission status')) {
      submissionStatus = val;
      const lower = val.toLowerCase();
      if (lower.includes('submitted for grading')) submitted = true;
      else if (lower.includes('no attempt') || lower.includes('no submission') || lower.includes('draft')) submitted = false;
    } else if (label.includes('time remaining')) {
      pushDeadline('Time remaining', val);
    } else if (label.includes('due date')) {
      pushDeadline('Due', val);
    } else if (label.includes('last modified')) {
      lastModifiedText = val;
    }
  });

  // Extract grade and feedback rows from Moodle's feedback table.
  let grade = '';
  let gradedOnText = '';
  const feedbackRows: Array<{ label: string; value: string; rawHtml?: string }> = [];
  $('.feedbacktable tr').each((_, tr) => {
    const label = cleanLabel($(tr).find('th, td').first().text());
    const cell = $(tr).find('td').last();
    const val = cleanLabel(cell.text());
    if (!label || !val) return;
    const lower = label.toLowerCase();
    if (lower === 'grade' || lower.startsWith('grade ')) {
      grade = val;
    } else if (lower.includes('graded on')) {
      gradedOnText = val;
      feedbackRows.push({ label, value: val });
    } else if (lower.includes('feedback comments')) {
      feedbackRows.push({ label, value: val, rawHtml: cell.html() || '' });
    } else {
      feedbackRows.push({ label, value: val });
    }
  });

  // Collect Brief and Feedback attachments only (student submissions excluded).
  const attachments: Array<{ url: string; subfolder: string; rawPath: string; label: string }> = [];
  const seenUrls = new Set<string>();
  $('#region-main a[href*="/pluginfile.php/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let url: URL;
    try {
      url = new URL(href, baseUrl);
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    for (const [pattern, subfolder] of ASSIGN_PATTERNS) {
      const match = url.pathname.match(pattern);
      if (!match?.[1]) continue;
      const cleanUrl = `${url.origin}${url.pathname}`;
      if (seenUrls.has(cleanUrl)) break;
      seenUrls.add(cleanUrl);
      attachments.push({
        url: `${cleanUrl}?forcedownload=1`,
        subfolder,
        rawPath: match[1],
        label: cleanLabel($(el).text()),
      });
      break;
    }
  });

  // Build _Assessment Instructions.md
  const introHtml = $('#intro, .activity-description').first().html() || '';
  const instrParts: string[] = [`# ${modName}`];
  if (deadlines.length > 0) {
    instrParts.push('## Deadlines\n' + deadlines.map((d) => `- **${d.label}:** ${d.value}`).join('\n'));
  }
  if (introHtml.trim()) {
    const bodyMd = htmlToMarkdown(introHtml, baseUrl);
    if (bodyMd) instrParts.push(`## Instructions\n\n${bodyMd.trim()}`);
  }
  const instructionsMd = instrParts.length > 1 ? `${instrParts.join('\n\n')}\n` : '';
  const instructionsHash = sha1(normalizeMoodleHtmlForHash(instructionsMd));

  // Build _Graded Feedback.md
  const hasFeedbackFiles = attachments.some((a) => a.subfolder === 'Feedback');
  const fbParts: string[] = [`# ${modName} — Graded Feedback`];
  if (submitted !== null || submissionStatus) {
    const indicator = submitted === true ? 'Yes' : submitted === false ? 'No' : 'Unknown';
    fbParts.push(
      [
        '## Submission Status',
        `- **Submitted:** ${indicator}`,
        submissionStatus ? `- **Status:** ${submissionStatus}` : '',
        lastModifiedText ? `- **Last modified:** ${lastModifiedText}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  if (deadlines.length > 0) {
    fbParts.push('## Deadlines\n' + deadlines.map((d) => `- **${d.label}:** ${d.value}`).join('\n'));
  }
  if (grade) {
    fbParts.push(`## Grade\n- **${grade}**`);
  }
  if (feedbackRows.length > 0) {
    const renderedRows = feedbackRows.map((row) => {
      if (row.rawHtml) {
        const commentMd = htmlToMarkdown(row.rawHtml, baseUrl).trim();
        return `### ${row.label}\n\n${commentMd}`;
      }
      return `- **${row.label}:** ${row.value}`;
    });
    fbParts.push(`## Feedback\n\n${renderedRows.join('\n\n')}`);
  }
  if (hasFeedbackFiles) {
    fbParts.push('_See attached graded feedback files in the `Feedback/` subfolder._');
  }
  const feedbackMd = fbParts.length > 1 ? `${fbParts.join('\n\n')}\n` : '';
  const feedbackHash = sha1(normalizeMoodleHtmlForHash(feedbackMd));

  const openedEntry = deadlines.find((d) => /^(?:open|available)/i.test(d.label));
  const instructionsDate =
    extractMoodlePageDate($) ?? (openedEntry ? normalizeMoodleDate(openedEntry.value) : undefined);
  const feedbackDate =
    normalizeMoodleDate(gradedOnText) ?? normalizeMoodleDate(lastModifiedText) ?? instructionsDate;

  return {
    instructionsMd,
    instructionsHash,
    feedbackMd,
    feedbackHash,
    submitted,
    submissionStatus,
    grade,
    deadlines,
    instructionsDate,
    feedbackDate,
    attachments,
  };
}

async function expandAssignment(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`assign-${mod.id}.html`, text);
  const parsed = parseAssignmentHtml(text, mod.name, client.baseUrl, client.origin);
  const assignName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const results: ArchiveItem[] = [];
  const instrDate = parsed.instructionsDate ?? normalizeMoodleDate(lastModified) ?? mod.moodleDate;
  const fbDate = parsed.feedbackDate ?? instrDate;

  const assessmentMeta = {
    submitted: parsed.submitted,
    submissionStatus: parsed.submissionStatus,
    grade: parsed.grade,
    deadlines: parsed.deadlines,
  };

  if (parsed.instructionsMd) {
    const instrWithLink = withMoodleSourceLink(parsed.instructionsMd, mod.url, 'Open Assignment on Moodle', instrDate);
    results.push({
      key: `course:${course.id}:assign-instructions:${mod.id}`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionPath: mod.sectionPath,
      moduleFolder: assignName,
      moduleId: mod.id,
      moduleType: 'assign',
      kind: 'markdown',
      title: `${mod.name} — Instructions`,
      relativePath: joinRelativePath([...mod.sectionPath, assignName, ASSESSMENT_INSTRUCTIONS_FILENAME]),
      url: mod.url,
      content: instrWithLink,
      contentHash: sha1(normalizeMoodleHtmlForHash(instrWithLink)),
      sizeBytes: Buffer.byteLength(instrWithLink, 'utf8'),
      moodleDate: instrDate,
      isMetaFile: true,
      assessmentMeta,
    });
  }

  if (parsed.feedbackMd) {
    const fbWithLink = withMoodleSourceLink(parsed.feedbackMd, mod.url, 'Open Assignment on Moodle', fbDate);
    results.push({
      key: `course:${course.id}:assign-feedback:${mod.id}`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionPath: mod.sectionPath,
      moduleFolder: assignName,
      moduleId: mod.id,
      moduleType: 'assign',
      kind: 'markdown',
      title: `${mod.name} — Graded Feedback`,
      relativePath: joinRelativePath([...mod.sectionPath, assignName, GRADED_FEEDBACK_FILENAME]),
      url: mod.url,
      content: fbWithLink,
      contentHash: sha1(normalizeMoodleHtmlForHash(fbWithLink)),
      sizeBytes: Buffer.byteLength(fbWithLink, 'utf8'),
      moodleDate: fbDate,
      isMetaFile: true,
      assessmentMeta,
    });
  }

  parsed.attachments.forEach((att, idx) => {
    const fileIdx = idx + 1;
    const rawParts = att.rawPath.split('/').map((part) => safeDecodeSegment(part));
    const subDirs = rawParts.slice(0, -1).map((d) => sanitizeSegment(d, { fallback: 'sub' }));
    const origName = rawParts[rawParts.length - 1] ?? 'file';
    const labelText = att.label || origName;
    const finalName = formatLayeredFileName(
      {
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        orderIndex: fileIdx,
        siteTitle: labelText,
        originalFilename: origName,
      },
      naming,
      cleanup,
    );
    const cleanUrl = att.url.replace(/\?forcedownload=1$/, '');
    results.push({
      key: `course:${course.id}:assign:${mod.id}:${sha1(cleanUrl).slice(0, 12)}`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: fileIdx,
      sectionPath: mod.sectionPath,
      moduleFolder: assignName,
      moduleId: mod.id,
      moduleType: 'assign',
      kind: 'file',
      title: labelText,
      relativePath: joinRelativePath([...mod.sectionPath, assignName, att.subfolder, ...subDirs, finalName]),
      url: att.url,
      moodleDate: att.subfolder === 'Feedback' ? fbDate : instrDate,
    });
  });

  return results;
}

async function expandPage(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  includeHtmlSnapshots: boolean,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`page-${mod.id}.html`, text);
  const $ = cheerio.load(text);
  const pageDate = extractMoodlePageDate($, lastModified) ?? mod.moodleDate;
  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  const mainClone = main.clone();
  // Remove Moodle's bottom "Last modified: ..." footer so it isn't duplicated beneath the top header date.
  mainClone.find('.modified').remove();
  const innerHtml = mainClone.html() || '';
  if (!innerHtml.trim()) return [];

  const mdName = formatLayeredFileName(
    {
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionTitle: mod.sectionTitle,
      subsectionTitle: mod.subsectionTitle,
      orderIndex: mod.orderIndex,
      siteTitle: mod.name,
      ext: '.md',
    },
    naming,
    cleanup,
  );
  const rawMd = htmlToMarkdown(innerHtml, client.baseUrl, mod.name);
  const md = withMoodleSourceLink(rawMd, mod.url, 'Open Page on Moodle', pageDate);
  const hash = sha1(normalizeMoodleHtmlForHash(md));
  const out: ArchiveItem[] = [
    {
      key: `course:${course.id}:page:${mod.id}:md`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: mod.orderIndex,
      sectionPath: mod.sectionPath,
      moduleId: mod.id,
      moduleType: 'page',
      kind: 'markdown',
      title: mod.name,
      relativePath: joinRelativePath([...mod.sectionPath, mdName]),
      url: mod.url,
      content: md,
      contentHash: hash,
      sizeBytes: Buffer.byteLength(md, 'utf8'),
      moodleDate: pageDate,
    },
  ];

  if (includeHtmlSnapshots) {
    const htmlName = formatLayeredFileName(
      {
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        orderIndex: mod.orderIndex,
        siteTitle: mod.name,
        ext: '.html',
      },
      naming,
      cleanup,
    );
    const htmlDoc = buildStandaloneHtml(mod.name, innerHtml, client.baseUrl, collectStylesheetHrefs($, client.baseUrl));
    out.push({
      key: `course:${course.id}:page:${mod.id}:html`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: mod.orderIndex,
      sectionPath: mod.sectionPath,
      moduleId: mod.id,
      moduleType: 'page',
      kind: 'html',
      title: `${mod.name} (HTML)`,
      relativePath: joinRelativePath([...mod.sectionPath, htmlName]),
      content: htmlDoc,
      contentHash: hash,
      sizeBytes: Buffer.byteLength(htmlDoc, 'utf8'),
      moodleDate: pageDate,
    });
  }

  return out;
}

async function expandLink(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  linkFormat: 'url' | 'html',
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem> {
  let targetUrl = mod.url!;
  let linkDate: string | undefined = mod.moodleDate;
  try {
    const forceViewUrl = mod.url!.includes('?') ? `${mod.url!}&forceview=1` : `${mod.url!}?forceview=1`;
    const { text, lastModified } = await client.getText(forceViewUrl, signal);
    await saveRaw?.(`url-${mod.id}.html`, text);
    const $ = cheerio.load(text);
    linkDate = extractMoodlePageDate($, lastModified) ?? linkDate;
    const candidate =
      $('.urlworkaround a[href]').first().attr('href') ||
      $('#region-main iframe[src]').first().attr('src') ||
      $('#region-main object[data]').first().attr('data');
    const safe = safeHttpUrl(candidate, client.baseUrl);
    if (safe) targetUrl = safe;
  } catch {
    // Fallback to the Moodle activity URL itself.
  }

  const exported = buildLinkExport(mod.name, targetUrl, linkFormat);
  let linkTitle = mod.name;
  if (/^https?:\/\//i.test(linkTitle.trim())) {
    try {
      linkTitle = readableLinkLabel(linkTitle, new URL(targetUrl));
    } catch {
      // keep original title
    }
  }
  const linkName = formatLayeredFileName(
    {
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionTitle: mod.sectionTitle,
      subsectionTitle: mod.subsectionTitle,
      orderIndex: mod.orderIndex,
      siteTitle: linkTitle,
      ext: `.${exported.ext}`,
    },
    naming,
    cleanup,
  );
  return {
    key: `course:${course.id}:url:${mod.id}`,
    courseId: course.id,
    courseName: course.fullname,
    courseShortName: course.shortname,
    orderIndex: mod.orderIndex,
    sectionPath: mod.sectionPath,
    moduleId: mod.id,
    moduleType: 'url',
    kind: 'link',
    title: mod.name,
    relativePath: joinRelativePath([...mod.sectionPath, linkName]),
    url: targetUrl,
    content: exported.content,
    contentHash: sha1(exported.content),
    sizeBytes: Buffer.byteLength(exported.content, 'utf8'),
    moodleDate: linkDate,
  };
}

async function expandQuiz(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`quiz-${mod.id}.html`, text);
  const $ = cheerio.load(text);
  const quizDate = extractMoodlePageDate($, lastModified) ?? mod.moodleDate;
  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  if (main.find('.quizreviewsummary, .quizattemptsummary').length === 0) {
    return [];
  }

  const quizName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const styles = collectStylesheetHrefs($, client.baseUrl);
  const reviewUrls: string[] = [];
  const reviewSet = new Set<string>();

  main.find('a[href*="/mod/quiz/review.php?attempt="]').each((_, el) => {
    const href = $(el).attr('href');
    const abs = href ? safeAbsoluteUrl(href, client.baseUrl) : undefined;
    if (!abs || new URL(abs).origin !== client.origin) return;
    if (!reviewSet.has(abs)) {
      reviewSet.add(abs);
      reviewUrls.push(abs);
    }
    const idx = reviewUrls.indexOf(abs);
    $(el).attr('href', encodeURIComponent(`Attempt ${idx + 1}.html`));
    $(el).attr('data-local', '');
  });

  const overviewHtml = buildStandaloneHtml(mod.name, main.html() || '', client.baseUrl, styles);
  const out: ArchiveItem[] = [
    {
      key: `course:${course.id}:quiz:${mod.id}:overview`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionPath: mod.sectionPath,
      moduleFolder: quizName,
      moduleId: mod.id,
      moduleType: 'quiz',
      kind: 'html',
      title: `${mod.name} — Overview`,
      relativePath: joinRelativePath([...mod.sectionPath, quizName, 'Overview.html']),
      content: overviewHtml,
      contentHash: sha1(normalizeMoodleHtmlForHash(overviewHtml)),
      sizeBytes: Buffer.byteLength(overviewHtml, 'utf8'),
      moodleDate: quizDate,
      isMetaFile: true,
    },
  ];

  for (let i = 0; i < reviewUrls.length; i += 1) {
    const reviewUrl = reviewUrls[i]!;
    const fullReviewUrl = reviewUrl.includes('?') ? `${reviewUrl}&showall=1` : `${reviewUrl}?showall=1`;
    try {
      const reviewRes = await client.getText(fullReviewUrl, signal);
      const r$ = cheerio.load(reviewRes.text);
      const content =
        r$('#region-main [role="main"]').first().length > 0
          ? r$('#region-main [role="main"]').first()
          : r$('#region-main');
      if (content.find('.que, .quizreviewsummary').length === 0) continue;
      let attemptDate: string | undefined;
      content.find('.quizreviewsummary tr').each((_, tr) => {
        const label = cleanLabel(r$(tr).find('th, td').first().text()).toLowerCase();
        const val = cleanLabel(r$(tr).find('td').last().text());
        if (!val) return;
        if (label.includes('completed on') || (!attemptDate && label.includes('started on'))) {
          const parsed = normalizeMoodleDate(val);
          if (parsed) attemptDate = parsed;
        }
      });
      attemptDate = attemptDate ?? extractMoodlePageDate(r$, reviewRes.lastModified) ?? quizDate;
      const attemptHtml = buildStandaloneHtml(
        `${mod.name} — Attempt ${i + 1}`,
        content.html() || '',
        client.baseUrl,
        collectStylesheetHrefs(r$, client.baseUrl),
      );
      out.push({
        key: `course:${course.id}:quiz:${mod.id}:attempt-${i + 1}`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        orderIndex: i + 1,
        sectionPath: mod.sectionPath,
        moduleFolder: quizName,
        moduleId: mod.id,
        moduleType: 'quiz',
        kind: 'html',
        title: `${mod.name} — Attempt ${i + 1}`,
        relativePath: joinRelativePath([...mod.sectionPath, quizName, `Attempt ${i + 1}.html`]),
        content: attemptHtml,
        contentHash: sha1(normalizeMoodleHtmlForHash(attemptHtml)),
        sizeBytes: Buffer.byteLength(attemptHtml, 'utf8'),
        moodleDate: attemptDate,
      });
    } catch {
      // Skip non-reviewable attempts cleanly.
    }
  }

  return out;
}

async function expandBook(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  includeHtmlSnapshots: boolean,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`book-${mod.id}.html`, text);
  const $ = cheerio.load(text);
  const bookDate = extractMoodlePageDate($, lastModified) ?? mod.moodleDate;
  const bookName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const chapterLinks: Array<{ url: string; title: string }> = [];
  const seen = new Set<string>();

  $('.book_toc a[href*="chapterid="], #mod_book-chaptersnavigation a[href*="chapterid="]').each((_, el) => {
    const href = $(el).attr('href');
    const abs = href ? safeAbsoluteUrl(href, client.baseUrl) : undefined;
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    chapterLinks.push({ url: abs, title: cleanLabel($(el).text()) || `Chapter ${chapterLinks.length + 1}` });
  });

  if (chapterLinks.length === 0) {
    chapterLinks.push({ url: mod.url!, title: mod.name });
  }

  const out: ArchiveItem[] = [];
  for (let i = 0; i < chapterLinks.length; i += 1) {
    const chapter = chapterLinks[i]!;
    const chRes = i === 0 && chapter.url === mod.url ? { text, lastModified } : await client.getText(chapter.url, signal);
    if (!(i === 0 && chapter.url === mod.url)) {
      const chIdMatch = chapter.url.match(/[?&]chapterid=(\d+)/i);
      const chTag = chIdMatch?.[1] ?? String(i + 1);
      await saveRaw?.(`book-${mod.id}-ch-${chTag}.html`, chRes.text);
    }
    const c$ = cheerio.load(chRes.text);
    const chDate = extractMoodlePageDate(c$, chRes.lastModified) ?? bookDate;
    const contentHtml = c$('.book_content, #region-main [role="main"]').first().html() || '';
    if (!contentHtml.trim()) continue;
    const chMdName = formatLayeredFileName(
      {
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        orderIndex: i + 1,
        siteTitle: chapter.title,
        ext: '.md',
      },
      { ...naming, indexFiles: true },
      cleanup,
    );
    const rawMd = htmlToMarkdown(contentHtml, client.baseUrl, chapter.title);
    const md = withMoodleSourceLink(rawMd, chapter.url, 'Open Chapter on Moodle', chDate);
    const hash = sha1(normalizeMoodleHtmlForHash(md));

    out.push({
      key: `course:${course.id}:book:${mod.id}:ch-${i + 1}:md`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: i + 1,
      sectionPath: mod.sectionPath,
      moduleFolder: bookName,
      moduleId: mod.id,
      moduleType: 'book',
      kind: 'markdown',
      title: `${mod.name} — ${chapter.title}`,
      relativePath: joinRelativePath([...mod.sectionPath, bookName, chMdName]),
      url: chapter.url,
      content: md,
      contentHash: hash,
      sizeBytes: Buffer.byteLength(md, 'utf8'),
      moodleDate: chDate,
    });

    if (includeHtmlSnapshots) {
      const chHtmlName = chMdName.replace(/\.md$/i, '.html');
      const htmlDoc = buildStandaloneHtml(
        `${mod.name} — ${chapter.title}`,
        contentHtml,
        client.baseUrl,
        collectStylesheetHrefs(c$, client.baseUrl),
      );
      out.push({
        key: `course:${course.id}:book:${mod.id}:ch-${i + 1}:html`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        orderIndex: i + 1,
        sectionPath: mod.sectionPath,
        moduleFolder: bookName,
        moduleId: mod.id,
        moduleType: 'book',
        kind: 'html',
        title: `${mod.name} — ${chapter.title} (HTML)`,
        relativePath: joinRelativePath([...mod.sectionPath, bookName, chHtmlName]),
        content: htmlDoc,
        contentHash: hash,
        sizeBytes: Buffer.byteLength(htmlDoc, 'utf8'),
        moodleDate: chDate,
      });
    }
  }

  return out;
}

async function expandForum(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  includeHtmlSnapshots: boolean,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`forum-${mod.id}.html`, text);
  const $ = cheerio.load(text);
  const forumDate = extractMoodlePageDate($, lastModified) ?? mod.moodleDate;
  const forumName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const out: ArchiveItem[] = [];

  const discussions: Array<{ id: string; url: string; title: string; listDate?: string }> = [];
  const seen = new Set<string>();
  $('a[href*="/mod/forum/discuss.php?d="]').each((_, el) => {
    const href = $(el).attr('href');
    const abs = href ? safeAbsoluteUrl(href, client.baseUrl) : undefined;
    if (!abs || new URL(abs).origin !== client.origin) return;
    const dId = new URL(abs).searchParams.get('d');
    if (!dId || seen.has(dId)) return;
    seen.add(dId);
    const title = cleanLabel($(el).text()) || `Discussion ${dId}`;
    const row = $(el).closest('tr');
    const rowTime = row.find('time[datetime]').last().attr('datetime') || row.find('td.lastpost time').first().attr('datetime');
    discussions.push({ id: dId, url: abs, title, listDate: normalizeMoodleDate(rowTime) });
  });

  const introHtml = $('#intro, .activity-description').first().html() || '';
  const introPlain = cleanLabel(introHtml);
  const isBoilerplateIntro = !introPlain || DEFAULT_FORUM_BOILERPLATE_RE.test(introPlain);

  // Skip creating an empty folder with only Moodle's default "General news and announcements" boilerplate
  // when the forum has zero discussions (common duplicate-template artifact on Moodle courses).
  if (discussions.length === 0 && isBoilerplateIntro) {
    return [];
  }

  if (introHtml.trim()) {
    const rawMd = htmlToMarkdown(introHtml, client.baseUrl, mod.name);
    if (rawMd) {
      const md = withMoodleSourceLink(rawMd, mod.url, 'Open Forum on Moodle', forumDate);
      out.push({
        key: `course:${course.id}:forum-intro:${mod.id}`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionPath: mod.sectionPath,
        moduleFolder: forumName,
        moduleId: mod.id,
        moduleType: 'forum',
        kind: 'markdown',
        title: `${mod.name} — Description`,
        relativePath: joinRelativePath([...mod.sectionPath, forumName, DESCRIPTION_FILENAME]),
        url: mod.url,
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(md)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: forumDate,
        isMetaFile: true,
      });
    }
  }

  // Cap per-forum fetches at 40 threads to stay polite on busy announcement/Q&A forums.
  for (let i = 0; i < Math.min(discussions.length, 40); i += 1) {
    const disc = discussions[i]!;
    try {
      const discRes = await client.getText(disc.url, signal);
      await saveRaw?.(`forum-${mod.id}-d-${disc.id}.html`, discRes.text);
      const d$ = cheerio.load(discRes.text);
      const posts: string[] = [];
      const postDates: string[] = [];
      const normTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const discTitleNorm = normTitle(disc.title);

      // Moodle 4.x nests `.forumpost` inside `article.forum-post-container`; select only top-level post nodes
      // so the same post is never emitted twice.
      const postEls =
        d$('article.forum-post-container').length > 0
          ? d$('article.forum-post-container')
          : d$('.forumpost').filter((_, el) => d$(el).parents('article.forum-post-container, .forumpost').length === 0);

      postEls.each((postIdx, postEl) => {
        const post = d$(postEl);
        const subject = cleanLabel(post.find('[data-region-content="forum-post-core-subject"], .subject').first().text());
        const author = cleanLabel(post.find('a[href*="/user/view.php"], .author').first().text());
        const postTimeRaw =
          post.find('header time[datetime], .author-info time[datetime], time[datetime]').first().attr('datetime') ||
          cleanLabel(post.find('header time, .author-info time, time').first().text());
        const postDate = normalizeMoodleDate(postTimeRaw);
        if (postDate) postDates.push(postDate);
        const bodyEl = post.find('.post-content-container, .posting, [data-region-content="forum-post-core-body"]').first().clone();
        // Strip Moodle 4.x header/action/reply-count chrome that can nest inside the post container.
        bodyEl.find('.header, .author-info, .post-actions, .commands, .replies, .forum-post-replies, .post-replies, [data-region="post-action"]').remove();
        let bodyMd = htmlToMarkdown(bodyEl.html() || '', client.baseUrl)
          .replace(/^\s*Number of replies:\s*\d+\s*$/gim, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        if (!bodyMd) return;

        // Remove duplicate leading heading if the post body repeats the discussion/post subject.
        const bodyLines = bodyMd.split('\n');
        const firstHeading = bodyLines[0]?.match(/^#{1,6}\s+(.+)$/)?.[1];
        if (firstHeading && (normTitle(firstHeading) === discTitleNorm || (subject && normTitle(firstHeading) === normTitle(subject)))) {
          bodyMd = bodyLines.slice(1).join('\n').replace(/^\n+/, '').trim();
        }
        if (!bodyMd) return;

        const sameAsDiscTitle = !subject || normTitle(subject) === discTitleNorm;
        const bodyAlreadyHasAuthor = Boolean(author && new RegExp(`^by\\s+\\[?${author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(bodyMd));
        const headerLines: string[] = [];
        if (!sameAsDiscTitle || postIdx > 0) {
          headerLines.push(`## ${subject || `Reply ${postIdx}`}`);
        }
        const shortPostDate = formatMoodleDateShort(postDate);
        if (author && !bodyAlreadyHasAuthor) {
          headerLines.push(shortPostDate ? `*By ${author} · ${shortPostDate}*` : `*By ${author}*`);
        } else if (!author && shortPostDate) {
          headerLines.push(`*${shortPostDate}*`);
        }
        posts.push(headerLines.length > 0 ? `${headerLines.join('\n')}\n\n${bodyMd}` : bodyMd);
      });

      if (posts.length === 0) continue;
      // Pick the latest ISO post date (most recently edited/replied), falling back to listDate / HTTP Last-Modified.
      const discDate =
        postDates.sort((a, b) => a.localeCompare(b)).at(-1) ??
        disc.listDate ??
        extractMoodlePageDate(d$, discRes.lastModified) ??
        forumDate;
      const md = withMoodleSourceLink(
        `# ${disc.title}\n\n${posts.join('\n\n---\n\n')}\n`,
        disc.url,
        'Open Discussion on Moodle',
        discDate,
      );
      const fname = formatLayeredFileName(
        {
          courseName: course.fullname,
          courseShortName: course.shortname,
          sectionTitle: mod.sectionTitle,
          subsectionTitle: mod.subsectionTitle,
          orderIndex: i + 1,
          siteTitle: disc.title,
          ext: '.md',
        },
        naming,
        cleanup,
      );
      const hash = sha1(normalizeMoodleHtmlForHash(md));
      out.push({
        key: `course:${course.id}:forum:${mod.id}:d-${disc.id}:md`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        orderIndex: i + 1,
        sectionPath: mod.sectionPath,
        moduleFolder: forumName,
        moduleId: mod.id,
        moduleType: 'forum',
        kind: 'markdown',
        title: `${mod.name} — ${disc.title}`,
        relativePath: joinRelativePath([...mod.sectionPath, forumName, fname]),
        url: disc.url,
        content: md,
        contentHash: hash,
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: discDate,
      });

      if (includeHtmlSnapshots) {
        const htmlMain = d$('#region-main [role="main"]').first().html() || '';
        const htmlDoc = buildStandaloneHtml(disc.title, htmlMain, client.baseUrl, collectStylesheetHrefs(d$, client.baseUrl));
        out.push({
          key: `course:${course.id}:forum:${mod.id}:d-${disc.id}:html`,
          courseId: course.id,
          courseName: course.fullname,
          courseShortName: course.shortname,
          orderIndex: i + 1,
          sectionPath: mod.sectionPath,
          moduleFolder: forumName,
          moduleId: mod.id,
          moduleType: 'forum',
          kind: 'html',
          title: `${mod.name} — ${disc.title} (HTML)`,
          relativePath: joinRelativePath([...mod.sectionPath, forumName, fname.replace(/\.md$/i, '.html')]),
          content: htmlDoc,
          contentHash: hash,
          sizeBytes: Buffer.byteLength(htmlDoc, 'utf8'),
          moodleDate: discDate,
        });
      }
    } catch {
      // Skip unreadable thread cleanly.
    }
  }

  return out;
}

async function expandLesson(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const lessonName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const visited = new Set<string>();
  const pages: string[] = [];
  let lessonDate: string | undefined = mod.moodleDate;
  let nextUrl: string | undefined = mod.url!;

  for (let step = 0; step < 25 && nextUrl; step += 1) {
    if (visited.has(nextUrl)) break;
    visited.add(nextUrl);
    const { text, lastModified } = await client.getText(nextUrl, signal);
    await saveRaw?.(`lesson-${mod.id}-p-${step + 1}.html`, text);
    const $ = cheerio.load(text);
    lessonDate = extractMoodlePageDate($, lastModified) ?? lessonDate;
    const box = $('.contents, #region-main .box.py-3, #region-main [role="main"]').first();
    const contentHtml = box.html() || '';
    if (contentHtml.trim()) {
      const md = htmlToMarkdown(contentHtml, client.baseUrl, `Page ${step + 1}`);
      if (md) pages.push(md);
    }

    const nextHref = $('a[href*="/mod/lesson/view.php"][href*="pageid="]').first().attr('href');
    const resolved = nextHref ? safeAbsoluteUrl(nextHref, client.baseUrl) : undefined;
    nextUrl = resolved && new URL(resolved).origin === client.origin && !visited.has(resolved) ? resolved : undefined;
  }

  if (pages.length === 0) return [];
  const fullMd = withMoodleSourceLink(`# ${mod.name}\n\n${pages.join('\n---\n\n')}\n`, mod.url, 'Open Lesson on Moodle', lessonDate);
  return [
    {
      key: `course:${course.id}:lesson:${mod.id}:md`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: mod.orderIndex,
      sectionPath: mod.sectionPath,
      moduleFolder: lessonName,
      moduleId: mod.id,
      moduleType: 'lesson',
      kind: 'markdown',
      title: `${mod.name} — Lesson`,
      relativePath: joinRelativePath([...mod.sectionPath, lessonName, LESSON_FILENAME]),
      url: mod.url,
      content: fullMd,
      contentHash: sha1(normalizeMoodleHtmlForHash(fullMd)),
      sizeBytes: Buffer.byteLength(fullMd, 'utf8'),
      moodleDate: lessonDate,
      isMetaFile: true,
    },
  ];
}

async function expandWorkshop(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  cleanup: CleanupSettings,
  signal?: AbortSignal,
  saveRaw?: RawHtmlSaver,
): Promise<ArchiveItem[]> {
  const { text, lastModified } = await client.getText(mod.url!, signal);
  await saveRaw?.(`workshop-${mod.id}.html`, text);
  const $ = cheerio.load(text);
  const workshopDate = extractMoodlePageDate($, lastModified) ?? mod.moodleDate;
  const workshopName = formatFolderSegment(mod.name, mod.orderIndex, naming, cleanup);
  const out: ArchiveItem[] = [];

  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  const mainHtml = main.html() || '';
  if (mainHtml.trim()) {
    const rawMd = htmlToMarkdown(mainHtml, client.baseUrl, mod.name);
    if (rawMd) {
      const md = withMoodleSourceLink(rawMd, mod.url, 'Open Workshop on Moodle', workshopDate);
      out.push({
        key: `course:${course.id}:workshop:${mod.id}:md`,
        courseId: course.id,
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionPath: mod.sectionPath,
        moduleFolder: workshopName,
        moduleId: mod.id,
        moduleType: 'workshop',
        kind: 'markdown',
        title: `${mod.name} — Workshop`,
        relativePath: joinRelativePath([...mod.sectionPath, workshopName, WORKSHOP_FILENAME]),
        url: mod.url,
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(md)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        moodleDate: workshopDate,
        isMetaFile: true,
      });
    }
  }

  const seenUrls = new Set<string>();
  let fileIdx = 0;
  main.find('a[href*="/pluginfile.php/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let url: URL;
    try {
      url = new URL(href, client.baseUrl);
    } catch {
      return;
    }
    if (url.origin !== client.origin) return;
    const match = url.pathname.match(WORKSHOP_PATTERN);
    if (!match?.[1]) return;
    const cleanUrl = `${url.origin}${url.pathname}`;
    if (seenUrls.has(cleanUrl)) return;
    seenUrls.add(cleanUrl);
    fileIdx += 1;
    const origName = safeDecodeSegment(match[1].split('/').pop() ?? 'file');
    const labelText = cleanLabel($(el).text()) || origName;
    const finalName = formatLayeredFileName(
      {
        courseName: course.fullname,
        courseShortName: course.shortname,
        sectionTitle: mod.sectionTitle,
        subsectionTitle: mod.subsectionTitle,
        orderIndex: fileIdx,
        siteTitle: labelText,
        originalFilename: origName,
      },
      naming,
      cleanup,
    );
    out.push({
      key: `course:${course.id}:workshop:${mod.id}:${sha1(cleanUrl).slice(0, 12)}`,
      courseId: course.id,
      courseName: course.fullname,
      courseShortName: course.shortname,
      orderIndex: fileIdx,
      sectionPath: mod.sectionPath,
      moduleFolder: workshopName,
      moduleId: mod.id,
      moduleType: 'workshop',
      kind: 'file',
      title: labelText,
      relativePath: joinRelativePath([...mod.sectionPath, workshopName, finalName]),
      url: `${cleanUrl}?forcedownload=1`,
      moodleDate: workshopDate,
    });
  });

  return out;
}

/**
 * 100% offline replay of `scanCourse()` using exact cached Moodle HTML/JSON snapshots
 * stored in `<outDir>/.audits/raw-html/course-<id>/` (0 network requests).
 *
 * Returns `null` if no `course.html` snapshot exists for this course.
 */
export async function scanCourseFromRawHtml(
  outDir: string,
  course: CourseSummary,
  baseUrl: string,
  options: Omit<ScanCourseOptions, 'saveRawHtml' | 'skipKnownModules'> = {},
): Promise<CourseScanResult | null> {
  const rawDir = getRawHtmlDir(outDir, course.id);
  let cachedNames: string[];
  try {
    cachedNames = await fs.readdir(rawDir);
  } catch {
    return null;
  }
  const fileSet = new Set(cachedNames);
  if (!fileSet.has('course.html')) return null;

  const cleanBase = baseUrl.replace(/\/+$/, '') || 'https://moodle.local';
  let origin = 'https://moodle.local';
  try {
    origin = new URL(cleanBase).origin;
  } catch {
    // Keep fallback origin.
  }

  const readCached = async (filename: string): Promise<string | null> => {
    if (!fileSet.has(filename)) return null;
    try {
      return await fs.readFile(path.join(rawDir, filename), 'utf8');
    } catch {
      return null;
    }
  };

  const lessonStepCounts = new Map<string, number>();
  const noop = () => undefined;
  const offlineClient = {
    baseUrl: cleanBase,
    origin,
    logger: {
      info: noop,
      warn: noop,
      debug: noop,
      error: noop,
      snapshot: noop,
      close: noop,
    },
    async callAjax<T = unknown>(methodname: string): Promise<T> {
      if (methodname === 'core_courseformat_get_state') {
        const raw = await readCached('state.json');
        if (raw) return JSON.parse(raw) as T;
      }
      throw new Error('offline-raw-html-ajax-miss');
    },
    async getText(url: string): Promise<{ status: number; finalUrl: string; text: string; lastModified?: string }> {
      let parsed: URL;
      try {
        parsed = new URL(url, cleanBase);
      } catch {
        return { status: 404, finalUrl: url, text: '' };
      }
      const pathname = parsed.pathname.toLowerCase();
      const id = parsed.searchParams.get('id') ?? '';

      let filename: string | null = null;
      if (pathname.endsWith('/course/view.php')) {
        filename = 'course.html';
      } else if (pathname.endsWith('/mod/forum/discuss.php')) {
        const discId = parsed.searchParams.get('d') ?? '';
        if (discId) {
          filename = cachedNames.find((n) => n.endsWith(`-d-${discId}.html`) && n.startsWith('forum-')) ?? null;
        }
      } else if (pathname.endsWith('/mod/book/view.php') && id) {
        const chId = parsed.searchParams.get('chapterid');
        if (chId && fileSet.has(`book-${id}-ch-${chId}.html`)) {
          filename = `book-${id}-ch-${chId}.html`;
        } else {
          filename = `book-${id}.html`;
        }
      } else if (pathname.endsWith('/mod/lesson/view.php') && id) {
        const nextStep = (lessonStepCounts.get(id) ?? 0) + 1;
        lessonStepCounts.set(id, nextStep);
        filename = `lesson-${id}-p-${nextStep}.html`;
      } else {
        const modMatch = pathname.match(/\/mod\/(folder|assign|page|url|quiz|forum|workshop)\/view\.php$/);
        if (modMatch?.[1] && id) {
          filename = `${modMatch[1]}-${id}.html`;
        }
      }

      if (filename) {
        const text = await readCached(filename);
        if (text !== null) {
          return { status: 200, finalUrl: url, text };
        }
      }
      return { status: 404, finalUrl: url, text: '' };
    },
  } as unknown as MoodleClient;

  return scanCourse(offlineClient, course, {
    ...options,
    outDir,
    expandActivities: true,
    saveRawHtml: false,
    skipKnownModules: false,
  });
}
