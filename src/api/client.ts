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
    super('Shopee needs a signed-in session. Run `npm run login` once, then retry.');
  }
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
    throw new ShopeeAPIError(
      `Shopee's anti-bot check wants a captcha solved (error ${ANTIBOT_ERROR}, ${apiMatch}). ` +
        'Run `npm run login`, complete the verification in the browser window, then retry.',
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
  if (!(await checkLogin())) throw new ShopeeAuthRequiredError();

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      const json = (await capture(pageUrl, {
        apiMatch,
        timeoutMs: Math.min(timeoutMs, deadline - Date.now()),
      })) as T;
      await checkShopeeJson(json, apiMatch, checkLogin);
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
      if (!canRetry || !(await checkLogin())) throw new ShopeeAuthRequiredError();
    }
  }
}

/**
 * captureAll for tools that drive the page: fails fast when signed out, and
 * reports an anti-bot rejection in anything collected instead of letting the
 * caller mistake a blocked response for an empty one.
 */
export async function shopeeCaptureAll(
  pageUrl: string,
  opts: CollectOptions,
): Promise<CollectedResponse[]> {
  await requireLogin();
  const collected = await captureAll(pageUrl, opts);
  for (const c of collected) {
    if ((c.json as { error?: unknown } | null)?.error === ANTIBOT_ERROR) {
      await checkShopeeJson(c.json, opts.apiMatches.find((m) => c.url.includes(m)) ?? c.url);
    }
  }
  return collected;
}

/**
 * The first collected response for `apiMatch`, error-checked like shopeeCapture's.
 * Waits up to `timeoutMs` for it; undefined if the page never fired it.
 */
export async function collectedJson<T>(
  collected: CollectedResponse[],
  apiMatch: string,
  timeoutMs = 0,
): Promise<T | undefined> {
  const find = (): CollectedResponse | undefined => collected.find((c) => c.url.includes(apiMatch));
  await waitForCollected(collected, () => !!find(), timeoutMs);
  const hit = find();
  if (hit) await checkShopeeJson(hit.json, apiMatch);
  return hit?.json as T | undefined;
}

/** Build an absolute Shopee URL from a path. */
export function shopeeUrl(pathAndQuery: string): string {
  return `${BASE_URL}${pathAndQuery.startsWith('/') ? '' : '/'}${pathAndQuery}`;
}

/** Fail fast when signed out. */
export async function requireLogin(checkLogin: LoginCheckFn = isLoggedIn): Promise<void> {
  if (!(await checkLogin())) throw new ShopeeAuthRequiredError();
}
