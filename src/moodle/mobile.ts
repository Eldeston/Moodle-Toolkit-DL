import { normalizeBaseUrl } from './client.js';
import type { CourseSummary } from '../core/types.js';

export interface MobileSiteInfo {
  userid: number;
  fullname?: string;
  sitename?: string;
  version?: string;
}

export interface MobileSectionContent {
  id: number;
  name?: string;
  summary?: string;
  component?: string;
  modules?: Array<{
    id: number;
    name?: string;
    modname?: string;
    url?: string;
    description?: string;
    customdata?: string;
    contents?: Array<{
      type?: string;
      filename?: string;
      filepath?: string;
      fileurl?: string;
      filesize?: number;
      timemodified?: number;
    }>;
  }>;
}

/**
 * Optional Moodle Mobile Web Service API adapter for campuses where
 * enablewebservices=1 and enablemobilewebservice=1.
 */
export class MoodleMobileApiClient {
  public readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, token: string, timeoutMs = 30_000) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  static async obtainToken(
    baseUrl: string,
    username: string,
    password: string,
    service = 'moodle_mobile_app',
  ): Promise<string> {
    const cleanBase = normalizeBaseUrl(baseUrl);
    const body = new URLSearchParams({ username, password, service });
    const res = await fetch(`${cleanBase}/login/token.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json()) as { token?: string; error?: string; errorcode?: string };
    if (!res.ok || data.error || !data.token) {
      throw new Error(data.error || data.errorcode || `Token request failed (HTTP ${res.status}).`);
    }
    return data.token;
  }

  async call<T = unknown>(wsfunction: string, params: Record<string, string | number> = {}): Promise<T> {
    const body = new URLSearchParams({
      wstoken: this.token,
      wsfunction,
      moodlewsrestformat: 'json',
    });
    for (const [k, v] of Object.entries(params)) {
      body.set(k, String(v));
    }
    const res = await fetch(`${this.baseUrl}/webservice/rest/server.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Mobile API ${wsfunction} failed with HTTP ${res.status}.`);
    }
    const payload = (await res.json()) as T & { exception?: string; message?: string };
    if (payload && typeof payload === 'object' && 'exception' in payload && payload.exception) {
      throw new Error(payload.message || payload.exception);
    }
    return payload;
  }

  getSiteInfo(): Promise<MobileSiteInfo> {
    return this.call<MobileSiteInfo>('core_webservice_get_site_info');
  }

  async getUserCourses(userId: number): Promise<CourseSummary[]> {
    const raw = await this.call<Array<{ id: number; fullname?: string; shortname?: string }>>(
      'core_enrol_get_users_courses',
      { userid: userId },
    );
    return raw.map((c) => ({
      id: c.id,
      fullname: c.fullname || `Course ${c.id}`,
      shortname: c.shortname,
      viewUrl: `${this.baseUrl}/course/view.php?id=${c.id}`,
    }));
  }

  getCourseContents(courseId: number): Promise<MobileSectionContent[]> {
    return this.call<MobileSectionContent[]>('core_course_get_contents', { courseid: courseId });
  }

  withToken(fileUrl: string): string {
    const url = new URL(fileUrl, this.baseUrl);
    url.searchParams.set('token', this.token);
    return url.href;
  }
}
