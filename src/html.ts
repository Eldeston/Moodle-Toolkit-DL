import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { fixGluedAcademicPrefixes, isCodeOrDataExtension } from './naming.js';
import type { CleanupSettings } from './types.js';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
});

// Strip non-content boilerplate when exporting Moodle HTML to Markdown.
turndown.remove(['script', 'style', 'noscript']);

export function sha1(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Normalize dynamic Moodle attributes (like sesskey or theme timestamps) before hashing,
 * so re-scans do not falsely flag unchanged descriptions as modified.
 */
export function normalizeMoodleHtmlForHash(html: string): string {
  return html
    .replace(/sesskey=[A-Za-z0-9]+/gi, 'sesskey=_')
    .replace(/(name=["']sesskey["']\s+value=["'])[A-Za-z0-9]+(["'])/gi, '$1_$2')
    .replace(/(\/theme\/image\.php\/[^/]+\/[^/]+\/)\d+(\/)/gi, '$1-1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Transform only non-code segments of a single Markdown line, leaving inline code spans
 * (both single-backtick `code` and multi-backtick ``code``) completely untouched.
 */
function mapOutsideInlineCode(line: string, fn: (segment: string) => string): string {
  if (!line.includes('`')) return fn(line);
  let out = '';
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const closeIdx = line.indexOf(delim, i + ticks);
      if (closeIdx !== -1) {
        if (i > plainStart) out += fn(line.slice(plainStart, i));
        out += line.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    i += 1;
  }
  if (plainStart < line.length) out += fn(line.slice(plainStart));
  return out;
}

/**
 * Conservatively clean Markdown body formatting artifacts (NBSP, blank-line trailing spaces,
 * loose Turndown list markers, escaped numbered dots inside bold/headings) while preserving
 * fenced code blocks, inline code spans, and intentional 2-space hard line breaks.
 */
export function cleanMarkdownBodyText(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let consecutiveBlanks = 0;

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      out.push(rawLine);
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(rawLine)) {
        fenceChar = null;
        fenceLen = 0;
      }
      consecutiveBlanks = 0;
      continue;
    }
    if (fenceMatch?.[1]) {
      fenceChar = fenceMatch[1][0] as '`' | '~';
      fenceLen = fenceMatch[1].length;
      out.push(rawLine);
      consecutiveBlanks = 0;
      continue;
    }

    const isHeading = /^#{1,6}\s+/.test(rawLine);
    let line = mapOutsideInlineCode(rawLine, (seg) => {
      let s = seg
        .replace(/\u00A0/g, ' ')
        .replace(/\u200B/g, '')
        .replace(/(\*{1,2}|_{1,2})(\d+)\\\.(\s)/g, '$1$2.$3')
        .replace(/(\(\s*)(\d+)\\\.(\s)/g, '$1$2.$3');
      if (isHeading) {
        s = s.replace(/(\d+)\\\.(?=\s|$)/g, '$1.');
      }
      return s;
    });

    // Collapse Turndown's loose "-   Item" bullet spacing -> "- Item".
    line = line.replace(/^(\s*[-*+]) {2,}/, '$1 ');

    if (/^[ \t]*$/.test(line)) {
      consecutiveBlanks += 1;
      if (consecutiveBlanks <= 1) out.push('');
      continue;
    }

    consecutiveBlanks = 0;
    // Strip trailing tabs; preserve intentional 2-space hard line break, drop stray single space.
    line = line.replace(/\t+$/, '');
    if (/ {2,}$/.test(line)) {
      line = line.replace(/ {2,}$/, '  ');
    } else if (/ $/.test(line)) {
      line = line.slice(0, -1);
    }
    out.push(line);
  }

  return `${out.join('\n').trim()}\n`;
}

/**
 * Clean underscores in a heading title (e.g. "Week 02_Python_for_Creatives" -> "Week 02 Python for Creatives"),
 * while preserving inline code spans, URLs, paths, and code/data filenames (e.g. "Uber_Data.csv").
 */
export function cleanHeadingTitle(rawTitle: string): string {
  if (!rawTitle || !rawTitle.includes('_')) return rawTitle;
  return mapOutsideInlineCode(rawTitle, (seg) =>
    seg
      .split(/(\s+)/)
      .map((tok) => {
        if (!tok.includes('_')) return tok;
        if (/^https?:\/\//i.test(tok) || tok.includes('/') || tok.includes('\\')) return tok;
        const extMatch = tok.match(/(\.[A-Za-z0-9]{1,10})[),.:;!?]*$/);
        if (extMatch?.[1] && isCodeOrDataExtension(extMatch[1])) return tok;
        return tok.replace(/_+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      })
      .join('')
      .replace(/\s{2,}/g, ' '),
  ).trim();
}

/**
 * Apply heading cleanup (underscores and/or glued academic prefixes) to ATX headings in Markdown
 * outside fenced code blocks.
 */
export function cleanMarkdownHeadings(
  markdown: string,
  options: { cleanUnderscores?: boolean; cleanGluedPrefixes?: boolean } = { cleanUnderscores: true },
): string {
  if (!markdown || (!options.cleanUnderscores && !options.cleanGluedPrefixes)) return markdown;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const out = lines.map((line) => {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      return line;
    }
    if (fenceMatch?.[1]) {
      fenceChar = fenceMatch[1][0] as '`' | '~';
      fenceLen = fenceMatch[1].length;
      return line;
    }

    const headingMatch = line.match(/^(#{1,6}\s+)(.+)$/);
    if (!headingMatch) return line;
    let title = headingMatch[2]!;
    if (options.cleanGluedPrefixes) title = mapOutsideInlineCode(title, fixGluedAcademicPrefixes);
    if (options.cleanUnderscores) title = cleanHeadingTitle(title);
    return `${headingMatch[1]}${title}`;
  });

  return out.join('\n');
}

/**
 * Apply opted-in Markdown cleanup settings to a rendered Markdown document.
 */
export function applyMarkdownCleanup(markdown: string, cleanup?: Partial<CleanupSettings>): string {
  if (!markdown || !cleanup) return markdown;
  let result = markdown;
  if (cleanup.cleanMarkdownBody) {
    result = cleanMarkdownBodyText(result);
  }
  if (cleanup.cleanHeadingUnderscores || cleanup.cleanGluedPrefixes) {
    result = cleanMarkdownHeadings(result, {
      cleanUnderscores: Boolean(cleanup.cleanHeadingUnderscores),
      cleanGluedPrefixes: Boolean(cleanup.cleanGluedPrefixes),
    });
  }
  return result;
}

/**
 * Convert Moodle HTML fragments (summaries, labels, descriptions, pages) into clean Markdown.
 */
export function htmlToMarkdown(
  rawHtml: string,
  baseUrl?: string,
  heading?: string,
  cleanup?: Partial<CleanupSettings>,
): string {
  if (!rawHtml || !rawHtml.trim()) return '';

  const $ = cheerio.load(rawHtml, null, false);
  $('script, style, noscript, .accesshide, input[type="hidden"]').remove();

  if (baseUrl) {
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:')) return;
      try {
        $(el).attr('href', new URL(href, baseUrl).href);
      } catch {
        // leave malformed links as-is
      }
    });
    $('img[src]').each((_, el) => {
      const src = $(el).attr('src');
      if (!src || src.startsWith('data:')) return;
      try {
        $(el).attr('src', new URL(src, baseUrl).href);
      } catch {
        // leave malformed image URLs as-is
      }
    });
  }

  const body = turndown.turndown($.html()).replace(/\n{3,}/g, '\n\n').trim();
  if (!body) return '';
  let rendered = heading && heading.trim() ? `# ${heading.trim()}\n\n${body}\n` : `${body}\n`;
  if (cleanup) {
    rendered = applyMarkdownCleanup(rendered, cleanup);
  }
  return rendered;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const MONTH_NAME_TO_INDEX: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function parse12Or24Hour(hourStr?: string, minStr?: string, ampm?: string): { hour: number; min: number } {
  let hour = hourStr ? Number(hourStr) : 0;
  const min = minStr ? Number(minStr) : 0;
  if (ampm) {
    const upper = ampm.toUpperCase();
    if (upper === 'PM' && hour < 12) hour += 12;
    else if (upper === 'AM' && hour === 12) hour = 0;
  }
  return {
    hour: Number.isFinite(hour) && hour >= 0 && hour <= 23 ? hour : 0,
    min: Number.isFinite(min) && min >= 0 && min <= 59 ? min : 0,
  };
}

/**
 * Normalize a Moodle or HTTP date string (ISO 8601, RFC 7231 Last-Modified, Moodle long dates
 * like "Tuesday, 14 September 2026, 10:30 AM", or Moodle short numeric dates like
 * "Uploaded 14/09/26, 10:30") into a stable ISO 8601 UTC string when parseable.
 */
export function normalizeMoodleDate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  let s = raw
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return undefined;

  // Strip common Moodle date prefixes.
  s = s
    .replace(/^(?:last\s+modified|modified|uploaded|updated|created|opened|graded\s+on|completed\s+on|started\s+on|posted)\s*:?\s*/i, '')
    .trim();
  if (!s || /^(?:-|—|none|never|n\/a|unknown)$/i.test(s)) return undefined;

  // 1. Date-only ISO "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00.000Z`);
    return Number.isFinite(ms) ? s : undefined;
  }

  // 2. Full ISO 8601 with time/timezone (e.g. "2026-09-14T10:30:00+04:00")
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  // 3. RFC 7231 / HTTP Last-Modified (e.g. "Mon, 14 Sep 2026 10:30:00 GMT")
  if (/^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/i.test(s)) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  // 4. Moodle short numeric date: "14/09/26, 10:30" or "14/09/2026 10:30 AM" (Moodle %d/%m/%y)
  const shortNumMatch = s.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[,\s]+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i,
  );
  if (shortNumMatch) {
    const d = Number(shortNumMatch[1]);
    const m = Number(shortNumMatch[2]);
    let y = Number(shortNumMatch[3]);
    if (y < 100) y += y > 70 ? 1900 : 2000;
    if (d >= 1 && d <= 31 && m >= 1 && m <= 12 && y >= 1970 && y <= 2100) {
      if (shortNumMatch[4]) {
        const { hour, min } = parse12Or24Hour(shortNumMatch[4], shortNumMatch[5], shortNumMatch[6]);
        return new Date(Date.UTC(y, m - 1, d, hour, min, 0)).toISOString();
      }
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 5. Moodle human long/medium date: "[Weekday,] 14 September 2026[, 10:30 AM]" or "September 14, 2026"
  const noWeekday = s.replace(/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+/i, '');
  const dmyMatch = noWeekday.match(
    /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i,
  );
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const mIdx = MONTH_NAME_TO_INDEX[dmyMatch[2]!.toLowerCase()];
    const y = Number(dmyMatch[3]);
    if (mIdx !== undefined && d >= 1 && d <= 31 && y >= 1970 && y <= 2100) {
      if (dmyMatch[4]) {
        const { hour, min } = parse12Or24Hour(dmyMatch[4], dmyMatch[5], dmyMatch[6]);
        return new Date(Date.UTC(y, mIdx, d, hour, min, 0)).toISOString();
      }
      return `${y}-${String(mIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  const mdyMatch = noWeekday.match(
    /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i,
  );
  if (mdyMatch) {
    const mIdx = MONTH_NAME_TO_INDEX[mdyMatch[1]!.toLowerCase()];
    const d = Number(mdyMatch[2]);
    const y = Number(mdyMatch[3]);
    if (mIdx !== undefined && d >= 1 && d <= 31 && y >= 1970 && y <= 2100) {
      if (mdyMatch[4]) {
        const { hour, min } = parse12Or24Hour(mdyMatch[4], mdyMatch[5], mdyMatch[6]);
        return new Date(Date.UTC(y, mIdx, d, hour, min, 0)).toISOString();
      }
      return `${y}-${String(mIdx + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 6. Generic fallback via Date.parse if it contains a 4-digit year.
  if (/\b(?:19|20)\d{2}\b/.test(noWeekday)) {
    const ms = Date.parse(noWeekday);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
    return noWeekday;
  }

  return undefined;
}

/**
 * Format a normalized or raw Moodle date into a short, unambiguous display label (e.g. "14 Sep 2026").
 */
export function formatMoodleDateShort(raw?: string | null): string | undefined {
  const normalized = normalizeMoodleDate(raw);
  if (!normalized) return undefined;
  const isoDay = normalized.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoDay) {
    const year = Number(isoDay[1]);
    const month = Number(isoDay[2]) - 1;
    const day = Number(isoDay[3]);
    const monthLabel = SHORT_MONTHS[month];
    if (monthLabel && day >= 1 && day <= 31) {
      return `${day} ${monthLabel} ${year}`;
    }
  }
  return normalized;
}

/**
 * Insert a direct Moodle source reference link (and optional Moodle creation/upload/modified date)
 * cleanly beneath the top heading (or at the very top if there is no `# Heading`) so every exported
 * Markdown file links back to Moodle.
 */
export function withMoodleSourceLink(
  markdown: string,
  moodleUrl?: string,
  label = 'Open on Moodle',
  moodleDate?: string,
): string {
  const trimmed = markdown.trim();
  if (!trimmed || !moodleUrl) return markdown;
  const shortDate = formatMoodleDateShort(moodleDate);
  const linkLine = shortDate ? `[${label}](${moodleUrl}) · *Updated ${shortDate}*` : `[${label}](${moodleUrl})`;
  if (trimmed.slice(0, 400).includes(moodleUrl)) return `${trimmed}\n`;
  const lines = trimmed.split('\n');
  if (lines[0]?.startsWith('# ')) {
    const rest = lines.slice(1).join('\n').replace(/^\n+/, '');
    return `${lines[0]}\n\n${linkLine}\n\n---\n\n${rest}\n`;
  }
  return `${linkLine}\n\n---\n\n${trimmed}\n`;
}

/**
 * Render a clean standalone HTML snapshot for Moodle pages or quiz reviews.
 */
export function buildStandaloneHtml(title: string, innerHtml: string, baseUrl?: string, stylesheetHrefs: string[] = []): string {
  const $ = cheerio.load(innerHtml, null, false);
  $(
    'script, noscript, form input[type="hidden"], .questionflag, .singlebutton, .continuebutton, .submitbtns, #mod_quiz_navblock',
  ).remove();

  if (baseUrl) {
    $('[href], [src]').each((_, el) => {
      const node = $(el);
      if (node.attr('data-local') !== undefined) {
        node.removeAttr('data-local');
        return;
      }
      for (const attr of ['href', 'src'] as const) {
        const value = node.attr(attr);
        if (!value || value.startsWith('#') || value.startsWith('data:')) continue;
        try {
          node.attr(attr, new URL(value, baseUrl).href);
        } catch {
          // keep original attribute
        }
      }
    });
  }

  const styles = stylesheetHrefs
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  ${styles}
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.55; }
    img { max-width: 100%; height: auto; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${$.html()}
</body>
</html>
`;
}

/**
 * Validate external link targets so .url / redirect exports only point to http(s) addresses.
 */
export function safeHttpUrl(candidate: string | undefined, baseUrl: string): string | null {
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, baseUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildLinkExport(title: string, targetUrl: string, format: 'url' | 'html'): { content: string; ext: 'url' | 'html' } {
  if (format === 'url') {
    const safeLine = targetUrl.replace(/[\r\n]/g, '');
    return { content: `[InternetShortcut]\r\nURL=${safeLine}\r\n`, ext: 'url' };
  }
  const escapedUrl = escapeHtml(targetUrl);
  const content = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <meta http-equiv="refresh" content="0; url=${escapedUrl}">
</head>
<body>
  <p>Redirecting to <a href="${escapedUrl}">${escapedUrl}</a></p>
</body>
</html>
`;
  return { content, ext: 'html' };
}
