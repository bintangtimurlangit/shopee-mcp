/**
 * CloakBrowser keeps each Chromium build it downloads (~350 MB unpacked) in its
 * cache as `chromium-<version>[-pro]`, and a wrapper upgrade fetches a new build
 * without removing the old one. This lists the builds and prunes the ones the
 * installed cloakbrowser no longer uses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { binaryInfo } from 'cloakbrowser';
import type { LockHolder } from './profile-lock.js';

export interface CachedBuild {
  name: string;
  bytes: number;
  /** The build the installed cloakbrowser launches. */
  current: boolean;
  /** Safe to delete: another build is current. */
  stale: boolean;
}

/** Mirrors cloakbrowser's getCacheDir(), which the package doesn't export. */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLOAKBROWSER_CACHE_DIR || path.join(os.homedir(), '.cloakbrowser');
}

/**
 * A finished build's folder. Anything else that starts with `chromium-` is not
 * ours to delete: `chromium-<version>.partial-<uuid>` is a download another
 * process is still writing, and `chromium-1140` is Playwright's own browser
 * when CLOAKBROWSER_CACHE_DIR points at a shared folder.
 */
const BUILD = /^chromium-\d+(\.\d+)+(-pro)?$/;

/**
 * Cache entries that are Chromium builds other than `currentDir` (the build the
 * installed cloakbrowser launches). With no current build nothing counts as
 * stale, so a prune can never leave the user with no browser at all.
 */
export function staleBuilds(entries: string[], currentDir: string | null | undefined): string[] {
  if (!currentDir) return [];
  const current = path.basename(currentDir);
  return entries.filter((e) => BUILD.test(e) && e !== current);
}

function sizeOf(p: string): number {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, e) => sum + sizeOf(path.join(p, e)), 0);
}

export function listBuilds(): CachedBuild[] {
  const root = cacheRoot();
  if (!fs.existsSync(root)) return [];
  const info = binaryInfo();
  const currentDir = info.installed ? info.cacheDir : null;
  const entries = fs.readdirSync(root).filter((e) => BUILD.test(e));
  const stale = new Set(staleBuilds(entries, currentDir));
  return entries.map((name) => ({
    name,
    bytes: sizeOf(path.join(root, name)),
    current: !!currentDir && name === path.basename(currentDir),
    stale: stale.has(name),
  }));
}

/**
 * Delete every build except the current one. Returns what was removed.
 * `inUse` is whoever holds the browser profile: a running browser may have been
 * launched from a build that has since stopped being the current one, so
 * nothing is deleted while one runs.
 */
export function pruneBuilds(inUse: LockHolder | null): CachedBuild[] {
  if (inUse) {
    throw new Error(
      `a browser is running on the Shopee profile (pid ${inUse.pid}) and may be using one of these builds. ` +
        'Quit your MCP client, then run this again. Nothing was deleted.',
    );
  }
  const removed = listBuilds().filter((b) => b.stale);
  for (const b of removed)
    fs.rmSync(path.join(cacheRoot(), b.name), { recursive: true, force: true });
  return removed;
}

export function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}
