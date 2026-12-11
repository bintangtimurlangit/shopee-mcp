import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { endCooldownIfClear, resetCooldown } from '../api/client.js';
import {
  hasContext,
  isLoggedIn,
  withPage,
  DOMAIN,
  BASE_URL,
  PROFILE_DIR,
} from '../browser/session.js';
import { accountToolsSetting, setLoggedIn } from '../account-mode.js';
import { profileInUseMessage, profileLockHolder } from '../profile-lock.js';
import type { LockHolder } from '../profile-lock.js';
import { tool } from './shared.js';

/**
 * When the browser can't start because another process holds the profile, say
 * so plainly instead of surfacing Chromium's launch error. Only a failed launch
 * is explained this way: once our own browser is up it holds the profile itself,
 * and any other error would be blamed on that.
 */
export async function explainProfileInUse(
  fn: () => Promise<string>,
  browserUp: () => boolean = hasContext,
  lockHolder: () => LockHolder | null = () => profileLockHolder(PROFILE_DIR),
): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    const holder = browserUp() ? null : lockHolder();
    if (holder) return `🔒 ${profileInUseMessage(PROFILE_DIR, holder)}`;
    throw err;
  }
}

/**
 * Call `check` every `intervalMs` until it returns true, `timeoutMs` passes, or
 * `signal` aborts. Resolves to whether `check` succeeded.
 */
export async function pollUntil(
  check: () => Promise<boolean>,
  opts: {
    timeoutMs: number;
    intervalMs?: number;
    signal?: AbortSignal;
    onTick?: (elapsedMs: number) => void;
  },
): Promise<boolean> {
  const start = Date.now();
  const interval = opts.intervalMs ?? 2000;
  while (!opts.signal?.aborted) {
    if (await check()) return true;
    const elapsed = Date.now() - start;
    if (elapsed + interval > opts.timeoutMs) return false;
    opts.onTick?.(elapsed);
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

const NOT_LOGGED_IN_HINT =
  "Call the `login` tool: it opens Shopee's sign-in page in the browser window this server " +
  'already has open and waits while the user signs in. (Or quit the MCP client and run ' +
  '`npx -y @bintangtimurlangit/shopee-mcp login` in a terminal.)';

function modeText(): string {
  return accountToolsSetting() === 'off'
    ? 'Account tools are turned off (SHOPEE_ACCOUNT_TOOLS=off), so the server is read-only.'
    : 'Experimental account tools (orders, vouchers, coins, notifications, cart, likes, follows) are enabled.';
}

export function registerStatusTools(server: McpServer): void {
  tool(
    server,
    'check_login_status',
    {
      description:
        'Check whether the saved browser session is signed in to Shopee. It reads the session cookie and loads ' +
        'no Shopee page, so it is the quickest way to confirm setup. If it reports signed out, call `login`.',
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    () =>
      explainProfileInUse(async () => {
        const loggedIn = await isLoggedIn();
        setLoggedIn(loggedIn);
        return loggedIn
          ? `✅ Logged in to ${DOMAIN}. All discovery tools are ready.\n${modeText()}`
          : `🔒 Not logged in to ${DOMAIN}. The server is read-only and the account tools are hidden.\n\n${NOT_LOGGED_IN_HINT}`;
      }),
  );

  // A separate tool rather than an option on check_login_status: this one drives
  // the browser and waits on the user, so it can't share that tool's read-only hint.
  tool(
    server,
    'login',
    {
      description:
        `Sign in to ${DOMAIN}. Opens Shopee's login page in the browser window this server ` +
        'already has open, then waits while the user signs in there (password, OTP, captcha). ' +
        'Before calling, tell the user to switch to that browser window. ' +
        'Returns as soon as the login is detected, and turns on the account tools. ' +
        'If already logged in, it returns at once. After the user has solved a captcha, call it to ' +
        'check that Shopee loads again, which ends the anti-bot pause.',
      inputSchema: {
        timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(1800)
          .default(300)
          .describe('How long to wait for the user to finish signing in (default 300).'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ timeout_seconds }, extra) =>
      explainProfileInUse(async () => {
        if (await isLoggedIn()) {
          setLoggedIn(true);
          // Signed in already, so this may be a call after a captcha. Being
          // signed in proves nothing about the block: the pause ends only if
          // Shopee serves a page again.
          const clear = await endCooldownIfClear();
          return (
            `✅ Already logged in to ${DOMAIN}.\n${modeText()}` +
            (clear
              ? ''
              : "\n⚠️ Shopee's anti-bot check is still blocking this session, so calls stay paused. " +
                'Ask the user to solve the captcha in the browser window, then call login again.')
          );
        }
        if (process.env.SHOPEE_HEADLESS === 'true') {
          return (
            '🔒 The browser runs headless (SHOPEE_HEADLESS=true), so there is no window to sign in with. ' +
            'Quit the MCP client and run `npx -y @bintangtimurlangit/shopee-mcp login` in a terminal.'
          );
        }

        // Progress notifications keep clients that honour them from timing out
        // while the user types a password or waits for an OTP.
        const token = extra._meta?.progressToken;
        const onTick =
          token === undefined
            ? undefined
            : (elapsedMs: number) =>
                void extra
                  .sendNotification({
                    method: 'notifications/progress',
                    params: {
                      progressToken: token,
                      progress: Math.round(elapsedMs / 1000),
                      total: timeout_seconds,
                      message: 'Waiting for the user to sign in in the browser window',
                    },
                  })
                  .catch(() => {});

        // Hold the page for the whole wait so no other tool navigates away
        // from the login form mid-sign-in. It also counts as browser activity,
        // so the idle close waits out the sign-in and restarts its countdown
        // after; getContext(false) would pin the window open for good instead.
        const ok = await withPage(async (page) => {
          await page.goto(`${BASE_URL}/buyer/login`, {
            waitUntil: 'domcontentloaded',
            timeout: 60000,
          });
          await page.bringToFront();
          return pollUntil(isLoggedIn, {
            timeoutMs: timeout_seconds * 1000,
            signal: extra.signal,
            onTick,
          });
        });

        // The sign-in page loaded and the user got through it.
        if (ok) resetCooldown();
        setLoggedIn(ok);
        return ok
          ? `✅ Logged in to ${DOMAIN}. The session is saved for next time.\n${modeText()}`
          : `⏳ Not signed in yet after ${timeout_seconds}s. Shopee's login page is still open ` +
              'in the browser window. Once the user finishes there, call check_login_status ' +
              '(or call login again to keep waiting).';
      }),
  );
}
