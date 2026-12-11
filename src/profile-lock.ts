/**
 * Chromium allows one process per profile. It marks a profile in use with a
 * `SingletonLock` symlink whose target is "<hostname>-<pid>". Reading it tells
 * us who holds the profile before a launch fails with Chromium's own error.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface LockHolder {
  host: string;
  pid: number;
}

/** Parse a SingletonLock target ("<hostname>-<pid>"; the hostname may contain dashes). */
export function parseLockTarget(target: string): LockHolder | null {
  const i = target.lastIndexOf('-');
  const pid = Number(target.slice(i + 1));
  if (i <= 0 || !Number.isInteger(pid) || pid <= 0) return null;
  return { host: target.slice(0, i), pid };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The live process on this machine holding `profileDir`, or null if it's free.
 * A lock left behind by a crash (dead pid) counts as free: Chromium takes it over.
 */
// ponytail: POSIX only. Windows Chromium locks an open `lockfile` that can't name
// its holder, so this returns null there and the raw launch error shows instead.
export function profileLockHolder(profileDir: string): LockHolder | null {
  let target: string;
  try {
    target = fs.readlinkSync(path.join(profileDir, 'SingletonLock'));
  } catch {
    return null;
  }
  const holder = parseLockTarget(target);
  return holder && holder.host === os.hostname() && isAlive(holder.pid) ? holder : null;
}

export function profileInUseMessage(profileDir: string, holder: LockHolder): string {
  return (
    `The Shopee browser profile is already in use by another process (pid ${holder.pid}):\n` +
    `  ${profileDir}\n` +
    'Only one process can use it at a time. It is usually shopee-mcp running inside an MCP client.\n' +
    'Either sign in from that client (ask your agent to call the `login` tool), ' +
    'or quit the client and try again.'
  );
}
