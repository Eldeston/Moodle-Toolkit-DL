import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeBaseUrl } from '../moodle/client.js';
import {
  AUDITS_DIRNAME,
  COURSE_AUDIT_FILENAME,
  MANIFEST_FILENAME,
  REQUEST_HISTORY_FILENAME,
  SETTINGS_FILENAME,
  SITE_CACHE_FILENAME,
  getManifestPath,
  getSettingsPath,
  loadManifest,
  saveManifest,
} from './manifest.js';
import { ROOT_INDEX_FILENAME } from './obsidian.js';
import { isPathInside, sanitizeSegment, toLongFsPath } from '../core/paths.js';

export const PROFILES_FILENAME = '.moodle-archiver-profiles.json';

/**
 * Non-secret per-Moodle site profile.
 * Never stores passwords or raw cookie values — only pointers to private `.env.<id>` / `Cookies-<id>.txt` files.
 */
export interface SiteProfile {
  /** URL-safe, folder-safe unique slug (e.g. "uni-a", "moodle-example-edu"). */
  id: string;
  /** Human-readable display name (e.g. "University A Moodle"). */
  label: string;
  /** Normalized Moodle base URL (e.g. "https://moodle.example.edu"). */
  baseUrl: string;
  /** Strictly separate Obsidian vault / output directory for this Moodle site. */
  outDir: string;
  /** Optional pointer to a private per-site .env file (e.g. ".env.uni-a"). */
  envFile?: string;
  /** Optional pointer to a private per-site Netscape Cookies.txt file (e.g. "Cookies-uni-a.txt"). */
  cookiesFile?: string;
  /** When true (default), shares the root Naming/Cleanup/ZIP toolset settings; when false, uses <outDir>/.moodle-archiver-settings.json. */
  useSharedSettings: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProfilesRegistry {
  version: 1;
  activeProfileId?: string;
  updatedAt: string;
  profiles: SiteProfile[];
}

export interface FlatArchiveDetection {
  isFlat: boolean;
  baseUrl?: string;
  courseFolders: string[];
  hasManifest: boolean;
  hasRootIndex: boolean;
  hasObsidian: boolean;
  hasSettings: boolean;
}

export interface FlatMigrationResult {
  migrated: boolean;
  siteSlug: string;
  targetOutDir: string;
  movedItems: string[];
  promotedSharedSettings: boolean;
  profile?: SiteProfile;
}

/**
 * Convert an arbitrary label or hostname into a clean, folder-safe profile slug.
 */
export function slugifyProfileId(raw: string, fallback = 'moodle-site'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/**
 * Derive a clean site folder slug from a Moodle URL (e.g. "https://moodle.uni-a.edu/lms" -> "moodle-uni-a-edu").
 */
export function deriveSiteSlugFromUrl(baseUrl?: string, fallback = 'default-site'): string {
  if (!baseUrl?.trim()) return fallback;
  try {
    const parsed = new URL(baseUrl.trim());
    const hostSlug = slugifyProfileId(parsed.hostname, '');
    const pathPart = parsed.pathname.replace(/^\/+|\/+$/g, '');
    if (hostSlug && pathPart && pathPart.length <= 20) {
      return slugifyProfileId(`${hostSlug}-${pathPart}`, hostSlug);
    }
    return hostSlug || fallback;
  } catch {
    return slugifyProfileId(baseUrl, fallback);
  }
}

export function getProfilesPath(rootDir: string): string {
  return toLongFsPath(path.join(rootDir, PROFILES_FILENAME));
}

export function createEmptyProfilesRegistry(): ProfilesRegistry {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    profiles: [],
  };
}

export async function loadProfilesRegistry(rootDir: string): Promise<ProfilesRegistry> {
  try {
    const raw = await fs.readFile(getProfilesPath(rootDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProfilesRegistry>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.profiles)) {
      const profiles: SiteProfile[] = [];
      const seen = new Set<string>();
      for (const p of parsed.profiles) {
        if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id.trim()) continue;
        const id = slugifyProfileId(p.id);
        if (seen.has(id)) continue;
        seen.add(id);
        profiles.push({
          id,
          label: typeof p.label === 'string' && p.label.trim() ? p.label.trim() : id,
          baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl.trim() : '',
          outDir: typeof p.outDir === 'string' && p.outDir.trim() ? p.outDir.trim() : path.resolve(rootDir, 'courses', id),
          envFile: typeof p.envFile === 'string' && p.envFile.trim() ? p.envFile.trim() : undefined,
          cookiesFile: typeof p.cookiesFile === 'string' && p.cookiesFile.trim() ? p.cookiesFile.trim() : undefined,
          useSharedSettings: p.useSharedSettings !== false,
          createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date().toISOString(),
          updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
        });
      }
      const activeId =
        typeof parsed.activeProfileId === 'string' && seen.has(parsed.activeProfileId)
          ? parsed.activeProfileId
          : profiles[0]?.id;
      return {
        version: 1,
        activeProfileId: activeId,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        profiles,
      };
    }
  } catch {
    // Missing or unreadable profiles registry — start clean.
  }
  return createEmptyProfilesRegistry();
}

export async function saveProfilesRegistry(rootDir: string, registry: ProfilesRegistry): Promise<void> {
  await fs.mkdir(toLongFsPath(rootDir), { recursive: true });
  registry.updatedAt = new Date().toISOString();
  const target = getProfilesPath(rootDir);
  const tmp = `${target}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, target);
}

export async function upsertProfile(
  rootDir: string,
  input: {
    id?: string;
    label?: string;
    baseUrl: string;
    outDir?: string;
    envFile?: string;
    cookiesFile?: string;
    useSharedSettings?: boolean;
    setActive?: boolean;
  },
  defaultCoursesParent?: string,
): Promise<{ registry: ProfilesRegistry; profile: SiteProfile }> {
  const registry = await loadProfilesRegistry(rootDir);
  const normalizedUrl = input.baseUrl.trim() ? normalizeBaseUrl(input.baseUrl.trim()) : '';
  const id = slugifyProfileId(
    input.id?.trim() || input.label?.trim() || deriveSiteSlugFromUrl(normalizedUrl, 'site'),
  );
  const coursesParent = defaultCoursesParent ? path.resolve(defaultCoursesParent) : path.resolve(rootDir, 'courses');
  const resolvedOut = input.outDir?.trim()
    ? path.resolve(rootDir, input.outDir.trim())
    : path.resolve(coursesParent, sanitizeSegment(id, { fallback: 'site' }));
  const now = new Date().toISOString();
  let existingIdx = registry.profiles.findIndex((p) => p.id === id);
  if (existingIdx === -1 && !input.id?.trim() && normalizedUrl) {
    existingIdx = registry.profiles.findIndex(
      (p) => p.baseUrl && normalizeBaseUrl(p.baseUrl).toLowerCase() === normalizedUrl.toLowerCase(),
    );
  }
  const existing = existingIdx >= 0 ? registry.profiles[existingIdx] : undefined;
  const finalId = existing ? existing.id : id;

  const profile: SiteProfile = {
    id: finalId,
    label: input.label?.trim() || existing?.label || finalId,
    baseUrl: normalizedUrl || existing?.baseUrl || '',
    outDir: input.outDir?.trim() ? resolvedOut : existing?.outDir || resolvedOut,
    envFile: input.envFile !== undefined ? input.envFile.trim() || undefined : existing?.envFile,
    cookiesFile: input.cookiesFile !== undefined ? input.cookiesFile.trim() || undefined : existing?.cookiesFile,
    useSharedSettings: input.useSharedSettings ?? existing?.useSharedSettings ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (existingIdx >= 0) {
    registry.profiles[existingIdx] = profile;
  } else {
    registry.profiles.push(profile);
  }
  if (input.setActive || !registry.activeProfileId) {
    registry.activeProfileId = profile.id;
  }
  await saveProfilesRegistry(rootDir, registry);
  return { registry, profile };
}

export async function deleteProfile(rootDir: string, profileId: string): Promise<ProfilesRegistry> {
  const registry = await loadProfilesRegistry(rootDir);
  const id = slugifyProfileId(profileId);
  registry.profiles = registry.profiles.filter((p) => p.id !== id);
  if (registry.activeProfileId === id) {
    registry.activeProfileId = registry.profiles[0]?.id;
  }
  await saveProfilesRegistry(rootDir, registry);
  return registry;
}

/**
 * Determine which directory stores the active `.moodle-archiver-settings.json`:
 * shared root dir when `profile.useSharedSettings` is true (default), or `profile.outDir` when overridden.
 */
export function resolveEffectiveSettingsDir(
  sharedRootDir: string,
  profile?: SiteProfile | null,
  fallbackOutDir?: string,
): string {
  if (!profile) {
    return fallbackOutDir ?? sharedRootDir;
  }
  return profile.useSharedSettings ? sharedRootDir : profile.outDir;
}

const SKIP_DETECTION_DIRS = new Set(['.obsidian', '.git', 'logs', 'node_modules']);

/**
 * Detect whether `coursesDir` currently holds a flat single-site archive directly at its root
 * (e.g. `courses/.moodle-archiver-manifest.json` or `courses/<Course>/_audit.json`)
 * rather than being separated into per-site parent folders (`courses/<site-slug>/...`).
 */
export async function detectFlatArchive(coursesDir: string): Promise<FlatArchiveDetection> {
  const resolved = path.resolve(coursesDir);
  const result: FlatArchiveDetection = {
    isFlat: false,
    courseFolders: [],
    hasManifest: false,
    hasRootIndex: false,
    hasObsidian: false,
    hasSettings: false,
  };

  let entries;
  try {
    entries = await fs.readdir(toLongFsPath(resolved), { withFileTypes: true });
  } catch {
    return result;
  }

  for (const ent of entries) {
    if (ent.isFile() && ent.name === MANIFEST_FILENAME) result.hasManifest = true;
    if (ent.isFile() && ent.name === ROOT_INDEX_FILENAME) result.hasRootIndex = true;
    if (ent.isFile() && ent.name === SETTINGS_FILENAME) result.hasSettings = true;
    if (ent.isDirectory() && ent.name === '.obsidian') result.hasObsidian = true;
  }
  if (!result.hasManifest) {
    result.hasManifest = await fs.access(getManifestPath(resolved)).then(() => true).catch(() => false);
  }
  if (!result.hasSettings) {
    result.hasSettings = await fs.access(getSettingsPath(resolved)).then(() => true).catch(() => false);
  }

  let manifestBaseUrl: string | undefined;
  const manifestCourseFolders = new Set<string>();
  if (result.hasManifest) {
    const manifest = await loadManifest(resolved, '');
    if (manifest.baseUrl) manifestBaseUrl = manifest.baseUrl;
    for (const entry of Object.values(manifest.entries)) {
      const top = entry.relativePath.split('/')[0];
      if (top) manifestCourseFolders.add(top);
    }
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || SKIP_DETECTION_DIRS.has(ent.name)) continue;
    const auditPath = toLongFsPath(path.join(resolved, ent.name, COURSE_AUDIT_FILENAME));
    const hasAudit = await fs.access(auditPath).then(() => true).catch(() => false);
    if (hasAudit || manifestCourseFolders.has(ent.name)) {
      result.courseFolders.push(ent.name);
      if (!manifestBaseUrl && hasAudit) {
        try {
          const raw = await fs.readFile(auditPath, 'utf8');
          const parsed = JSON.parse(raw) as { baseUrl?: string };
          if (parsed.baseUrl) manifestBaseUrl = parsed.baseUrl;
        } catch {
          // ignore
        }
      }
    }
  }

  result.courseFolders.sort((a, b) => a.localeCompare(b));
  result.baseUrl = manifestBaseUrl;
  result.isFlat = result.hasManifest || result.hasRootIndex || result.courseFolders.length > 0;
  return result;
}

const SITE_STATE_FILES_TO_MOVE = [
  ROOT_INDEX_FILENAME,
  MANIFEST_FILENAME,
  SITE_CACHE_FILENAME,
  REQUEST_HISTORY_FILENAME,
] as const;

/**
 * Auto-updater / migration system for multi-Moodle support (100% offline, 0 HTTP requests):
 * Moves a legacy flat `courses/` archive into a dedicated site subfolder (`courses/<site-slug>/`),
 * updates `savedPath` inside `.moodle-archiver-manifest.json`, preserves `.obsidian/` inside the
 * site vault, promotes `.moodle-archiver-settings.json` to the shared root settings file (if none
 * exists yet), and optionally registers the migrated site in `.moodle-archiver-profiles.json`.
 */
export async function migrateFlatCoursesToSiteFolder(
  coursesDir: string,
  options: {
    siteSlug?: string;
    label?: string;
    fallbackBaseUrl?: string;
    rootSettingsDir?: string;
    profilesRootDir?: string;
    envFile?: string;
    cookiesFile?: string;
  } = {},
): Promise<FlatMigrationResult> {
  const resolvedCourses = path.resolve(coursesDir);
  const detection = await detectFlatArchive(resolvedCourses);
  const effectiveBaseUrl = detection.baseUrl || options.fallbackBaseUrl || '';
  const siteSlug = slugifyProfileId(
    options.siteSlug?.trim() || deriveSiteSlugFromUrl(effectiveBaseUrl, 'primary-moodle'),
    'primary-moodle',
  );
  const targetOutDir = path.resolve(resolvedCourses, sanitizeSegment(siteSlug, { fallback: 'primary-moodle' }));

  if (!detection.isFlat) {
    return {
      migrated: false,
      siteSlug,
      targetOutDir,
      movedItems: [],
      promotedSharedSettings: false,
    };
  }

  if (!isPathInside(resolvedCourses, targetOutDir) || targetOutDir === resolvedCourses) {
    throw new Error(`Invalid site migration folder: ${siteSlug}`);
  }

  await fs.mkdir(toLongFsPath(targetOutDir), { recursive: true });
  const movedItems: string[] = [];

  // 1. Move each flat course folder into courses/<siteSlug>/<Course>.
  for (const folder of detection.courseFolders) {
    if (folder.toLowerCase() === path.basename(targetOutDir).toLowerCase()) continue;
    const fromAbs = toLongFsPath(path.join(resolvedCourses, folder));
    const toAbs = toLongFsPath(path.join(targetOutDir, folder));
    const destExists = await fs.access(toAbs).then(() => true).catch(() => false);
    if (!destExists) {
      await fs.rename(fromAbs, toAbs);
      movedItems.push(folder);
    }
  }

  // 2. Move site-level state files (Moodle Archive Index.md, .audits/, legacy manifest/cache/requests).
  const flatAuditsAbs = toLongFsPath(path.join(resolvedCourses, AUDITS_DIRNAME));
  const hasFlatAudits = await fs.access(flatAuditsAbs).then(() => true).catch(() => false);
  if (hasFlatAudits) {
    const targetAuditsAbs = toLongFsPath(path.join(targetOutDir, AUDITS_DIRNAME));
    const destExists = await fs.access(targetAuditsAbs).then(() => true).catch(() => false);
    if (!destExists) {
      await fs.rename(flatAuditsAbs, targetAuditsAbs);
      movedItems.push(AUDITS_DIRNAME);
    }
  }
  for (const fileName of SITE_STATE_FILES_TO_MOVE) {
    const fromAbs = toLongFsPath(path.join(resolvedCourses, fileName));
    const exists = await fs.access(fromAbs).then(() => true).catch(() => false);
    if (!exists) continue;
    const toAbs = toLongFsPath(path.join(targetOutDir, fileName));
    const destExists = await fs.access(toAbs).then(() => true).catch(() => false);
    if (!destExists) {
      await fs.rename(fromAbs, toAbs);
      movedItems.push(fileName);
    }
  }

  // 3. Move `.obsidian/` into the site subfolder so the user's strictly separate Obsidian vault stays intact.
  if (detection.hasObsidian) {
    const fromObs = toLongFsPath(path.join(resolvedCourses, '.obsidian'));
    const toObs = toLongFsPath(path.join(targetOutDir, '.obsidian'));
    const destExists = await fs.access(toObs).then(() => true).catch(() => false);
    if (!destExists) {
      await fs.rename(fromObs, toObs);
      movedItems.push('.obsidian');
    }
  }

  // 4. Promote legacy or `.audits/` settings.json to shared root settings (if root has none yet).
  let promotedSharedSettings = false;
  if (detection.hasSettings) {
    const flatLegacySettingsAbs = toLongFsPath(path.join(resolvedCourses, SETTINGS_FILENAME));
    const movedAuditsSettingsAbs = getSettingsPath(targetOutDir);
    const hasLegacyFlat = await fs.access(flatLegacySettingsAbs).then(() => true).catch(() => false);
    const sourceSettingsAbs = hasLegacyFlat ? flatLegacySettingsAbs : movedAuditsSettingsAbs;
    const hasSource = hasLegacyFlat || (await fs.access(sourceSettingsAbs).then(() => true).catch(() => false));
    if (hasSource && options.rootSettingsDir) {
      const sharedSettingsAbs = getSettingsPath(path.resolve(options.rootSettingsDir));
      const sharedExists = await fs.access(sharedSettingsAbs).then(() => true).catch(() => false);
      if (!sharedExists) {
        await fs.mkdir(path.dirname(sharedSettingsAbs), { recursive: true });
        await fs.copyFile(sourceSettingsAbs, sharedSettingsAbs);
        promotedSharedSettings = true;
      }
    }
    if (hasLegacyFlat) {
      const siteSettingsExists = await fs.access(movedAuditsSettingsAbs).then(() => true).catch(() => false);
      if (!siteSettingsExists) {
        await fs.mkdir(path.dirname(movedAuditsSettingsAbs), { recursive: true });
        await fs.rename(flatLegacySettingsAbs, movedAuditsSettingsAbs);
        movedItems.push(SETTINGS_FILENAME);
      }
    }
  }

  // 5. Rewrite `savedPath` inside the migrated manifest so incremental re-syncs find every file with 0 re-downloads.
  const migratedManifestPath = getManifestPath(targetOutDir);
  const legacyMigratedManifestPath = toLongFsPath(path.join(targetOutDir, MANIFEST_FILENAME));
  const hasMigratedManifest =
    (await fs.access(migratedManifestPath).then(() => true).catch(() => false)) ||
    (await fs.access(legacyMigratedManifestPath).then(() => true).catch(() => false));
  if (hasMigratedManifest) {
    const manifest = await loadManifest(targetOutDir, effectiveBaseUrl);
    for (const entry of Object.values(manifest.entries)) {
      entry.savedPath = path.resolve(targetOutDir, ...entry.relativePath.split('/'));
    }
    await saveManifest(targetOutDir, manifest);
  }

  // 6. Optionally register the migrated site as a profile in `.moodle-archiver-profiles.json`.
  let profile: SiteProfile | undefined;
  if (options.profilesRootDir) {
    const upserted = await upsertProfile(
      options.profilesRootDir,
      {
        id: siteSlug,
        label: options.label?.trim() || siteSlug,
        baseUrl: effectiveBaseUrl,
        outDir: targetOutDir,
        envFile: options.envFile,
        cookiesFile: options.cookiesFile,
        useSharedSettings: true,
        setActive: true,
      },
      resolvedCourses,
    );
    profile = upserted.profile;
  }

  return {
    migrated: movedItems.length > 0,
    siteSlug,
    targetOutDir,
    movedItems,
    promotedSharedSettings,
    profile,
  };
}
