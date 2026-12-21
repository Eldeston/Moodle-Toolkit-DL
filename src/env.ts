import fs from 'node:fs/promises';
import path from 'node:path';
import { clampLogFiles, parseLogLevel, type RunLogLevel } from './logger.js';

export interface EnvConfig {
  url?: string;
  username?: string;
  password?: string;
  cookiesFile?: string;
  cookieHeader?: string;
  outDir?: string;
  courseIds?: number[];
  concurrency?: number;
  linkFormat?: 'url' | 'html';
  includeHtmlSnapshots?: boolean;
  port?: number;
  logDir?: string;
  logFiles?: number;
  logLevel?: RunLogLevel;
}

/**
 * Parse simple KEY=VALUE lines from a .env file (supports quotes and # comments).
 */
export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }
  return result;
}

/**
 * Load a .env file into process.env without overriding already-set variables.
 */
export async function loadEnvFile(envPath?: string): Promise<string | null> {
  const target = path.resolve(envPath ?? path.join(process.cwd(), '.env'));
  try {
    const content = await fs.readFile(target, 'utf8');
    const parsed = parseEnvContent(content);
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
    return target;
  } catch {
    return null;
  }
}

/**
 * Read typed Moodle Archiver settings from environment variables.
 * Never logs or serializes secrets.
 */
export function readEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const courseIds = (env.MOODLE_COURSES ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);

  const concurrencyRaw = Number(env.MOODLE_CONCURRENCY);
  const portRaw = Number(env.MOODLE_PORT);
  const linkFmt = (env.MOODLE_LINK_FORMAT ?? '').trim().toLowerCase();
  const snapRaw = (env.MOODLE_HTML_SNAPSHOTS ?? '').trim().toLowerCase();

  return {
    url: env.MOODLE_URL?.trim() || undefined,
    username: env.MOODLE_USERNAME?.trim() || undefined,
    password: env.MOODLE_PASSWORD || undefined,
    cookiesFile: env.MOODLE_COOKIES_FILE?.trim() || undefined,
    cookieHeader: env.MOODLE_COOKIE_HEADER?.trim() || undefined,
    outDir: env.MOODLE_OUT_DIR?.trim() || undefined,
    courseIds: courseIds.length > 0 ? courseIds : undefined,
    concurrency: Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1 ? Math.min(24, Math.floor(concurrencyRaw)) : undefined,
    linkFormat: linkFmt === 'html' ? 'html' : linkFmt === 'url' ? 'url' : undefined,
    includeHtmlSnapshots: snapRaw === 'true' || snapRaw === '1' || snapRaw === 'yes',
    port: Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65536 ? portRaw : undefined,
    logDir: env.MOODLE_LOG_DIR?.trim() || undefined,
    logFiles: env.MOODLE_LOG_FILES !== undefined && env.MOODLE_LOG_FILES.trim() !== '' ? clampLogFiles(env.MOODLE_LOG_FILES) : undefined,
    logLevel: parseLogLevel(env.MOODLE_LOG_LEVEL),
  };
}
