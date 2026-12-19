import * as cheerio from 'cheerio';
import { CookieJar } from './cookies.js';
import { cleanLabel } from './paths.js';
import type { CourseSummary, SiteProbe } from './types.js';

export interface RequestStats {
  get: number;
  post: number;
  total: number;
}

export interface MoodleClientOptions {
  baseUrl: string;
  cookieJar?: CookieJar;
  userAgent?: string;
  timeoutMs?: number;
  onRequest?: (info: { method: string; url: string; status: number; stats: RequestStats }) => void;
}

const DEFAULT_USER_AGENT = 'MoodleArchiver/0.1 (+Node.js; personal course backup)';

export function normalizeBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported Moodle URL protocol: ${parsed.protocol}`);
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.href.replace(/\/+$/, '');
}

/**
 * Extract Moodle's sesskey from inline M.cfg JSON or logout links.
 */
export function extractSesskey(html: string): string | null {
  const cfgMatch = html.match(/"sesskey"\s*:\s*"([A-Za-z0-9]+)"/);
  if (cfgMatch?.[1]) return cfgMatch[1];
  const linkMatch = html.match(/logout\.php\?[^"'<>]*\bsesskey=([A-Za-z0-9]+)/i);
  if (linkMatch?.[1]) return linkMatch[1];
  return null;
}

/**
 * Detect whether an HTML response looks like Moodle's unauthenticated login page.
 */
export function isLoginPageHtml(html: string, finalUrl?: string): boolean {
  if (finalUrl && /\/login\/index\.php/i.test(finalUrl)) return true;
  return /id=["']login["']|name=["']logintoken["']/i.test(html);
}

export interface AccessWarning {
  kind: 'rate-limit' | 'blocked' | 'auth' | 'maintenance';
  message: string;
  retryAfterMs?: number;
}

/**
 * Inspect HTTP status/headers/body hints for rate-limiting, WAF/CAPTCHA blocks,
 * expired auth, or maintenance mode so the user gets a clear warning instead of silent failures.
 */
export function detectAccessWarning(
  status: number,
  headers: Headers,
  bodyHint = '',
  url = '',
): AccessWarning | null {
  if (status === 429) {
    const retryRaw = headers.get('retry-after');
    let retryAfterMs: number | undefined;
    if (retryRaw) {
      const secs = Number(retryRaw);
      if (Number.isFinite(secs) && secs > 0) retryAfterMs = Math.min(10_000, secs * 1000);
    }
    return {
      kind: 'rate-limit',
      message: `Rate-limited by Moodle (HTTP 429${url ? ` on ${url}` : ''}). Lower concurrency or wait before retrying.`,
      retryAfterMs,
    };
  }
  if (status === 401) {
    return {
      kind: 'auth',
      message: `Unauthorized (HTTP 401${url ? ` on ${url}` : ''}). Session may have expired — sign in again.`,
    };
  }
  if (status === 503 || /maintenance mode|site is currently undergoing maintenance/i.test(bodyHint)) {
    return {
      kind: 'maintenance',
      message: `Site unavailable or in maintenance (HTTP ${status}${url ? ` on ${url}` : ''}).`,
    };
  }
  if (
    status === 403 ||
    /cf-mitigated|captcha|turnstile|just a moment\.\.\.|verify you are human|access denied/i.test(bodyHint) ||
    headers.get('cf-mitigated') === 'challenge'
  ) {
    return {
      kind: 'blocked',
      message: `Access blocked or challenged (HTTP ${status}${url ? ` on ${url}` : ''}). Stop retrying to avoid a temporary ban.`,
    };
  }
  return null;
}

/**
 * Authenticated HTTP client for Moodle web pages & internal AJAX endpoints
 * (works even when enablewebservices / enablemobilewebservice are disabled).
 */
export class MoodleClient {
  public readonly baseUrl: string;
  public readonly origin: string;
  public readonly cookieJar: CookieJar;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly onRequest?: MoodleClientOptions['onRequest'];
  private cachedSesskey: string | null = null;
  private cachedProbe: SiteProbe | null = null;
  private requestStats: RequestStats = { get: 0, post: 0, total: 0 };

  constructor(options: MoodleClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.origin = new URL(this.baseUrl).origin;
    this.cookieJar = options.cookieJar ?? new CookieJar();
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.onRequest = options.onRequest;
  }

  get sesskey(): string | null {
    return this.cachedSesskey;
  }

  get stats(): RequestStats {
    return { ...this.requestStats };
  }

  get lastProbe(): SiteProbe | null {
    return this.cachedProbe;
  }

  setCachedProbe(probe: SiteProbe | null): void {
    this.cachedProbe = probe;
  }

  setSesskey(sesskey: string | null): void {
    this.cachedSesskey = sesskey;
  }

  /**
   * Perform a fetch with cookie persistence and manual redirect tracking
   * (so Set-Cookie headers on 302 login hops are never lost).
   */
  async request(
    inputUrl: string,
    init: RequestInit = {},
    options: { maxRedirects?: number; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ response: Response; finalUrl: string }> {
    const maxRedirects = options.maxRedirects ?? 8;
    const reqTimeoutMs = options.timeoutMs ?? this.timeoutMs;
    let currentUrl = new URL(inputUrl, `${this.baseUrl}/`).href;
    let currentMethod = (init.method ?? 'GET').toUpperCase();
    let currentBody = init.body;
    let dropBodyHeaders = false;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const headers = new Headers(init.headers);
      if (dropBodyHeaders) {
        headers.delete('Content-Type');
        headers.delete('Content-Length');
      }
      if (!headers.has('User-Agent')) headers.set('User-Agent', this.userAgent);
      const cookieHeader = this.cookieJar.getCookieHeader(currentUrl);
      if (cookieHeader) headers.set('Cookie', cookieHeader);

      const timeoutSignal = AbortSignal.timeout(reqTimeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

      const response = await fetch(currentUrl, {
        ...init,
        method: currentMethod,
        body: currentBody,
        headers,
        redirect: 'manual',
        signal,
      });

      this.requestStats.total += 1;
      if (currentMethod === 'GET') this.requestStats.get += 1;
      else if (currentMethod === 'POST') this.requestStats.post += 1;
      this.onRequest?.({
        method: currentMethod,
        url: currentUrl,
        status: response.status,
        stats: { ...this.requestStats },
      });

      this.cookieJar.ingestResponse(response, currentUrl);

      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        currentUrl = new URL(location, currentUrl).href;
        if (response.status === 301 || response.status === 302 || response.status === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
          dropBodyHeaders = true;
        }
        continue;
      }

      return { response, finalUrl: currentUrl };
    }

    throw new Error(`Too many redirects while requesting ${inputUrl}`);
  }

  async getText(url: string, signal?: AbortSignal): Promise<{ text: string; finalUrl: string; status: number }> {
    const { response, finalUrl } = await this.request(url, { method: 'GET' }, { signal });
    const text = await response.text();
    const detectedSesskey = extractSesskey(text);
    if (detectedSesskey && new URL(finalUrl).origin === this.origin) {
      this.cachedSesskey = detectedSesskey;
    }
    return { text, finalUrl, status: response.status };
  }

  /**
   * Probe a Moodle site without credentials to check reachability, version, and API availability.
   * Cached per client instance so it runs only once unless force=true.
   */
  async probe(force = false): Promise<SiteProbe> {
    if (!force && this.cachedProbe) {
      return this.cachedProbe;
    }
    const notes: string[] = [];
    let siteName = 'Unknown Moodle';
    let loginType: number | null = null;
    let enableWebServices = false;
    let enableMobileWebService = false;
    let reachable = false;
    let moodleVersion: string | null = null;

    try {
      const { response } = await this.request(`${this.baseUrl}/lib/ajax/service.php`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ index: 0, methodname: 'tool_mobile_get_public_config', args: {} }]),
      });

      if (response.ok) {
        reachable = true;
        const payload = (await response.json()) as Array<{
          error?: boolean;
          data?: {
            sitename?: string;
            typeoflogin?: number;
            enablewebservices?: number;
            enablemobilewebservice?: number;
          };
        }>;
        const entry = payload[0];
        if (entry && !entry.error && entry.data) {
          siteName = entry.data.sitename || siteName;
          loginType = typeof entry.data.typeoflogin === 'number' ? entry.data.typeoflogin : null;
          enableWebServices = Boolean(entry.data.enablewebservices);
          enableMobileWebService = Boolean(entry.data.enablemobilewebservice);
        } else {
          notes.push('tool_mobile_get_public_config returned an error or empty payload.');
        }
      } else {
        notes.push(`Public config endpoint returned HTTP ${response.status}.`);
      }
    } catch (err) {
      notes.push(`Could not reach public config endpoint: ${(err as Error).message}`);
    }

    // Best-effort version check via public UPGRADING.md (Moodle 4.5+).
    try {
      const { response } = await this.request(`${this.baseUrl}/UPGRADING.md`, { method: 'GET' });
      if (response.ok) {
        reachable = true;
        const md = await response.text();
        const versionMatch = md.match(/^##\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)/m);
        if (versionMatch?.[1]) {
          moodleVersion = versionMatch[1];
        }
      }
    } catch {
      // Optional fingerprint; safe to ignore.
    }

    if (enableWebServices && enableMobileWebService) {
      notes.push('Mobile Web Services are enabled (both Mobile API and AJAX-session modes work).');
    } else {
      notes.push(
        'Mobile Web Services are disabled — use session-cookie + internal AJAX mode (core_courseformat_get_state).',
      );
    }

    const result: SiteProbe = {
      baseUrl: this.baseUrl,
      reachable,
      siteName,
      moodleVersion,
      loginType,
      enableWebServices,
      enableMobileWebService,
      recommendedMode: enableWebServices && enableMobileWebService ? 'mobile-api' : 'ajax-session',
      notes,
    };
    this.cachedProbe = result;
    return result;
  }

  /**
   * Sign in via Moodle's standard username/password form and capture session cookies in memory.
   * Passwords are never written to disk or logged.
   */
  async loginWithPassword(username: string, password: string): Promise<{ ok: boolean; message: string; sesskey?: string }> {
    const loginUrl = `${this.baseUrl}/login/index.php`;
    const page = await this.getText(loginUrl);
    if (page.status >= 400) {
      return { ok: false, message: `Login page returned HTTP ${page.status}.` };
    }

    const $ = cheerio.load(page.text);
    const loginToken = $('input[name="logintoken"]').attr('value') ?? '';
    const form = new URLSearchParams();
    form.set('username', username);
    form.set('password', password);
    if (loginToken) form.set('logintoken', loginToken);

    const { response, finalUrl } = await this.request(loginUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const html = await response.text();
    const sesskey = extractSesskey(html);

    if (isLoginPageHtml(html, finalUrl) || !sesskey) {
      const errorText = cleanLabel(cheerio.load(html)('.loginerrors, [role="alert"]').first().text());
      return {
        ok: false,
        message: errorText || 'Login failed (invalid credentials, SSO required, or missing sesskey).',
      };
    }

    this.cachedSesskey = sesskey;
    return { ok: true, message: 'Authenticated with Moodle session cookie.', sesskey };
  }

  /**
   * Verify whether the current cookie jar holds a live authenticated Moodle session.
   */
  async checkSession(): Promise<{ authenticated: boolean; sesskey: string | null; userHint?: string }> {
    const { text, finalUrl, status } = await this.getText(`${this.baseUrl}/my/`);
    if (status >= 400 || isLoginPageHtml(text, finalUrl)) {
      return { authenticated: false, sesskey: null };
    }
    const sesskey = extractSesskey(text);
    if (!sesskey) {
      return { authenticated: false, sesskey: null };
    }
    const $ = cheerio.load(text);
    const userHint =
      cleanLabel($('.usertext, .usermenu .logininfo, [data-title="profile"]').first().text()) || undefined;
    return { authenticated: true, sesskey, userHint };
  }

  /**
   * Call Moodle's internal session-authenticated AJAX service endpoint.
   */
  async callAjax<T = unknown>(methodName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (!this.cachedSesskey) {
      const session = await this.checkSession();
      if (!session.authenticated || !session.sesskey) {
        throw new Error('Not authenticated with Moodle (missing sesskey).');
      }
    }

    const endpoint = `${this.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(this.cachedSesskey!)}&info=${encodeURIComponent(methodName)}`;
    const { response } = await this.request(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ index: 0, methodname: methodName, args }]),
      },
      { signal },
    );

    if (!response.ok) {
      throw new Error(`AJAX ${methodName} failed with HTTP ${response.status}`);
    }

    const payload = (await response.json()) as Array<{
      error?: boolean;
      exception?: { message?: string; errorcode?: string };
      data?: T;
    }>;
    const result = payload[0];
    if (!result) throw new Error(`AJAX ${methodName} returned an empty response.`);
    if (result.error) {
      throw new Error(result.exception?.message || result.exception?.errorcode || `AJAX ${methodName} error`);
    }
    return result.data as T;
  }

  /**
   * Discover all enrolled courses via AJAX first (complete list), falling back to HTML scraping.
   */
  async listCourses(signal?: AbortSignal): Promise<CourseSummary[]> {
    const byId = new Map<number, CourseSummary>();

    // Attempt internal AJAX enrolled courses endpoint first (works on Moodle 3.6–4.5+).
    try {
      const data = await this.callAjax<{
        courses?: Array<{ id?: number; fullname?: string; shortname?: string; viewurl?: string; coursecategory?: string }>;
      }>(
        'core_course_get_enrolled_courses_by_timeline_classification',
        { classification: 'all', limit: 0, offset: 0, sort: 'fullname' },
        signal,
      );
      for (const c of data?.courses ?? []) {
        if (!c.id) continue;
        byId.set(c.id, {
          id: c.id,
          fullname: cleanLabel(c.fullname || `Course ${c.id}`),
          shortname: c.shortname ? cleanLabel(c.shortname) : undefined,
          viewUrl: c.viewurl || `${this.baseUrl}/course/view.php?id=${c.id}`,
          category: c.coursecategory ? cleanLabel(c.coursecategory) : undefined,
        });
      }
      if (byId.size > 0) {
        return Array.from(byId.values()).sort((a, b) => a.fullname.localeCompare(b.fullname));
      }
    } catch {
      // Fall back to scraping /my/courses.php and /my/.
    }

    for (const candidate of ['/my/courses.php', '/my/']) {
      try {
        const { text, finalUrl, status } = await this.getText(`${this.baseUrl}${candidate}`, signal);
        if (status >= 400 || isLoginPageHtml(text, finalUrl)) continue;
        const $ = cheerio.load(text);
        $('a[href*="/course/view.php"]').each((_, el) => {
          const href = $(el).attr('href');
          if (!href) return;
          let url: URL;
          try {
            url = new URL(href, this.baseUrl);
          } catch {
            return;
          }
          if (url.origin !== this.origin) return;
          const idParam = url.searchParams.get('id');
          if (!idParam || !/^\d+$/.test(idParam)) return;
          const id = Number(idParam);
          const title = cleanLabel($(el).find('.coursename, .multiline').first().text() || $(el).text());
          if (!title || title.length < 2) return;
          const existing = byId.get(id);
          if (!existing || title.length > existing.fullname.length) {
            byId.set(id, {
              id,
              fullname: title,
              viewUrl: `${this.baseUrl}/course/view.php?id=${id}`,
            });
          }
        });
      } catch {
        // Keep checking fallback paths.
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.fullname.localeCompare(b.fullname));
  }
}
