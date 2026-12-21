import fs from 'node:fs';
import path from 'node:path';

/**
 * Structured, rotating, secret-redacting run logger.
 *
 * - One JSON Lines file per run (CLI command or GUI session):
 *   `<logDir>/moodle-archiver-<YYYYMMDD-HHMMSS-mmm>-<label>.log`
 * - Keeps the newest `maxFiles` runs (min 1, default 4); older logs and their
 *   debug snapshot folders are deleted on rotation.
 * - At `debug` level, raw page HTML / AJAX JSON snapshots are saved next to the log
 *   (`<log-stem>/`) with sesskeys and login tokens redacted, for offline investigation.
 * - Never records passwords, cookie values, sesskeys, or tokens.
 */

export type RunLogLevel = 'debug' | 'info' | 'warn' | 'error';

export const DEFAULT_LOG_FILES = 4;
export const MIN_LOG_FILES = 1;
export const MAX_LOG_FILES = 100;
export const DEFAULT_LOG_LEVEL: RunLogLevel = 'info';
export const LOG_FILE_PREFIX = 'moodle-archiver-';

const LEVEL_RANK: Record<RunLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_STRING_LENGTH = 2000;
const SECRET_KEY_RE = /password|passwd|cookie|sesskey|token|secret|authorization|moodlesession/i;
const SECRET_QUERY_PARAMS = ['sesskey', 'token', 'wstoken', 'privatetoken', 'password', 'logintoken', 'key'];

export interface RunLogger {
  readonly level: RunLogLevel;
  /** Absolute path of the current log file (null for the no-op logger). */
  readonly filePath: string | null;
  log(level: RunLogLevel, source: string, event: string, data?: Record<string, unknown>): void;
  debug(source: string, event: string, data?: Record<string, unknown>): void;
  info(source: string, event: string, data?: Record<string, unknown>): void;
  warn(source: string, event: string, data?: Record<string, unknown>): void;
  error(source: string, event: string, data?: Record<string, unknown>): void;
  /** True when `debug` lines (and snapshots) are recorded. */
  isDebug(): boolean;
  /** Save a redacted raw snapshot (debug level only). Returns the saved path or null. */
  snapshot(name: string, content: string): string | null;
  close(): void;
}

export interface RunLoggerOptions {
  dir: string;
  maxFiles?: number;
  level?: RunLogLevel;
  /** Short run label, e.g. "sync", "dry-run", "gui". */
  label?: string;
}

export function clampLogFiles(raw: unknown): number {
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) return DEFAULT_LOG_FILES;
  return Math.max(MIN_LOG_FILES, Math.min(MAX_LOG_FILES, Math.floor(n)));
}

export function parseLogLevel(raw: unknown): RunLogLevel | undefined {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'debug' || v === 'info' || v === 'warn' || v === 'error' ? v : undefined;
}

/** Replace secret query parameter values (sesskey, tokens, passwords) in a URL. */
export function redactUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const param of SECRET_QUERY_PARAMS) {
      if (url.searchParams.has(param)) url.searchParams.set(param, 'REDACTED');
    }
    return url.href;
  } catch {
    return redactText(rawUrl);
  }
}

/** Redact sesskeys, login tokens, and Moodle session ids inside free text / HTML / JSON. */
export function redactText(text: string): string {
  return text
    .replace(/("sesskey"\s*:\s*")[^"]*(")/gi, '$1REDACTED$2')
    .replace(/(\b(?:sesskey|token|wstoken|privatetoken|logintoken)=)[^&"'\s<>]+/gi, '$1REDACTED')
    .replace(/(name=["']logintoken["'][^>]*value=["'])[^"']*(["'])/gi, '$1REDACTED$2')
    .replace(/(value=["'])[^"']*(["'][^>]*name=["']logintoken["'])/gi, '$1REDACTED$2')
    .replace(/(MoodleSession\w*=)[^;\s"']+/gi, '$1REDACTED');
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const red = redactText(value);
    return red.length > MAX_STRING_LENGTH ? `${red.slice(0, MAX_STRING_LENGTH)}…[+${red.length - MAX_STRING_LENGTH} chars]` : red;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return { name: value.name, message: redactText(value.message), cause: sanitizeValue((value as { cause?: unknown }).cause, depth + 1) };
  }
  if (depth > 5) return '[depth-limit]';
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => sanitizeValue(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const isSafeCookieMeta = k === 'cookieNames';
      out[k] = !isSafeCookieMeta && SECRET_KEY_RE.test(k) && typeof v !== 'boolean' && typeof v !== 'number' ? 'REDACTED' : sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Flatten an unknown thrown value into loggable fields (name, message, code, cause). */
export function describeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    return {
      errorName: err.name,
      error: err.message,
      errorCode: (err as { code?: string }).code ?? cause?.code,
      errorCause: cause?.message,
    };
  }
  return { error: String(err) };
}

class NoopLogger implements RunLogger {
  readonly level: RunLogLevel = 'error';
  readonly filePath = null;
  log(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  isDebug(): boolean {
    return false;
  }
  snapshot(): string | null {
    return null;
  }
  close(): void {}
}

/** Shared no-op logger used when no file logging is configured (e.g. unit tests). */
export const NOOP_LOGGER: RunLogger = new NoopLogger();

function timestampStem(date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${p(date.getMilliseconds(), 3)}`;
}

class FileRunLogger implements RunLogger {
  readonly level: RunLogLevel;
  readonly filePath: string;
  private readonly snapshotDir: string;
  private fd: number | null;
  private snapshotCount = 0;

  constructor(filePath: string, level: RunLogLevel) {
    this.filePath = filePath;
    this.level = level;
    this.snapshotDir = filePath.replace(/\.log$/, '');
    this.fd = fs.openSync(filePath, 'a');
  }

  log(level: RunLogLevel, source: string, event: string, data?: Record<string, unknown>): void {
    if (this.fd === null || LEVEL_RANK[level] < LEVEL_RANK[this.level]) return;
    const entry = { ts: new Date().toISOString(), level, src: source, event, ...(sanitizeValue(data ?? {}) as object) };
    try {
      fs.writeSync(this.fd, `${JSON.stringify(entry)}\n`);
    } catch {
      // Logging must never break a run.
    }
  }

  debug(source: string, event: string, data?: Record<string, unknown>): void {
    this.log('debug', source, event, data);
  }
  info(source: string, event: string, data?: Record<string, unknown>): void {
    this.log('info', source, event, data);
  }
  warn(source: string, event: string, data?: Record<string, unknown>): void {
    this.log('warn', source, event, data);
  }
  error(source: string, event: string, data?: Record<string, unknown>): void {
    this.log('error', source, event, data);
  }

  isDebug(): boolean {
    return this.level === 'debug';
  }

  snapshot(name: string, content: string): string | null {
    if (!this.isDebug() || this.fd === null) return null;
    try {
      fs.mkdirSync(this.snapshotDir, { recursive: true });
      this.snapshotCount += 1;
      const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 100);
      const target = path.join(this.snapshotDir, `${String(this.snapshotCount).padStart(3, '0')}-${safeName}`);
      fs.writeFileSync(target, redactText(content), 'utf8');
      this.debug('logger', 'snapshot.saved', { file: path.basename(target), bytes: Buffer.byteLength(content, 'utf8') });
      return target;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.fd === null) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // ignore
    }
    this.fd = null;
  }
}

/** Delete the oldest run logs (and their snapshot folders) so at most `keep` remain. */
export function rotateLogs(dir: string, keep: number): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith(LOG_FILE_PREFIX) && n.endsWith('.log'));
  } catch {
    return [];
  }
  names.sort(); // timestamp stems sort chronologically
  const excess = names.slice(0, Math.max(0, names.length - keep));
  for (const name of excess) {
    const full = path.join(dir, name);
    fs.rmSync(full, { force: true });
    fs.rmSync(full.replace(/\.log$/, ''), { recursive: true, force: true });
  }
  return excess;
}

/**
 * Create a new run log file, rotating older ones so the total never exceeds maxFiles.
 * Falls back to the no-op logger if the log directory cannot be written.
 */
export function createRunLogger(options: RunLoggerOptions): RunLogger {
  const maxFiles = clampLogFiles(options.maxFiles);
  const level = options.level ?? DEFAULT_LOG_LEVEL;
  const label = (options.label ?? 'run').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
  try {
    const dir = path.resolve(options.dir);
    fs.mkdirSync(dir, { recursive: true });
    // Make room for the new file first (keep maxFiles - 1 old runs).
    const removed = rotateLogs(dir, maxFiles - 1);
    let filePath = path.join(dir, `${LOG_FILE_PREFIX}${timestampStem()}-${label}.log`);
    for (let i = 2; fs.existsSync(filePath); i += 1) {
      filePath = path.join(dir, `${LOG_FILE_PREFIX}${timestampStem()}-${label}-${i}.log`);
    }
    const logger = new FileRunLogger(filePath, level);
    logger.info('logger', 'log.start', {
      label,
      level,
      maxFiles,
      rotatedOut: removed.length,
      node: process.version,
      platform: process.platform,
    });
    return logger;
  } catch {
    return NOOP_LOGGER;
  }
}
