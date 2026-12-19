import fs from 'node:fs/promises';

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number; // epoch seconds
  secure: boolean;
  includeSubdomains: boolean;
}

/**
 * Lightweight in-memory cookie jar compatible with Netscape Cookies.txt imports
 * and fetch Set-Cookie response headers.
 */
export class CookieJar {
  private cookies: StoredCookie[] = [];

  set(cookie: StoredCookie): void {
    const domain = cookie.domain.toLowerCase().replace(/^\./, '');
    const normalized: StoredCookie = { ...cookie, domain };
    this.cookies = this.cookies.filter(
      (c) => !(c.name === normalized.name && c.domain === normalized.domain && c.path === normalized.path),
    );
    if (normalized.expires !== undefined && normalized.expires > 0 && normalized.expires * 1000 < Date.now()) {
      return;
    }
    this.cookies.push(normalized);
  }

  /**
   * Parse a single Set-Cookie header relative to the request URL.
   */
  ingestSetCookie(headerValue: string, requestUrl: string): void {
    const url = new URL(requestUrl);
    const parts = headerValue.split(';').map((p) => p.trim());
    const nameValue = parts.shift();
    if (!nameValue) return;
    const eqIdx = nameValue.indexOf('=');
    if (eqIdx <= 0) return;

    const name = nameValue.slice(0, eqIdx).trim();
    const value = nameValue.slice(eqIdx + 1).trim();
    let domain = url.hostname.toLowerCase();
    let includeSubdomains = false;
    let cookiePath = defaultCookiePath(url.pathname);
    let secure = false;
    let expires: number | undefined;

    for (const attr of parts) {
      const [rawKey, ...rest] = attr.split('=');
      const key = (rawKey ?? '').trim().toLowerCase();
      const val = rest.join('=').trim();
      if (key === 'domain' && val) {
        domain = val.toLowerCase().replace(/^\./, '');
        includeSubdomains = true;
      } else if (key === 'path' && val.startsWith('/')) {
        cookiePath = val;
      } else if (key === 'secure') {
        secure = true;
      } else if (key === 'max-age' && val) {
        const seconds = Number(val);
        if (Number.isFinite(seconds)) {
          expires = Math.floor(Date.now() / 1000) + seconds;
        }
      } else if (key === 'expires' && val && expires === undefined) {
        const parsed = Date.parse(val);
        if (Number.isFinite(parsed)) {
          expires = Math.floor(parsed / 1000);
        }
      }
    }

    this.set({ name, value, domain, path: cookiePath, secure, includeSubdomains, expires });
  }

  /**
   * Ingest all Set-Cookie headers from a fetch Response.
   */
  ingestResponse(response: Response, requestUrl: string): void {
    const anyHeaders = response.headers as Headers & { getSetCookie?: () => string[] };
    const values = typeof anyHeaders.getSetCookie === 'function' ? anyHeaders.getSetCookie() : [];
    for (const header of values) {
      this.ingestSetCookie(header, requestUrl);
    }
  }

  /**
   * Load cookies from a Netscape/Mozilla Cookies.txt file.
   */
  static async fromNetscapeFile(filePath: string): Promise<CookieJar> {
    const raw = await fs.readFile(filePath, 'utf8');
    return CookieJar.fromNetscapeText(raw);
  }

  /**
   * Parse Netscape/Mozilla Cookies.txt content into a CookieJar.
   */
  static fromNetscapeText(content: string): CookieJar {
    const jar = new CookieJar();
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
      const cleanLine = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
      const cols = cleanLine.split('\t');
      if (cols.length < 7) continue;
      const [domainRaw, includeSubRaw, cookiePath, secureRaw, expiresRaw, name, value] = cols;
      if (!domainRaw || !name) continue;
      const expiresNum = Number(expiresRaw);
      jar.set({
        domain: domainRaw.replace(/^\./, '').toLowerCase(),
        includeSubdomains: includeSubRaw?.toUpperCase() === 'TRUE' || domainRaw.startsWith('.'),
        path: cookiePath || '/',
        secure: secureRaw?.toUpperCase() === 'TRUE',
        expires: Number.isFinite(expiresNum) && expiresNum > 0 ? expiresNum : undefined,
        name,
        value: value ?? '',
      });
    }
    return jar;
  }

  /**
   * Load a raw browser Cookie header string (e.g. "MoodleSession=abc123") for a specific origin.
   */
  static fromHeaderString(cookieHeader: string, baseUrl: string): CookieJar {
    const url = new URL(baseUrl);
    const jar = new CookieJar();
    for (const pair of cookieHeader.split(';')) {
      const trimmed = pair.trim();
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      jar.set({
        name: trimmed.slice(0, eqIdx).trim(),
        value: trimmed.slice(eqIdx + 1).trim(),
        domain: url.hostname.toLowerCase(),
        path: '/',
        secure: url.protocol === 'https:',
        includeSubdomains: false,
      });
    }
    return jar;
  }

  getCookieHeader(targetUrl: string): string {
    const url = new URL(targetUrl);
    const host = url.hostname.toLowerCase();
    const isHttps = url.protocol === 'https:';
    const nowSec = Math.floor(Date.now() / 1000);

    const matching = this.cookies.filter((c) => {
      if (c.expires !== undefined && c.expires > 0 && c.expires <= nowSec) return false;
      if (c.secure && !isHttps) return false;
      if (host !== c.domain && !(c.includeSubdomains && host.endsWith(`.${c.domain}`))) return false;
      return url.pathname.startsWith(c.path);
    });

    return matching.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /**
   * Return safe cookie names (without values) for status/diagnostic messages.
   */
  getCookieNames(): string[] {
    return Array.from(new Set(this.cookies.map((c) => c.name)));
  }

  get size(): number {
    return this.cookies.length;
  }
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith('/')) return '/';
  const lastSlash = pathname.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return pathname.slice(0, lastSlash);
}
