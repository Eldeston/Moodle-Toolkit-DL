import * as cheerio from 'cheerio';
import { CookieJar } from './cookies.js';
import { NOOP_LOGGER, describeError, redactUrl, type RunLogger } from '../core/logger.js';
import { cleanLabel } from '../core/paths.js';
import type { CourseSummary, SiteProbe } from '../core/types.js';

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
  /** Structured run logger (file). Defaults to a no-op logger. */
  logger?: RunLogger;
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

/** Extract the <title> text of an HTML page for diagnostics. */
export function extractPageTitle(html: string): string | undefined {
  const m = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return m?.[1] ? cleanLabel(m[1]).slice(0, 200) || undefined : undefined;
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
  public readonly logger: RunLogger;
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
    this.logger = options.logger ?? NOOP_LOGGER;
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

      const startedAt = Date.now();
      let response: Response;
      try {
        response = await fetch(currentUrl, {
          ...init,
          method: currentMethod,
          body: currentBody,
          headers,
          redirect: 'manual',
          signal,
        });
      } catch (err) {
        const timedOut = timeoutSignal.aborted && !options.signal?.aborted;
        this.logger.error('http', timedOut ? 'request.timeout' : options.signal?.aborted ? 'request.aborted' : 'request.failed', {
          method: currentMethod,
          url: redactUrl(currentUrl),
          hop,
          ms: Date.now() - startedAt,
          timeoutMs: reqTimeoutMs,
          cookiesSent: Boolean(cookieHeader),
          ...describeError(err),
        });
        throw err;
      }
      const elapsedMs = Date.now() - startedAt;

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
      const isRedirect = response.status >= 300 && response.status < 400 && Boolean(location);
      const nextUrl = isRedirect ? new URL(location!, currentUrl).href : undefined;
      const logLevel = response.status >= 500 || response.status === 429 || response.status === 403 || response.status === 401
        ? 'warn'
        : response.status >= 400
          ? 'warn'
          : 'info';
      this.logger.log(logLevel, 'http', isRedirect ? 'request.redirect' : 'request', {
        method: currentMethod,
        url: redactUrl(currentUrl),
        status: response.status,
        ms: elapsedMs,
        hop,
        cookiesSent: Boolean(cookieHeader),
        setCookie: response.headers.getSetCookie?.().length ?? 0,
        contentType: response.headers.get('content-type') ?? undefined,
        contentLength: response.headers.get('content-length') ?? undefined,
        location: nextUrl ? redactUrl(nextUrl) : undefined,
        retryAfter: response.headers.get('retry-after') ?? undefined,
      });
      if (nextUrl) {
        const next = new URL(nextUrl);
        if (/\/login\/index\.php/i.test(next.pathname) && !/\/login\/index\.php/i.test(new URL(currentUrl).pathname)) {
          this.logger.warn('http', 'redirect.to-login', {
            from: redactUrl(currentUrl),
            hint: 'Moodle redirected to the login page: session missing/expired or the page requires extra permissions.',
          });
        }
        if (next.origin !== this.origin) {
          this.logger.info('http', 'redirect.cross-origin', { from: redactUrl(currentUrl), to: redactUrl(nextUrl) });
        }
      }

      if (isRedirect && nextUrl) {
        currentUrl = nextUrl;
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

  async getText(
    url: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; finalUrl: string; status: number; lastModified?: string }> {
    const { response, finalUrl } = await this.request(url, { method: 'GET' }, { signal });
    const text = await response.text();
    const lastModified = response.headers.get('last-modified') ?? undefined;
    const detectedSesskey = extractSesskey(text);
    if (detectedSesskey && new URL(finalUrl).origin === this.origin) {
      this.cachedSesskey = detectedSesskey;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const isHtml = /html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text.slice(0, 200));
    const loginPage = isHtml && isLoginPageHtml(text, finalUrl);
    this.logger.log(loginPage ? 'warn' : 'info', 'http', 'page', {
      url: redactUrl(url.startsWith('http') ? url : new URL(url, `${this.baseUrl}/`).href),
      finalUrl: redactUrl(finalUrl),
      status: response.status,
      bytes: Buffer.byteLength(text, 'utf8'),
      title: isHtml ? extractPageTitle(text) : undefined,
      loginPage,
      sesskeyFound: Boolean(detectedSesskey),
      bodyClasses: isHtml ? text.match(/<body[^>]*class="([^"]{0,400})"/i)?.[1] : undefined,
    });
    return { text, finalUrl, status: response.status, lastModified };
  }

  /**
   * Download Moodle's built-in "Download course content" bulk ZIP (`/course/downloadcontent.php`)
   * in a single HTTP request (tries standard confirmation POST with sesskey first, then GET fallback).
   * Returns `null` if the server does not return a valid ZIP archive.
   */
  async downloadCourseZip(downloadContentUrl: string, signal?: AbortSignal): Promise<Buffer | null> {
    const isZipMagic = (b: Buffer): boolean =>
      b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05);

    const parsed = new URL(downloadContentUrl, `${this.baseUrl}/`);
    if (parsed.origin !== this.origin) return null;

    // Attempt 1: Standard Moodle 4.x confirmation POST (contextid + sesskey + download=1)
    if (this.cachedSesskey) {
      const form = new URLSearchParams();
      const ctx = parsed.searchParams.get('contextid');
      if (ctx) form.set('contextid', ctx);
      const id = parsed.searchParams.get('id');
      if (id) form.set('id', id);
      form.set('sesskey', this.cachedSesskey);
      form.set('download', '1');
      try {
        const { response } = await this.request(
          parsed.href,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString(),
          },
          { signal },
        );
        if (response.ok) {
          const buf = Buffer.from(await response.arrayBuffer());
          if (isZipMagic(buf)) {
            this.logger.info('http', 'course-zip.downloaded', { method: 'POST', bytes: buf.length });
            return buf;
          }
        }
      } catch {
        // Fall through to GET attempt.
      }
    }

    // Attempt 2: Direct GET (some Moodle setups/proxies stream ZIP on GET with download=1)
    try {
      const getUrl = new URL(parsed.href);
      if (!getUrl.searchParams.has('download')) getUrl.searchParams.set('download', '1');
      if (this.cachedSesskey && !getUrl.searchParams.has('sesskey')) {
        getUrl.searchParams.set('sesskey', this.cachedSesskey);
      }
      const { response } = await this.request(getUrl.href, { method: 'GET' }, { signal });
      if (response.ok) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (isZipMagic(buf)) {
          this.logger.info('http', 'course-zip.downloaded', { method: 'GET', bytes: buf.length });
          return buf;
        }
      }
    } catch {
      // Fall back cleanly to individual file downloads.
    }
    return null;
  }

  /**
   * Download Moodle's built-in "Download folder" ZIP (`/mod/folder/download_folder.php?id=<cmid>`)
   * in a single HTTP GET request. Returns `null` if disabled or non-ZIP.
   */
  async downloadFolderZip(moduleId: number | string, signal?: AbortSignal): Promise<Buffer | null> {
    const numId = typeof moduleId === 'number' ? moduleId : Number(moduleId);
    if (!Number.isInteger(numId) || numId <= 0) return null;
    const isZipMagic = (b: Buffer): boolean =>
      b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05);
    const url = `${this.baseUrl}/mod/folder/download_folder.php?id=${numId}`;
    try {
      const { response } = await this.request(url, { method: 'GET' }, { signal });
      if (response.ok) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (isZipMagic(buf)) {
          this.logger.info('http', 'folder-zip.downloaded', { moduleId: numId, bytes: buf.length });
          return buf;
        }
      }
    } catch {
      // Fall back seamlessly to individual file downloads.
    }
    return null;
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
      this.logger.warn('probe', 'public-config.failed', describeError(err));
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
    } catch (err) {
      // Optional fingerprint; safe to ignore.
      this.logger.info('probe', 'version-fingerprint.unavailable', describeError(err));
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
    this.logger.info('probe', 'probe.result', { ...result });
    return result;
  }

  /**
   * Sign in via Moodle's standard username/password form and capture session cookies in memory.
   * Passwords are never written to disk or logged.
   */
  async loginWithPassword(
    username: string,
    password: string,
  ): Promise<{ ok: boolean; message: string; sesskey?: string; userHint?: string }> {
    const loginUrl = `${this.baseUrl}/login/index.php`;
    const page = await this.getText(loginUrl);
    if (page.status >= 400) {
      this.logger.error('auth', 'login.page-failed', { status: page.status });
      return { ok: false, message: `Login page returned HTTP ${page.status}.` };
    }

    const $ = cheerio.load(page.text);
    const loginToken = $('input[name="logintoken"]').attr('value') ?? '';
    this.logger.info('auth', 'login.form', {
      loginTokenPresent: Boolean(loginToken),
      formAction: redactUrl(new URL($('form#login, form[action*="login"]').first().attr('action') || loginUrl, loginUrl).href),
      ssoButtons: $('.potentialidp a, .login-identityprovider-btn').length,
    });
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
      this.logger.error('auth', 'login.failed', {
        status: response.status,
        finalUrl: redactUrl(finalUrl),
        stillOnLoginPage: isLoginPageHtml(html, finalUrl),
        sesskeyFound: Boolean(sesskey),
        moodleError: errorText || undefined,
      });
      this.logger.snapshot('login-failed.html', html);
      return {
        ok: false,
        message: errorText || 'Login failed (invalid credentials, SSO required, or missing sesskey).',
      };
    }

    this.cachedSesskey = sesskey;
    const $post = cheerio.load(html);
    const userHint =
      cleanLabel($post('.usertext, .usermenu .logininfo, [data-title="profile"]').first().text()) || undefined;
    this.logger.info('auth', 'login.ok', {
      finalUrl: redactUrl(finalUrl),
      userHintFound: Boolean(userHint),
      cookieNames: this.cookieJar.getCookieNames(),
    });
    return { ok: true, message: 'Authenticated with Moodle session cookie.', sesskey, userHint };
  }

  /**
   * Verify whether the current cookie jar holds a live authenticated Moodle session.
   */
  async checkSession(): Promise<{ authenticated: boolean; sesskey: string | null; userHint?: string }> {
    const { text, finalUrl, status } = await this.getText(`${this.baseUrl}/my/`);
    if (status >= 400 || isLoginPageHtml(text, finalUrl)) {
      this.logger.warn('auth', 'session.invalid', { status, finalUrl: redactUrl(finalUrl), reason: status >= 400 ? 'http-error' : 'login-page' });
      return { authenticated: false, sesskey: null };
    }
    const sesskey = extractSesskey(text);
    if (!sesskey) {
      this.logger.warn('auth', 'session.invalid', { status, finalUrl: redactUrl(finalUrl), reason: 'no-sesskey-in-page' });
      return { authenticated: false, sesskey: null };
    }
    const $ = cheerio.load(text);
    const userHint =
      cleanLabel($('.usertext, .usermenu .logininfo, [data-title="profile"]').first().text()) || undefined;
    this.logger.info('auth', 'session.ok', { userHintFound: Boolean(userHint) });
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
      this.logger.error('ajax', 'ajax.http-error', { method: methodName, args, status: response.status });
      throw new Error(`AJAX ${methodName} failed with HTTP ${response.status}`);
    }

    const rawBody = await response.text();
    this.logger.snapshot(`ajax-${methodName}.json`, rawBody);
    let payload: Array<{
      error?: boolean;
      exception?: { message?: string; errorcode?: string };
      data?: T;
    }>;
    try {
      payload = JSON.parse(rawBody);
    } catch (err) {
      this.logger.error('ajax', 'ajax.invalid-json', {
        method: methodName,
        bytes: rawBody.length,
        startsWith: rawBody.slice(0, 200),
        ...describeError(err),
      });
      throw new Error(`AJAX ${methodName} returned non-JSON (possibly a login/error page).`);
    }
    const result = Array.isArray(payload) ? payload[0] : undefined;
    if (!result) {
      this.logger.error('ajax', 'ajax.empty', { method: methodName, bytes: rawBody.length });
      throw new Error(`AJAX ${methodName} returned an empty response.`);
    }
    if (result.error) {
      this.logger.error('ajax', 'ajax.exception', {
        method: methodName,
        args,
        errorcode: result.exception?.errorcode,
        message: result.exception?.message,
      });
      throw new Error(result.exception?.message || result.exception?.errorcode || `AJAX ${methodName} error`);
    }
    this.logger.info('ajax', 'ajax.ok', { method: methodName, args, bytes: rawBody.length, dataType: typeof result.data });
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
        this.logger.info('courses', 'courses.ajax', { count: byId.size });
        return Array.from(byId.values()).sort((a, b) => a.fullname.localeCompare(b.fullname));
      }
      this.logger.warn('courses', 'courses.ajax-empty', { hint: 'AJAX returned 0 courses; falling back to HTML scraping.' });
    } catch (err) {
      // Fall back to scraping /my/courses.php and /my/.
      this.logger.warn('courses', 'courses.ajax-failed', { ...describeError(err), fallback: 'html-scrape' });
    }

    for (const candidate of ['/my/courses.php', '/my/']) {
      const before = byId.size;
      try {
        const { text, finalUrl, status } = await this.getText(`${this.baseUrl}${candidate}`, signal);
        if (status >= 400 || isLoginPageHtml(text, finalUrl)) {
          this.logger.warn('courses', 'courses.scrape-skipped', { path: candidate, status, loginPage: status < 400 });
          continue;
        }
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
        this.logger.info('courses', 'courses.scraped', { path: candidate, found: byId.size - before, total: byId.size });
      } catch (err) {
        // Keep checking fallback paths.
        this.logger.warn('courses', 'courses.scrape-failed', { path: candidate, ...describeError(err) });
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.fullname.localeCompare(b.fullname));
  }
}
