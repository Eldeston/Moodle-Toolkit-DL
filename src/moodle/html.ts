import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { fixGluedAcademicPrefixes, isCodeOrDataExtension } from '../archive/naming.js';
import type { CleanupSettings } from '../core/types.js';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
});

// Strip non-content boilerplate when exporting Moodle HTML to Markdown.
turndown.remove(['script', 'style', 'noscript']);

// Convert real HTML data tables (including Word MsoTableGrid tables without <thead>/<th>) into GFM Markdown tables.
// Single-cell layout tables (e.g. Word shaded code/callout boxes) or tables containing <pre> code blocks are unwrapped cleanly.
turndown.addRule('gfmTable', {
  filter: 'table',
  replacement(_content, node) {
    const tableEl = node as unknown as { querySelectorAll?: (s: string) => ArrayLike<any> };
    if (!tableEl.querySelectorAll) return _content;
    const rawRows = Array.from(tableEl.querySelectorAll('tr'));
    const hasPreBlock = Array.from(tableEl.querySelectorAll('pre')).length > 0;
    const rawCellCounts = rawRows.map((tr) => Array.from((tr.querySelectorAll?.('th, td') ?? []) as ArrayLike<any>).length);
    const maxCols = rawCellCounts.length > 0 ? Math.max(...rawCellCounts) : 0;

    // Unwrap 1-column layout boxes (Word code boxes / callout boxes) or any table wrapping <pre> blocks.
    if (maxCols <= 1 || hasPreBlock) {
      const blocks: string[] = [];
      for (const tr of rawRows) {
        const cells = Array.from((tr.querySelectorAll?.('th, td') ?? []) as ArrayLike<any>);
        for (const cell of cells) {
          const inner = typeof cell.innerHTML === 'string' ? cell.innerHTML : String(cell.textContent ?? '');
          const md = turndown.turndown(inner).trim();
          if (md) blocks.push(md);
        }
      }
      return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}\n\n` : '';
    }

    const rows: string[][] = [];
    for (const tr of rawRows) {
      const cells = Array.from((tr.querySelectorAll?.('th, td') ?? []) as ArrayLike<any>);
      if (cells.length === 0) continue;
      const rendered = cells.map((cell) => {
        const inner = typeof cell.innerHTML === 'string' ? cell.innerHTML : String(cell.textContent ?? '');
        const md = turndown
          .turndown(inner)
          .replace(/\u00A0/g, ' ')
          .replace(/\r?\n+/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .replace(/\|/g, '\\|')
          .trim();
        return md;
      });
      if (rendered.some((c) => c.length > 0)) {
        rows.push(rendered);
      }
    }
    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    if (colCount === 0) return '';
    const padRow = (r: string[]) => {
      const out = r.slice(0, colCount);
      while (out.length < colCount) out.push('');
      return `| ${out.join(' | ')} |`;
    };
    const header = padRow(rows[0]!);
    const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
    const body = rows.slice(1).map(padRow);
    return `\n\n${[header, sep, ...body].join('\n')}\n\n`;
  },
});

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

function isCodeLikeLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/^<!DOCTYPE\b/i.test(t)) return true;
  if (/^<\/?[a-z][a-z0-9-]*(?:\s+[^>]*)?\/?>$/i.test(t)) return true;
  if (/^<[a-z][a-z0-9-]*\b[^>]*>.*<\/[a-z][a-z0-9-]*>$/i.test(t)) return true;
  if (/^<[a-z][a-z0-9-]*\b[^>]*$/.test(t) || /^[a-z-]+\s*=\s*"[^"]*"\s*\/?>$/i.test(t)) return true;
  if (/^[\[\]{}(),;]+$/.test(t)) return true;
  if (/^"[^"]+"\s*:\s*/.test(t)) return true;
  if (/^(?:const|let|var|function|async\s+function|class|import|export|return|await|if\s*\(|else\b|try\s*\{|catch\s*\(|for\s*\(|while\s*\(|switch\s*\(|app\.(?:get|post|put|delete|use|listen)\s*\(|document\.|window\.|console\.|fetch\s*\(|navigator\.|self\.)/.test(t)) {
    return true;
  }
  if (/^(?:\|\s*$|\|--\s|\|\s+\|--\s|├──|└──|│)/.test(t)) return true;
  return false;
}

function guessFenceLang(codeLines: string[]): string {
  const joined = codeLines.join('\n');
  if (/<!DOCTYPE\b|<html\b|<head\b|<body\b|<form\b|<script\b|<button\b|<div\b|<input\b|<video\b|<canvas\b/i.test(joined)) return 'html';
  if (/^\s*[\[{]/.test(joined) && /"[^"]+"\s*:/.test(joined) && !/\b(?:const|let|var|function)\b/.test(joined)) return 'json';
  if (/\b(?:const|let|var|async\s+function|function\s+\w+|app\.(?:get|post|use)|console\.log|document\.|fetch\s*\(|indexedDB\.)\b/.test(joined)) {
    return 'js';
  }
  if (/^\s*(?:npm|npx|pnpm|yarn|node|cd|mkdir|git|pip|python|curl)\s+/m.test(joined) && !/[{};]/.test(joined)) {
    return 'bash';
  }
  return '';
}

/**
 * Conservatively clean Markdown body formatting artifacts (NBSP, blank-line trailing spaces,
 * loose Turndown list markers, Word-pasted fake bullets & double-spaced unfenced code blocks,
 * escaped numbered dots inside bold/headings) while preserving existing fenced code blocks,
 * inline code spans, and intentional 2-space hard line breaks.
 */
export function cleanMarkdownBodyText(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const normalized: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let consecutiveBlanks = 0;

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      normalized.push(rawLine);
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
      normalized.push(rawLine);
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

    // Convert Word-pasted fake bullets ("·         Item" or "•     Item") into standard Markdown "- Item".
    line = line.replace(/^(\s*)[·•▪◦]\s{2,}(?=\S)/, '$1- ');
    // Collapse Turndown's loose "-   Item" bullet spacing -> "- Item" and "1.     Item" -> "1. Item".
    line = line.replace(/^(\s*[-*+]) {2,}/, '$1 ');
    line = line.replace(/^(\s*\d+\.) {2,}/, '$1 ');

    // Strip accidental 4+ leading spaces on standalone non-code prose (e.g. lecturer manually aligning
    // text with spaces in Moodle's editor), which CommonMark/Obsidian otherwise turns into code blocks.
    if (
      /^ {4,}\S/.test(line) &&
      !/^\s*(?:[-*+]|\d+\.|>)\s/.test(line) &&
      !isCodeLikeLine(line) &&
      !(normalized.length > 0 && /^\s*(?:[-*+]|\d+\.)\s+/.test(normalized[normalized.length - 1]!))
    ) {
      line = line.trimStart();
    }

    if (/^[ \t]*$/.test(line)) {
      consecutiveBlanks += 1;
      if (consecutiveBlanks <= 1) normalized.push('');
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
    normalized.push(line);
  }

  // Second pass (outside fenced code blocks):
  //  1. Self-heal bare ``` fences that mistakenly wrap a pure GFM Markdown table.
  //  2. Tighten blank lines between consecutive simple list items ("- " or "1. ").
  //  3. Detect & fence Word-pasted double-spaced unfenced code blocks (3+ code-like lines).
  const out: string[] = [];
  fenceChar = null;
  fenceLen = 0;
  let i = 0;
  while (i < normalized.length) {
    const line = normalized[i]!;
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      out.push(line);
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      i += 1;
      continue;
    }
    if (fenceMatch?.[1]) {
      // If this is a bare ``` fence containing strictly a GFM Markdown table, unwrap it.
      if (/^ {0,3}`{3,}\s*$/.test(line)) {
        let closeIdx = -1;
        for (let k = i + 1; k < normalized.length; k += 1) {
          if (/^ {0,3}`{3,}\s*$/.test(normalized[k]!)) {
            closeIdx = k;
            break;
          }
        }
        if (closeIdx !== -1) {
          const inner = normalized.slice(i + 1, closeIdx).filter((ln) => ln.trim().length > 0);
          if (
            inner.length >= 2 &&
            /^\|.+\|\s*$/.test(inner[0]!) &&
            /^\|\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)*\s*\|?\s*$/.test(inner[1]!) &&
            inner.every((ln) => /^\|.+\|\s*$/.test(ln))
          ) {
            out.push(...normalized.slice(i + 1, closeIdx));
            i = closeIdx + 1;
            continue;
          }
        }
      }
      fenceChar = fenceMatch[1][0] as '`' | '~';
      fenceLen = fenceMatch[1].length;
      out.push(line);
      i += 1;
      continue;
    }

    // Tighten blank line separating two consecutive list items.
    if (
      line === '' &&
      out.length > 0 &&
      i + 1 < normalized.length &&
      /^\s*(?:[-*+]|\d+\.)\s+/.test(out[out.length - 1]!) &&
      /^\s*(?:[-*+]|\d+\.)\s+/.test(normalized[i + 1]!)
    ) {
      i += 1;
      continue;
    }

    // Detect a run of >= 3 code-like lines (possibly separated by single blank lines from Word <p> pasting).
    if (isCodeLikeLine(line)) {
      const blockLines: string[] = [];
      let j = i;
      let codeCount = 0;
      while (j < normalized.length) {
        const cur = normalized[j]!;
        if (cur === '') {
          if (j + 1 < normalized.length && isCodeLikeLine(normalized[j + 1]!)) {
            j += 1;
            continue;
          }
          break;
        }
        if (/^ {0,3}(?:`{3,}|~{3,})/.test(cur)) break;
        if (isCodeLikeLine(cur) || (/^ {2,}\S/.test(cur) && codeCount > 0)) {
          blockLines.push(cur);
          if (isCodeLikeLine(cur)) codeCount += 1;
          j += 1;
          continue;
        }
        break;
      }
      if (codeCount >= 3) {
        const lang = guessFenceLang(blockLines);
        out.push(`\`\`\`${lang}`);
        out.push(...blockLines);
        out.push('```');
        i = j;
        continue;
      }
    }

    out.push(line);
    i += 1;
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

  // Unwrap bold/italic tags nested inside <code> so Turndown doesn't emit `**filename**`.
  $('code strong, code b, code em, code i').each((_, el) => {
    $(el).replaceWith($(el).contents());
  });

  // Normalize excessive blank lines inside existing <pre><code> blocks.
  $('pre code').each((_, el) => {
    const raw = $(el).text().replace(/\r\n/g, '\n').replace(/\u00A0/g, ' ');
    const cleaned = raw.replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
    $(el).text(cleaned);
  });

  // Merge consecutive Word/Moodle code-block or monospace-styled <p> paragraphs
  // (e.g. <p class="CodeBlock"> or Consolas/Courier New) into a real <pre><code> block
  // so pasted code isn't double-spaced or split mid-block.
  const MONO_FONT_RE = /font-family\s*:[^;]*(?:consolas|courier|monaco|menlo|monospace)/i;
  const CODE_CLASS_RE = /\b(?:code|codeblock|msocode|code-line|sourcecode)\b/i;
  const isCodeClassPara = (el: any): boolean => {
    if (!el || el.type !== 'tag' || (el.name !== 'p' && el.name !== 'div')) return false;
    const node = $(el);
    if (node.find('p, div, table, ul, ol, h1, h2, h3, h4, img').length > 0) return false;
    return CODE_CLASS_RE.test(node.attr('class') ?? '');
  };
  const isMonoPara = (el: any): boolean => {
    if (!el || el.type !== 'tag' || (el.name !== 'p' && el.name !== 'div')) return false;
    const node = $(el);
    if (node.find('p, div, table, ul, ol, h1, h2, h3, h4, img').length > 0) return false;
    if (CODE_CLASS_RE.test(node.attr('class') ?? '')) return true;
    const ownStyle = node.attr('style') ?? '';
    if (MONO_FONT_RE.test(ownStyle)) return true;
    const children = node.children();
    if (children.length > 0 && children.toArray().every((c) => MONO_FONT_RE.test($(c).attr('style') ?? '') || c.name === 'code')) {
      return true;
    }
    return false;
  };
  $('p, div').each((_, el) => {
    if (!isMonoPara(el) || !el.parent) return;
    const explicitClass = isCodeClassPara(el);
    const group: any[] = [el];
    let cur = el.next;
    while (cur) {
      if (cur.type === 'text' && !$(cur).text().trim()) {
        cur = cur.next;
        continue;
      }
      if (isMonoPara(cur)) {
        group.push(cur);
        cur = cur.next;
        continue;
      }
      break;
    }
    if (group.length >= 2 || explicitClass) {
      const rawLines: string[] = [];
      for (const n of group) {
        // Preserve explicit <br> line breaks inside <p class="Code"> / <p class="CodeBlock"> before calling .text().
        $(n).find('br').replaceWith('\n');
        const text = $(n).text().replace(/\r\n/g, '\n').replace(/\u00A0/g, ' ');
        for (const sub of text.split('\n')) {
          rawLines.push(sub.replace(/[ \t]+$/g, ''));
        }
      }
      // Collapse runs of multiple blank lines inside Word CodeBlock paragraphs and trim leading/trailing blanks.
      const collapsed: string[] = [];
      let blankRun = 0;
      for (const ln of rawLines) {
        if (!ln.trim()) {
          blankRun += 1;
          if (collapsed.length > 0 && blankRun <= 1) collapsed.push('');
        } else {
          blankRun = 0;
          collapsed.push(ln);
        }
      }
      while (collapsed.length > 0 && !collapsed[collapsed.length - 1]!.trim()) collapsed.pop();
      if (collapsed.length === 0) {
        for (const n of group) $(n).remove();
        return;
      }
      const lang = guessFenceLang(collapsed);
      const classAttr = lang ? ` class="language-${lang}"` : '';
      $(group[0]).replaceWith(`<pre><code${classAttr}>${escapeHtml(collapsed.join('\n'))}</code></pre>`);
      for (const extra of group.slice(1)) $(extra).remove();
    }
  });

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
