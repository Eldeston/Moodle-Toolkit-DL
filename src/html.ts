import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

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
 * Convert Moodle HTML fragments (summaries, labels, descriptions, pages) into clean Markdown.
 */
export function htmlToMarkdown(rawHtml: string, baseUrl?: string, heading?: string): string {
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
  if (heading && heading.trim()) {
    return `# ${heading.trim()}\n\n${body}\n`;
  }
  return `${body}\n`;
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
