import path from 'node:path';

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]/g;

/**
 * Strip HTML tags and normalize whitespace for clean folder/file labels.
 */
export function cleanLabel(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Safely percent-decode a URL segment without throwing on malformed input.
 */
export function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Truncate a single path segment while preserving its file extension when possible.
 */
export function truncateSegment(name: string, maxLength: number, isFile: boolean): string {
  if (name.length <= maxLength) return name;
  if (!isFile) {
    return `${name.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  }
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx <= 0 || name.length - dotIdx > 18) {
    return `${name.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  }
  const ext = name.slice(dotIdx);
  const stemMax = Math.max(1, maxLength - ext.length - 1);
  return `${name.slice(0, stemMax).trimEnd()}…${ext}`;
}

/**
 * Convert arbitrary Moodle text into a Windows/macOS/Linux-safe single path segment.
 */
export function sanitizeSegment(
  raw: string,
  options: { isFile?: boolean; maxLength?: number; fallback?: string } = {},
): string {
  const { isFile = false, maxLength = 120, fallback = 'item' } = options;
  let cleaned = cleanLabel(raw)
    .normalize('NFKC')
    .replace(INVALID_CHARS_RE, '_')
    // Strip Obsidian/URL anchor characters (# and ^) so filenames never break Markdown/Obsidian links (e.g. "Slide#1" -> "Slide 1").
    .replace(/[#\^]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return truncateSegment(cleaned, maxLength, isFile).replace(/[.\s]+$/g, '') || fallback;
}

/**
 * Join normalized path segments using POSIX separators for manifest keys/relative paths.
 */
export function joinRelativePath(parts: Array<string | undefined>): string {
  return parts
    .filter((p): p is string => Boolean(p && p.trim()))
    .map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

/**
 * Resolve a collision-free relative path inside a set of already-claimed paths.
 */
export function ensureUniqueRelativePath(candidate: string, used: Set<string>): string {
  const normalizedKey = candidate.toLowerCase();
  if (!used.has(normalizedKey)) {
    used.add(normalizedKey);
    return candidate;
  }
  const lastSlash = candidate.lastIndexOf('/');
  const dir = lastSlash >= 0 ? candidate.slice(0, lastSlash + 1) : '';
  const base = lastSlash >= 0 ? candidate.slice(lastSlash + 1) : candidate;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';

  for (let i = 2; i < 10_000; i += 1) {
    const next = `${dir}${stem} (${i})${ext}`;
    const nextKey = next.toLowerCase();
    if (!used.has(nextKey)) {
      used.add(nextKey);
      return next;
    }
  }
  throw new Error(`Could not allocate unique filename for: ${candidate}`);
}

/**
 * Validate a stored POSIX-style relative path (from the manifest or `_audit.json`).
 * Rejects absolute paths, drive letters, UNC prefixes, backslashes, NUL bytes, and
 * `.` / `..` segments so a tampered state file can never redirect writes outside outDir.
 */
export function isSafeRelativePath(relativePath: unknown): relativePath is string {
  if (typeof relativePath !== 'string') return false;
  const rel = relativePath.trim();
  if (!rel || rel.includes('\u0000') || rel.includes('\\')) return false;
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Strip Windows extended-length prefixes (`\\?\` or `\\?\UNC\`) for clean path comparisons.
 */
export function stripLongPathPrefix(absPath: string): string {
  if (absPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${absPath.slice(8)}`;
  }
  if (absPath.startsWith('\\\\?\\')) {
    return absPath.slice(4);
  }
  return absPath;
}

/**
 * Apply Windows extended-length path prefix (`\\?\` or `\\?\UNC\`) to an absolute path
 * so Node.js `fs` calls work cleanly even beyond Windows' 260-char MAX_PATH limit.
 */
export function toLongFsPath(absPath: string, useLongPaths = process.platform === 'win32'): string {
  const resolved = path.resolve(stripLongPathPrefix(absPath));
  if (useLongPaths && process.platform === 'win32' && !resolved.startsWith('\\\\?\\')) {
    if (resolved.startsWith('\\\\')) {
      return `\\\\?\\UNC\\${resolved.slice(2)}`;
    }
    return `\\\\?\\${resolved}`;
  }
  return resolved;
}

/**
 * Resolve a relative path inside baseDir (throwing on traversal) and apply the Windows
 * extended-length path prefix when requested and running on win32.
 */
export function toFsPath(baseDir: string, relativePath: string, useLongPaths = false): string {
  const cleanBase = stripLongPathPrefix(baseDir);
  const resolved = path.resolve(cleanBase, ...relativePath.split('/').filter(Boolean));
  if (!isPathInside(cleanBase, resolved)) {
    throw new Error(`Refusing to write outside the output folder: ${relativePath}`);
  }
  return toLongFsPath(resolved, useLongPaths);
}

/**
 * Guard against path traversal when serving or reading files from a root directory.
 */
export function isPathInside(rootDir: string, candidatePath: string): boolean {
  const root = path.resolve(stripLongPathPrefix(rootDir));
  const target = path.resolve(stripLongPathPrefix(candidatePath));
  if (process.platform === 'win32') {
    const r = root.toLowerCase();
    const t = target.toLowerCase();
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
  }
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let idx = -1;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[idx]}`;
}
