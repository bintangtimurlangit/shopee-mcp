import {
  captureAll,
  captureJson,
  isLoggedIn,
  waitForCollected,
  BASE_URL,
} from '../browser/session.js';
import type { CaptureOptions, CollectOptions, CollectedResponse } from '../browser/session.js';

type CaptureFn = (pageUrl: string, opts: CaptureOptions) => Promise<unknown>;
type LoginCheckFn = () => Promise<boolean>;

/** Shopee's anti-bot/anti-fraud rejection. */
const ANTIBOT_ERROR = 90309999;

export class ShopeeAPIError extends Error {
  override name = 'ShopeeAPIError';
}

/** Thrown when the session is signed out, so nothing behind the login can be read. */
export class ShopeeAuthRequiredError extends ShopeeAPIError {
  override name = 'ShopeeAuthRequiredError';
  constructor() {
    super(
      'Shopee needs a signed-in session. Call the `login` tool (or run ' +
        '`npx -y @bintangtimurlangit/shopee-mcp login`) to sign in, then retry.',
    );
  }
}

// ─── Backing off ──────────────────────────────────────────────────────────────
//
// Once the anti-bot gate has fired, every further page load is another strike
// against the same account and IP. So stop calling for a while instead of
// letting a client retry its way into a longer block.

const COOLDOWN_MS = cooldownMsFrom(process.env.SHOPEE_ANTIBOT_COOLDOWN_MS);
// A silently dropped request looks like a timeout; this many in a row is a block.
const TIMEOUTS_BEFORE_COOLDOWN = 3;
let cooldownUntil = 0;
let timeoutsInARow = 0;

/** SHOPEE_ANTIBOT_COOLDOWN_MS: unset or invalid means 3 minutes, 0 disables the pause. */
export function cooldownMsFrom(raw: string | undefined): number {
  const ms = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : 3 * 60 * 1000;
}

function startCooldown(): void {
  timeoutsInARow = 0;
  cooldownUntil = Date.now() + COOLDOWN_MS;
}

// Addressed to the person, not the agent: only they can solve a captcha, and an
// agent told to "call login" does so at once without anything being solved.
const SOLVE_CAPTCHA_HINT =
  'Ask the user to solve it in the browser window this server opened. When they say it is done, ' +
  '`login` checks that Shopee loads again and ends the pause.';

/** End the pause. For callers that have seen Shopee load a page since it started. */
export function resetCooldown(): void {
  timeoutsInARow = 0;
  cooldownUntil = 0;
}

/** Refuse to load another Shopee page while a cooldown is running. */
export function assertNotCoolingDown(): void {
  const left = cooldownUntil - Date.now();
  if (left <= 0) return;
  const at = new Date(cooldownUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  throw new ShopeeAPIError(
    `Paused after Shopee's anti-bot check fired. Retrying now would only make the block last longer. ` +
      `Try again in ${Math.ceil(left / 60000)} min (after ${at}). If Shopee is showing a captcha: ` +
      SOLVE_CAPTCHA_HINT,
  );
}

// One Shopee call at a time, its verdict included. The page lock alone is not
// enough: it frees the page as soon as a response is read, so the next queued
// call would start loading before this one has been recognised as blocked.
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = turn.then(fn, fn);
  turn = run.catch(() => {});
  return run;
}

// Account writes get a little air between them: a burst of adds, likes and
// claims a second apart is not something a person does.
let nextWriteAt = 0;

/** Wait until this write's turn, `minMs` plus up to `jitterMs` after the previous one's. */
export async function spaceWrites(minMs = 2000, jitterMs = 2000): Promise<void> {
  const wait = nextWriteAt - Date.now();
  // Reserved before waiting, so overlapping calls queue up rather than share a slot.
  nextWriteAt = Math.max(Date.now(), nextWriteAt) + minMs + Math.random() * jitterMs;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

/** Throw if a Shopee JSON envelope (`{error, error_msg}`) reports a failure. */
export async function checkShopeeJson(
  json: unknown,
  apiMatch: string,
  checkLogin: LoginCheckFn = isLoggedIn,
): Promise<void> {
  const { error, error_msg } = (json ?? {}) as { error?: number | null; error_msg?: string };
  if (!error) return;
  if (error === ANTIBOT_ERROR) {
    // Signed out, the gate wants a login. Signed in, it wants a captcha solved,
    // and telling that user to "log in" sends them in a circle.
    if (!(await checkLogin())) throw new ShopeeAuthRequiredError();
    startCooldown();
    throw new ShopeeAPIError(
      `Shopee's anti-bot check wants a captcha solved (error ${ANTIBOT_ERROR}, ${apiMatch}). ` +
        SOLVE_CAPTCHA_HINT,
    );
  }
  throw new ShopeeAPIError(
    `Shopee API error ${error}${error_msg ? `: ${error_msg}` : ''} for ${apiMatch}`,
  );
}

export interface ShopeeCaptureOptions {
  /** Budget for one page load (ms). */
  timeoutMs?: number;
  /** Injectable for tests; defaults to the real browser capture. */
  capture?: CaptureFn;
  /** Injectable for tests, and for the reads Shopee serves anonymously. */
  checkLogin?: LoginCheckFn;
}

// A timed-out first attempt has already used 60s, the limit most MCP clients
// default to, so the retry only helps clients with a longer one. Cap the whole
// call rather than let two full attempts run to 120s.
const TOTAL_BUDGET_MS = 100000;
const MIN_RETRY_MS = 20000;

/**
 * Load a Shopee page and capture the JSON that its own app fetches from
 * `/api/v4/*` — the only way to obtain data past the per-request anti-fraud
 * signature (a hand-rolled fetch lacks the af-ac-enc-dat / x-sap-sec headers).
 *
 * @param pageUrl   the Shopee page to load (its app fires the API call)
 * @param apiMatch  substring identifying the target /api/v4 response
 */
export async function shopeeCapture<T>(
  pageUrl: string,
  apiMatch: string,
  { timeoutMs = 60000, capture = captureJson, checkLogin = isLoggedIn }: ShopeeCaptureOptions = {},
): Promise<T> {
  // Cheap cookie check before spending the capture budget. Without it a signed-out
  // user waits for a full timeout only to be told to log in — long enough that MCP
  // clients abandon the request first and show their own "request timed out".
  assertNotCoolingDown();
  if (!(await checkLogin())) throw new ShopeeAuthRequiredError();

  return inTurn(async () => {
    // Again now that it is this call's turn: one ahead of it may have been blocked.
    assertNotCoolingDown();
    const deadline = Date.now() + TOTAL_BUDGET_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        const json = (await capture(pageUrl, {
          apiMatch,
          timeoutMs: Math.min(timeoutMs, deadline - Date.now()),
        })) as T;
        await checkShopeeJson(json, apiMatch, checkLogin);
        timeoutsInARow = 0;
        return json;
      } catch (e) {
        if (e instanceof ShopeeAPIError) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (!/timeout/i.test(msg)) {
          throw new ShopeeAPIError(`Browser error loading ${apiMatch}: ${msg}`);
        }
        // A timeout usually means the anti-bot gate silently dropped the request, but a
        // slow page load or transient network blip looks identical. Retry once before
        // reporting "not logged in" so we don't misdiagnose a one-off hiccup — unless
        // the session lapsed mid-request, in which case retrying only burns the budget.
        const canRetry = attempt === 1 && deadline - Date.now() >= MIN_RETRY_MS;
        if (!(await checkLogin())) throw new ShopeeAuthRequiredError();
        if (!canRetry) {
          if (++timeoutsInARow >= TIMEOUTS_BEFORE_COOLDOWN) startCooldown();
          throw new ShopeeAuthRequiredError();
        }
      }
    }
  });
}

/**
 * captureAll for tools that drive the page: fails fast when signed out, and
 * reports an anti-bot rejection in anything collected instead of letting the
 * caller mistake a blocked response for an empty one. Resolves to what
 * `interact` returned.
 */
export async function shopeeCaptureAll<T>(pageUrl: string, opts: CollectOptions<T>): Promise<T> {
  assertNotCoolingDown();
  await requireLogin();
  const refuseBlocked = async (collected: CollectedResponse[]): Promise<void> => {
    for (const c of collected) {
      if ((c.json as { error?: unknown } | null)?.error === ANTIBOT_ERROR) {
        await checkShopeeJson(c.json, opts.apiMatches.find((m) => c.url.includes(m)) ?? c.url);
      }
    }
  };
  return inTurn(async () => {
    assertNotCoolingDown();
    const { value, collected } = await captureAll(pageUrl, {
      ...opts,
      interact: async (page, got) => {
        try {
          return await opts.interact(page, got);
        } catch (e) {
          // A block explains the failure better than whatever it made go missing.
          await refuseBlocked(got);
          throw e;
        }
      },
    });
    await refuseBlocked(collected);
    return value;
  });
}

/**
 * The first collected response that `match` picks (a URL substring, or a test),
 * error-checked like shopeeCapture's. Waits up to `timeoutMs` for it. If the
 * page never fired it, throws `orThrow` when given and resolves to undefined
 * otherwise.
 */
export async function collectedJson<T>(
  collected: CollectedResponse[],
  match: string | ((c: CollectedResponse) => boolean),
  opts: { timeoutMs?: number; orThrow: Error },
): Promise<T>;
export async function collectedJson<T>(
  collected: CollectedResponse[],
  match: string | ((c: CollectedResponse) => boolean),
  opts?: { timeoutMs?: number },
): Promise<T | undefined>;
export async function collectedJson<T>(
  collected: CollectedResponse[],
  match: string | ((c: CollectedResponse) => boolean),
  { timeoutMs = 0, orThrow }: { timeoutMs?: number; orThrow?: Error } = {},
): Promise<T | undefined> {
  const picks = typeof match === 'string' ? (c: CollectedResponse) => c.url.includes(match) : match;
  await waitForCollected(collected, (c) => c.some(picks), timeoutMs);
  const hit = collected.find(picks);
  if (!hit) {
    if (orThrow) throw orThrow;
    return undefined;
  }
  await checkShopeeJson(hit.json, typeof match === 'string' ? match : new URL(hit.url).pathname);
  return hit.json as T;
}

/**
 * End the anti-bot pause if Shopee serves a page again. Loads the home page and
 * reads the category tree it fetches: a clean answer ends the pause, a blocked
 * or missing one leaves it running. With no pause it loads nothing.
 */
export function endCooldownIfClear(capture: CaptureFn = captureJson): Promise<boolean> {
  return inTurn(async () => {
    if (cooldownUntil <= Date.now()) return true;
    const apiMatch = 'pages/get_category_tree';
    const json = await capture(shopeeUrl('/'), { apiMatch, timeoutMs: 30000 }).catch(() => null);
    if (!json || (json as { error?: number | null }).error) return false;
    resetCooldown();
    return true;
  });
}

/** Build an absolute Shopee URL from a path. */
export function shopeeUrl(pathAndQuery: string): string {
  return `${BASE_URL}${pathAndQuery.startsWith('/') ? '' : '/'}${pathAndQuery}`;
}

/** Fail fast when signed out. */
export async function requireLogin(checkLogin: LoginCheckFn = isLoggedIn): Promise<void> {
  if (!(await checkLogin())) throw new ShopeeAuthRequiredError();
}
