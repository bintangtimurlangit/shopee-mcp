/**
 * `shopee-mcp doctor`: check each thing a first run needs and print a fix for
 * whatever is missing. Everything except the opt-in login check is read-only and
 * never opens the browser.
 */
import fs from 'node:fs';
import { binaryInfo } from 'cloakbrowser';
import { PROFILE_DIR, getContext, isLoggedIn, closeContext } from './browser/session.js';
import { profileInUseMessage, profileLockHolder } from './profile-lock.js';
import { listBuilds, megabytes, type CachedBuild } from './browser-cache.js';

export type Status = 'ok' | 'warn' | 'fail' | 'skip';

export interface Check {
  label: string;
  status: Status;
  detail: string;
  fix?: string;
}

const MARK: Record<Status, string> = { ok: '✓', warn: '!', fail: '✗', skip: '-' };

/** `range` is package.json's engines.node, e.g. ">=18.0.0". Only the major matters. */
export function nodeCheck(version: string, range: string): Check {
  const min = Number(/\d+/.exec(range)?.[0] ?? 0);
  const major = Number(version.replace(/^v/, '').split('.')[0]);
  return major >= min
    ? { label: 'Node.js', status: 'ok', detail: `v${version} (needs ${range})` }
    : {
        label: 'Node.js',
        status: 'fail',
        detail: `v${version} is too old (needs ${range})`,
        fix: `Install Node.js ${min} or newer from https://nodejs.org`,
      };
}

/** The browser runs headed, so Linux needs an X or Wayland display. */
export function displayCheck(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Check {
  const label = 'Display';
  if (env.SHOPEE_HEADLESS === 'true') return { label, status: 'skip', detail: 'headless mode' };
  if (platform !== 'linux') return { label, status: 'ok', detail: `not needed on ${platform}` };
  const display = env.DISPLAY || env.WAYLAND_DISPLAY;
  return display
    ? { label, status: 'ok', detail: display }
    : {
        label,
        status: 'fail',
        detail: 'no DISPLAY or WAYLAND_DISPLAY set; the browser window has nowhere to open',
        fix: 'Run from a desktop session, or wrap the command in a virtual display: `xvfb-run -a npx -y @bintangtimurlangit/shopee-mcp`',
      };
}

function binaryCheck(): Check {
  const label = 'CloakBrowser';
  const override = process.env.CLOAKBROWSER_BINARY_PATH;
  if (override) {
    return fs.existsSync(override)
      ? { label, status: 'ok', detail: `CLOAKBROWSER_BINARY_PATH ${override}` }
      : {
          label,
          status: 'fail',
          detail: `CLOAKBROWSER_BINARY_PATH points at a missing file: ${override}`,
          fix: 'Fix or unset CLOAKBROWSER_BINARY_PATH',
        };
  }
  const info = binaryInfo();
  return info.installed
    ? { label, status: 'ok', detail: `${info.version} at ${info.binaryPath}` }
    : {
        label,
        status: 'fail',
        detail: 'browser not downloaded yet',
        fix: 'Run `npx -y @bintangtimurlangit/shopee-mcp install` (otherwise the first tool call downloads it and may time out)',
      };
}

/** One line per cached Chromium build, flagging the current one and any to prune. */
export function cacheCheck(builds: CachedBuild[]): Check {
  const label = 'Browser cache';
  if (builds.length === 0) return { label, status: 'skip', detail: 'empty' };
  const lines = builds.map(
    (b) =>
      `${b.name}  ${megabytes(b.bytes)}${b.current ? '  (current)' : b.stale ? '  (unused)' : ''}`,
  );
  const stale = builds.filter((b) => b.stale);
  if (stale.length === 0) return { label, status: 'ok', detail: lines.join('\n') };
  const freed = megabytes(stale.reduce((sum, b) => sum + b.bytes, 0));
  return {
    label,
    status: 'warn',
    detail: lines.join('\n'),
    fix: `Run \`npx -y @bintangtimurlangit/shopee-mcp install --prune\` to delete the unused builds and free ${freed}`,
  };
}

function profileChecks(): Check[] {
  if (!fs.existsSync(PROFILE_DIR)) {
    return [
      {
        label: 'Profile',
        status: 'warn',
        detail: `${PROFILE_DIR} does not exist yet`,
        fix: 'It is created when you first sign in: ask your agent to call the `login` tool, or run `npx -y @bintangtimurlangit/shopee-mcp login`',
      },
    ];
  }
  const holder = profileLockHolder(PROFILE_DIR);
  return [
    { label: 'Profile', status: 'ok', detail: PROFILE_DIR },
    holder
      ? {
          label: 'Profile lock',
          // Normal while an MCP client runs the server; only the terminal login
          // and `doctor --login` need it free.
          status: 'warn',
          detail: `in use by pid ${holder.pid}`,
          fix: profileInUseMessage(PROFILE_DIR, holder),
        }
      : { label: 'Profile lock', status: 'ok', detail: 'not in use' },
  ];
}

async function loginCheck(enabled: boolean, earlier: Check[]): Promise<Check> {
  const label = 'Shopee login';
  if (!enabled) {
    return {
      label,
      status: 'skip',
      detail: 'run `shopee-mcp doctor --login` to check (opens the browser headless for a moment)',
    };
  }
  const blocker = earlier.find((c) => c.status === 'fail');
  if (blocker) return { label, status: 'skip', detail: `needs ${blocker.label} fixed first` };
  if (profileLockHolder(PROFILE_DIR)) {
    return { label, status: 'skip', detail: 'the profile is in use by another process' };
  }
  try {
    // Headless is fine here: this only reads the saved cookies, never loads Shopee.
    await getContext(true);
    return (await isLoggedIn())
      ? { label, status: 'ok', detail: 'signed in' }
      : {
          label,
          status: 'fail',
          detail: 'not signed in',
          fix: 'Ask your agent to call the `login` tool, or run `npx -y @bintangtimurlangit/shopee-mcp login`',
        };
  } finally {
    await closeContext().catch(() => {});
  }
}

export function formatReport(checks: Check[]): string {
  const width = Math.max(...checks.map((c) => c.label.length));
  const lines = checks.flatMap((c) => {
    const [first, ...more] = c.detail.split('\n');
    return [
      `${MARK[c.status]} ${c.label.padEnd(width)}  ${first}`,
      ...more.map((l) => `  ${' '.repeat(width)}  ${l}`),
      ...(c.fix ?? '')
        .split('\n')
        .filter(Boolean)
        .map((l) => `    ${l}`),
    ];
  });
  const failed = checks.filter((c) => c.status === 'fail').length;
  lines.push('', failed ? `${failed} problem(s) found.` : 'No problems found.');
  return lines.join('\n');
}

/** Run every check, print the report, and return the process exit code. */
export async function runDoctor(opts: { nodeRange: string; checkLogin: boolean }): Promise<number> {
  const checks = [
    nodeCheck(process.versions.node, opts.nodeRange),
    binaryCheck(),
    cacheCheck(listBuilds()),
    displayCheck(process.platform, process.env),
    ...profileChecks(),
  ];
  checks.push(await loginCheck(opts.checkLogin, checks));
  console.log(formatReport(checks));
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}
