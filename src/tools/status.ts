import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isLoggedIn, withPage, DOMAIN, BASE_URL, PROFILE_DIR } from '../browser/session.js';
import { withErrorHandling } from '../utils/errors.js';
import { accountToolsSetting, setLoggedIn } from '../account-mode.js';
import { profileInUseMessage, profileLockHolder } from '../profile-lock.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }> };

function text(t: string): ToolResult {
  return { content: [{ type: 'text', text: t }] };
}

/**
 * When the browser can't start because another process holds the profile, say
 * so plainly instead of surfacing Chromium's launch error.
 */
async function explainProfileInUse(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    const holder = profileLockHolder(PROFILE_DIR);
    if (holder) return text(`🔒 ${profileInUseMessage(PROFILE_DIR, holder)}`);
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
    ? 'Account tools are turned off (SHOPEE_ACCOUNT_TOOLS=off) — read-only mode.'
    : 'Experimental account tools (orders, vouchers, coins, notifications, cart, likes, follows) are enabled.';
}

export function registerStatusTools(server: McpServer): void {
  server.tool(
    'check_login_status',
    'Check whether the saved browser session is logged into Shopee. ' +
      'Useful to verify setup before calling search_products / get_product_detail, ' +
      'since those fail slowly (a full page load) when the session is signed out.',
    {},
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async () =>
      withErrorHandling(() =>
        explainProfileInUse(async () => {
          const loggedIn = await isLoggedIn();
          setLoggedIn(loggedIn);
          return text(
            loggedIn
              ? `✅ Logged in to ${DOMAIN}. All discovery tools are ready.\n${modeText()}`
              : `🔒 Not logged in to ${DOMAIN} — read-only mode, account tools hidden.\n\n${NOT_LOGGED_IN_HINT}`,
          );
        }),
      ),
  );

  // A separate tool rather than an option on check_login_status: this one drives
  // the browser and waits on the user, so it can't share that tool's read-only hint.
  server.tool(
    'login',
    `Sign in to ${DOMAIN}. Opens Shopee's login page in the browser window this server ` +
      'already has open, then waits while the user signs in there (password, OTP, captcha). ' +
      'Before calling, tell the user to switch to that browser window. ' +
      'Returns as soon as the login is detected, and turns on the account tools. ' +
      'Does nothing if already logged in.',
    {
      timeout_seconds: z
        .number()
        .int()
        .min(10)
        .max(1800)
        .default(300)
        .describe('How long to wait for the user to finish signing in (default 300).'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async ({ timeout_seconds }, extra) =>
      withErrorHandling(() =>
        explainProfileInUse(async () => {
          if (await isLoggedIn()) {
            setLoggedIn(true);
            return text(`✅ Already logged in to ${DOMAIN}.\n${modeText()}`);
          }
          if (process.env.SHOPEE_HEADLESS === 'true') {
            return text(
              '🔒 The browser runs headless (SHOPEE_HEADLESS=true), so there is no window to sign in with. ' +
                'Quit the MCP client and run `npx -y @bintangtimurlangit/shopee-mcp login` in a terminal.',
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
          // from the login form mid-sign-in.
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

          setLoggedIn(ok);
          return text(
            ok
              ? `✅ Logged in to ${DOMAIN}. The session is saved for next time.\n${modeText()}`
              : `⏳ Not signed in yet after ${timeout_seconds}s. Shopee's login page is still open ` +
                  'in the browser window. Once the user finishes there, call check_login_status ' +
                  '(or call login again to keep waiting).',
          );
        }),
      ),
  );
}
