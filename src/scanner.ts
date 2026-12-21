import * as cheerio from 'cheerio';
import { detectAccessWarning, isLoginPageHtml, type MoodleClient } from './client.js';
import { describeError, redactUrl } from './logger.js';
import {
  buildLinkExport,
  buildStandaloneHtml,
  htmlToMarkdown,
  normalizeMoodleHtmlForHash,
  safeHttpUrl,
  sha1,
} from './html.js';
import {
  formatFolderSegment,
  formatLayeredFileName,
  resolveContentFilters,
  resolveNamingSettings,
} from './naming.js';
import { cleanLabel, joinRelativePath, safeDecodeSegment, sanitizeSegment } from './paths.js';
import type {
  ArchiveItem,
  ContentFilters,
  CourseScanResult,
  CourseSectionNode,
  CourseSummary,
  ModuleKind,
  NamingSettings,
  NotedFormItem,
} from './types.js';

interface RawStateSection {
  id: number | string;
  number?: number;
  title?: string;
  name?: string;
  component?: string | null;
  parentsectionid?: number | string | null;
  uservisible?: boolean;
  summary?: string;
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
}

export interface ScanCourseOptions {
  expandActivities?: boolean;
  linkFormat?: 'url' | 'html';
  includeHtmlSnapshots?: boolean;
  naming?: Partial<NamingSettings>;
  filters?: Partial<ContentFilters>;
  signal?: AbortSignal;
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
): { sections: CourseSectionNode[]; modules: DiscoveredModule[] } {
  const naming = resolveNamingSettings(rawNaming);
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
      const fallback = formatFolderSegment(section.title || section.name || `Section ${key}`, undefined, naming);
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
        const childFolder = formatFolderSegment(subTitle, subsectionOrder.get(key), naming);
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
    const folder = formatFolderSegment(titleText, secNum, naming);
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
      : [formatFolderSegment(`Section ${cm.sectionnumber ?? 0}`, Number(cm.sectionnumber ?? 0), naming)];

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

/**
 * Pure DOM parser for Moodle 3.9–4.5 course pages.
 * Extracts course summary, sections, subsections, section summaries, labels, and modules.
 */
export function parseCourseDom(
  html: string,
  baseUrl: string,
  rawNaming?: Partial<NamingSettings>,
): {
  courseTitle: string | null;
  courseSummaryHtml: string;
  sections: CourseSectionNode[];
  modules: DiscoveredModule[];
  sectionSummaries: Map<string, string>;
  sectionSummariesByNumber: Map<number, string>;
  labels: Array<{
    id: string;
    sectionId: string;
    sectionPath: string[];
    sectionTitle?: string;
    subsectionTitle?: string;
    orderIndex: number;
    title: string;
    html: string;
  }>;
} {
  const naming = resolveNamingSettings(rawNaming);
  const $ = cheerio.load(html);
  const courseTitle =
    cleanLabel($('header#page-header h1, .page-header-headings h1, h1').first().text()) || null;

  const courseSummaryHtml =
    $('.course-content > .summary, #course-header-summary, .course-description, .block_course_summary .content .no-overflow')
      .first()
      .html() || '';

  const sections: CourseSectionNode[] = [];
  const modules: DiscoveredModule[] = [];
  const sectionSummaries = new Map<string, string>();
  const sectionSummariesByNumber = new Map<number, string>();
  const labels: Array<{
    id: string;
    sectionId: string;
    sectionPath: string[];
    sectionTitle?: string;
    subsectionTitle?: string;
    orderIndex: number;
    title: string;
    html: string;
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
      const childName = formatFolderSegment(subsectionTitle, nextOrder, naming);
      pathParts = parentNode ? [...parentNode.pathParts, childName] : [childName];
    } else {
      pathParts = [formatFolderSegment(sectionTitle, sectionNum, naming)];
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

    sections.push({
      id: sectionId,
      number: sectionNum,
      title: rawTitle || `Section ${sectionNum}`,
      pathParts,
      isSubsection,
      summaryHtml,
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
        const snippet = cleanLabel(labelHtml).slice(0, 48) || `Note ${itemCounter}`;
        labels.push({
          id: actId,
          sectionId,
          sectionPath: pathParts,
          sectionTitle,
          subsectionTitle,
          orderIndex: itemCounter,
          title: snippet,
          html: labelHtml,
        });
        return;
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
      });
    });
  });

  return { courseTitle, courseSummaryHtml, sections, modules, sectionSummaries, sectionSummariesByNumber, labels };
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
    externalLinks.push({ url: safe, label: (label || parsed.hostname).slice(0, 60) });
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
  const warnings: string[] = [];

  const courseViewUrl = `${client.baseUrl}/course/view.php?id=${course.id}`;
  const pageRes = await client.getText(courseViewUrl, signal);
  const accessWarn = detectAccessWarning(pageRes.status, new Headers(), pageRes.text.slice(0, 1500), courseViewUrl);
  if (accessWarn) {
    throw new Error(accessWarn.message);
  }
  if (pageRes.status >= 400 || isLoginPageHtml(pageRes.text, pageRes.finalUrl)) {
    throw new Error(`Cannot access course ${course.id} (HTTP ${pageRes.status} or login required).`);
  }

  const domData = parseCourseDom(pageRes.text, client.baseUrl, naming);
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
    client.logger.snapshot(`course-${course.id}-state.json`, JSON.stringify(parsedState, null, 2));
    const ajaxResult = parseAjaxCourseState(parsedState, client.baseUrl, naming);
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
        };
      });
      modules = ajaxResult.modules;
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

  // 0. Course-level summary.
  if (filters.summaries && domData.courseSummaryHtml.trim()) {
    const md = htmlToMarkdown(domData.courseSummaryHtml, client.baseUrl, resolvedCourse.fullname);
    if (md) {
      items.push({
        key: `course:${course.id}:course-summary`,
        courseId: course.id,
        courseName: resolvedCourse.fullname,
        courseShortName: resolvedCourse.shortname,
        sectionPath: [],
        moduleType: 'course_summary',
        kind: 'markdown',
        title: `${resolvedCourse.fullname} — Course Summary`,
        relativePath: '_Course Summary.md',
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(domData.courseSummaryHtml)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        isMetaFile: true,
      });
      pushDescriptionLinks(domData.courseSummaryHtml, [], `course:${course.id}:course-summary`);
    }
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
      const md = htmlToMarkdown(label.html, client.baseUrl);
      if (!md) continue;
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
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(label.html)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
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

  // 3. Collect and expand course modules (bounded concurrency for fast scans while staying polite).
  const modulesToExpand: DiscoveredModule[] = [];
  const notedForms: NotedFormItem[] = [];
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
        filenameFromResponse: true,
      });
      continue;
    }

    if (!expandActivities) {
      const supported = ['folder', 'assign', 'page', 'url', 'quiz', 'book', 'forum', 'lesson', 'workshop'];
      if (supported.includes(mod.module)) {
        const folderName = formatFolderSegment(mod.name, mod.orderIndex, naming);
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
        });
      }
      continue;
    }

    modulesToExpand.push(mod);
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
          result = await expandFolder(client, resolvedCourse, mod, naming, signal);
        } else if (mod.module === 'assign') {
          result = await expandAssignment(client, resolvedCourse, mod, naming, signal);
        } else if (mod.module === 'page') {
          result = await expandPage(client, resolvedCourse, mod, includeHtmlSnapshots, naming, signal);
        } else if (mod.module === 'url') {
          const linkItem = await expandLink(client, resolvedCourse, mod, linkFormat, naming, signal);
          if (linkItem.url) knownExternalUrls.add(linkItem.url);
          result = [linkItem];
        } else if (mod.module === 'quiz') {
          result = await expandQuiz(client, resolvedCourse, mod, naming, signal);
        } else if (mod.module === 'book') {
          result = await expandBook(client, resolvedCourse, mod, includeHtmlSnapshots, naming, signal);
        } else if (mod.module === 'forum') {
          result = await expandForum(client, resolvedCourse, mod, includeHtmlSnapshots, naming, signal);
        } else if (mod.module === 'lesson') {
          result = await expandLesson(client, resolvedCourse, mod, naming, signal);
        } else if (mod.module === 'workshop') {
          result = await expandWorkshop(client, resolvedCourse, mod, naming, signal);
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

  client.logger.info('scan', 'course.scan-complete', {
    courseId: course.id,
    courseName: resolvedCourse.fullname,
    source,
    expandActivities,
    items: items.length,
    sections: sections.length,
    subsections: sections.filter((s) => s.isSubsection).length,
    notedForms: notedForms.length,
    warnings: warnings.length,
  });

  return {
    course: resolvedCourse,
    source,
    courseSummaryHtml: domData.courseSummaryHtml,
    sections,
    items,
    notedForms,
    warnings,
    scannedAt: new Date().toISOString(),
  };
}

async function expandFolder(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const folderName = formatFolderSegment(mod.name, mod.orderIndex, naming);
  const root = $('.foldertree').first().length > 0 ? $('.foldertree').first() : $('#region-main');
  const found = new Map<string, ArchiveItem>();
  let fileIdx = 0;

  root.find('a[href*="/pluginfile.php/"]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    let url: URL;
    try {
      url = new URL(href, client.baseUrl);
    } catch {
      return;
    }
    if (url.origin !== client.origin) return;
    const match = url.pathname.match(FOLDER_PATTERN);
    if (!match?.[1]) return;
    const cleanUrl = `${url.origin}${url.pathname}`;
    if (found.has(cleanUrl)) return;
    fileIdx += 1;
    const rawParts = match[1].split('/').map((part) => safeDecodeSegment(part));
    const subDirs = rawParts.slice(0, -1).map((d) => sanitizeSegment(d, { fallback: 'sub' }));
    const origName = rawParts[rawParts.length - 1] ?? 'file';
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
    });
  });

  const introHtml = $('.activity-description, #intro').first().html() || '';
  if (introHtml.trim()) {
    const md = htmlToMarkdown(introHtml, client.baseUrl, mod.name);
    if (md) {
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
        relativePath: joinRelativePath([...mod.sectionPath, folderName, '_Description.md']),
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(introHtml)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        isMetaFile: true,
      });
    }
  }

  return Array.from(found.values());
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
  const feedbackRows: Array<{ label: string; value: string; rawHtml?: string }> = [];
  $('.feedbacktable tr').each((_, tr) => {
    const label = cleanLabel($(tr).find('th, td').first().text());
    const cell = $(tr).find('td').last();
    const val = cleanLabel(cell.text());
    if (!label || !val) return;
    const lower = label.toLowerCase();
    if (lower === 'grade' || lower.startsWith('grade ')) {
      grade = val;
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

  return {
    instructionsMd,
    instructionsHash,
    feedbackMd,
    feedbackHash,
    submitted,
    submissionStatus,
    grade,
    deadlines,
    attachments,
  };
}

async function expandAssignment(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const parsed = parseAssignmentHtml(text, mod.name, client.baseUrl, client.origin);
  const assignName = formatFolderSegment(mod.name, mod.orderIndex, naming);
  const results: ArchiveItem[] = [];

  const assessmentMeta = {
    submitted: parsed.submitted,
    submissionStatus: parsed.submissionStatus,
    grade: parsed.grade,
    deadlines: parsed.deadlines,
  };

  if (parsed.instructionsMd) {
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
      relativePath: joinRelativePath([...mod.sectionPath, assignName, '_Assessment Instructions.md']),
      content: parsed.instructionsMd,
      contentHash: parsed.instructionsHash,
      sizeBytes: Buffer.byteLength(parsed.instructionsMd, 'utf8'),
      isMetaFile: true,
      assessmentMeta,
    });
  }

  if (parsed.feedbackMd) {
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
      relativePath: joinRelativePath([...mod.sectionPath, assignName, '_Graded Feedback.md']),
      content: parsed.feedbackMd,
      contentHash: parsed.feedbackHash,
      sizeBytes: Buffer.byteLength(parsed.feedbackMd, 'utf8'),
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
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  const innerHtml = main.html() || '';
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
  );
  const md = htmlToMarkdown(innerHtml, client.baseUrl, mod.name);
  const hash = sha1(normalizeMoodleHtmlForHash(innerHtml));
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
      content: md,
      contentHash: hash,
      sizeBytes: Buffer.byteLength(md, 'utf8'),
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
  signal?: AbortSignal,
): Promise<ArchiveItem> {
  let targetUrl = mod.url!;
  try {
    const forceViewUrl = mod.url!.includes('?') ? `${mod.url!}&forceview=1` : `${mod.url!}?forceview=1`;
    const { text } = await client.getText(forceViewUrl, signal);
    const $ = cheerio.load(text);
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
  const linkName = formatLayeredFileName(
    {
      courseName: course.fullname,
      courseShortName: course.shortname,
      sectionTitle: mod.sectionTitle,
      subsectionTitle: mod.subsectionTitle,
      orderIndex: mod.orderIndex,
      siteTitle: mod.name,
      ext: `.${exported.ext}`,
    },
    naming,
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
  };
}

async function expandQuiz(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  if (main.find('.quizreviewsummary, .quizattemptsummary').length === 0) {
    return [];
  }

  const quizName = formatFolderSegment(mod.name, mod.orderIndex, naming);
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
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const bookName = formatFolderSegment(mod.name, mod.orderIndex, naming);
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
    const chRes = i === 0 && chapter.url === mod.url ? { text } : await client.getText(chapter.url, signal);
    const c$ = cheerio.load(chRes.text);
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
    );
    const md = htmlToMarkdown(contentHtml, client.baseUrl, chapter.title);
    const hash = sha1(normalizeMoodleHtmlForHash(contentHtml));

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
      content: md,
      contentHash: hash,
      sizeBytes: Buffer.byteLength(md, 'utf8'),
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
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const forumName = formatFolderSegment(mod.name, mod.orderIndex, naming);
  const out: ArchiveItem[] = [];

  const introHtml = $('#intro, .activity-description').first().html() || '';
  if (introHtml.trim()) {
    const md = htmlToMarkdown(introHtml, client.baseUrl, mod.name);
    if (md) {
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
        relativePath: joinRelativePath([...mod.sectionPath, forumName, '_Description.md']),
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(introHtml)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
        isMetaFile: true,
      });
    }
  }

  const discussions: Array<{ id: string; url: string; title: string }> = [];
  const seen = new Set<string>();
  $('a[href*="/mod/forum/discuss.php?d="]').each((_, el) => {
    const href = $(el).attr('href');
    const abs = href ? safeAbsoluteUrl(href, client.baseUrl) : undefined;
    if (!abs || new URL(abs).origin !== client.origin) return;
    const dId = new URL(abs).searchParams.get('d');
    if (!dId || seen.has(dId)) return;
    seen.add(dId);
    const title = cleanLabel($(el).text()) || `Discussion ${dId}`;
    discussions.push({ id: dId, url: abs, title });
  });

  // Cap per-forum fetches at 40 threads to stay polite on busy announcement/Q&A forums.
  for (let i = 0; i < Math.min(discussions.length, 40); i += 1) {
    const disc = discussions[i]!;
    try {
      const discRes = await client.getText(disc.url, signal);
      const d$ = cheerio.load(discRes.text);
      const posts: string[] = [];
      d$('article.forum-post-container, .forumpost').each((_, postEl) => {
        const post = d$(postEl);
        const subject = cleanLabel(post.find('[data-region-content="forum-post-core-subject"], .subject').first().text());
        const author = cleanLabel(post.find('a[href*="/user/view.php"], .author').first().text());
        const bodyHtml = post.find('.post-content-container, .posting, [data-region-content="forum-post-core-body"]').first().html() || '';
        const bodyMd = htmlToMarkdown(bodyHtml, client.baseUrl);
        if (!bodyMd) return;
        const header = [subject ? `## ${subject}` : '## Post', author ? `*By ${author}*` : ''].filter(Boolean).join('\n');
        posts.push(`${header}\n\n${bodyMd}`);
      });

      if (posts.length === 0) continue;
      const md = `# ${disc.title}\n\n${posts.join('\n---\n\n')}`;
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
        content: md,
        contentHash: hash,
        sizeBytes: Buffer.byteLength(md, 'utf8'),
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
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const lessonName = formatFolderSegment(mod.name, mod.orderIndex, naming);
  const visited = new Set<string>();
  const pages: string[] = [];
  let nextUrl: string | undefined = mod.url!;

  for (let step = 0; step < 25 && nextUrl; step += 1) {
    if (visited.has(nextUrl)) break;
    visited.add(nextUrl);
    const { text } = await client.getText(nextUrl, signal);
    const $ = cheerio.load(text);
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
  const fullMd = `# ${mod.name}\n\n${pages.join('\n---\n\n')}`;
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
      relativePath: joinRelativePath([...mod.sectionPath, lessonName, '_Lesson.md']),
      content: fullMd,
      contentHash: sha1(normalizeMoodleHtmlForHash(fullMd)),
      sizeBytes: Buffer.byteLength(fullMd, 'utf8'),
      isMetaFile: true,
    },
  ];
}

async function expandWorkshop(
  client: MoodleClient,
  course: CourseSummary,
  mod: DiscoveredModule,
  naming: NamingSettings,
  signal?: AbortSignal,
): Promise<ArchiveItem[]> {
  const { text } = await client.getText(mod.url!, signal);
  const $ = cheerio.load(text);
  const workshopName = formatFolderSegment(mod.name, mod.orderIndex, naming);
  const out: ArchiveItem[] = [];

  const main = $('#region-main [role="main"]').first().length > 0 ? $('#region-main [role="main"]').first() : $('#region-main');
  const mainHtml = main.html() || '';
  if (mainHtml.trim()) {
    const md = htmlToMarkdown(mainHtml, client.baseUrl, mod.name);
    if (md) {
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
        relativePath: joinRelativePath([...mod.sectionPath, workshopName, '_Workshop.md']),
        content: md,
        contentHash: sha1(normalizeMoodleHtmlForHash(mainHtml)),
        sizeBytes: Buffer.byteLength(md, 'utf8'),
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
    });
  });

  return out;
}
