import { launchPersistentContext } from 'cloakbrowser';
import os from 'node:os';
import path from 'node:path';
import { idleTimer } from './idle.js';
import { envMs } from '../utils/env.js';
import type { BrowserContext, Page, Response } from 'playwright-core';

// cloakbrowser is pinned to 0.6.x because 0.7+ needs a license key on every
// launch; its "Update available" notice would steer users onto that.
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (!String(args[0]).startsWith('[cloakbrowser] Update available')) warn(...args);
};

// ─── Configuration ────────────────────────────────────────────────────────────

export const DOMAIN = process.env.SHOPEE_DOMAIN || 'shopee.co.id';
export const BASE_URL = `https://${DOMAIN}`;

// Shopee tailors its web app to the visitor's region, so the browser's locale and
// timezone must match the domain we're browsing — a Malaysian store opened with an
// id-ID/Asia/Jakarta browser is an inconsistency the anti-bot gate can notice.
// Keyed by domain suffix; `SHOPEE_LOCALE` / `SHOPEE_TIMEZONE` override either one.
// `currency` is here because Shopee's newer search cards omit any per-item
// currency field (the old `item_basic.currency`), so the region is the only
// thing left to infer it from.
export interface Region {
  locale: string;
  timezone: string;
  currency: string;
}

const REGION_DEFAULTS: Record<string, Region> = {
  '.id': { locale: 'id-ID', timezone: 'Asia/Jakarta', currency: 'IDR' },
  '.my': { locale: 'en-MY', timezone: 'Asia/Kuala_Lumpur', currency: 'MYR' },
  '.sg': { locale: 'en-SG', timezone: 'Asia/Singapore', currency: 'SGD' },
  '.tw': { locale: 'zh-TW', timezone: 'Asia/Taipei', currency: 'TWD' },
  '.th': { locale: 'th-TH', timezone: 'Asia/Bangkok', currency: 'THB' },
  '.vn': { locale: 'vi-VN', timezone: 'Asia/Ho_Chi_Minh', currency: 'VND' },
  '.ph': { locale: 'en-PH', timezone: 'Asia/Manila', currency: 'PHP' },
  '.br': { locale: 'pt-BR', timezone: 'America/Sao_Paulo', currency: 'BRL' },
};

// Falls back to the Indonesian defaults, matching the default SHOPEE_DOMAIN.
const FALLBACK_REGION = REGION_DEFAULTS['.id'];

/** Region defaults for a Shopee domain, chosen by its TLD suffix. */
export function regionFor(domain: string): Region {
  const suffix = Object.keys(REGION_DEFAULTS).find((s) => domain.endsWith(s));
  return suffix ? REGION_DEFAULTS[suffix] : FALLBACK_REGION;
}

/** `raw` if it is a valid locale tag, else `fallback`: an invalid one makes every number format throw. */
export function localeFrom(raw: string | undefined, fallback: string): string {
  if (!raw?.trim()) return fallback;
  try {
    return Intl.getCanonicalLocales(raw.trim())[0] ?? fallback;
  } catch {
    process.stderr.write(
      `[shopee-mcp] SHOPEE_LOCALE "${raw}" is not a valid locale (write it like ${fallback}). Using ${fallback}.\n`,
    );
    return fallback;
  }
}

const region = regionFor(DOMAIN);
export const LOCALE = localeFrom(process.env.SHOPEE_LOCALE, region.locale);
export const TIMEZONE = process.env.SHOPEE_TIMEZONE || region.timezone;
export const CURRENCY = region.currency;

export const PROFILE_DIR =
  process.env.SHOPEE_PROFILE_DIR || path.join(os.homedir(), '.shopee-mcp', 'chrome-profile');

// Shopee detects headless even with fingerprint patches, so we run HEADED by
// default (needs a display: WSLg, a desktop X server, or xvfb for servers).
// Set SHOPEE_HEADLESS=true only to experiment.
export const HEADLESS = process.env.SHOPEE_HEADLESS === 'true';

// NOTE(audit Bug 6): this Windows Chrome/124 UA contradicts CloakBrowser's own
// fingerprint (current Chromium, real host platform). Dropping it is probably
// right but can invalidate saved logins, so it waits for a live check.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Verbose logging is opt-in: only an explicit "true" enables it, so an unset,
// empty or malformed DEBUG leaves it off. Resolved once, and exported so every
// caller shares one definition of "is debugging on" rather than re-reading env.
export const DEBUG = process.env.DEBUG === 'true';

export function debug(msg: string): void {
  if (DEBUG) process.stderr.write(`[shopee-mcp] ${msg}\n`);
}

// ─── Context singleton ────────────────────────────────────────────────────────
//
// Shopee gates product data behind per-request anti-fraud signatures that only
// its own SDK, running in a non-detected browser, can mint. So we drive
// CloakBrowser (a fingerprint-patched Chromium) against a persistent profile the
// user logs into once (the `login` tool or `shopee-mcp login`). We never
// hand-craft the signed request — instead we navigate to the relevant page and
// intercept the response Shopee's app fires (see captureJson).

let contextPromise: Promise<BrowserContext> | null = null;
// A close in progress. The profile directory is locked until it finishes, so a
// relaunch has to wait for it.
let closing: Promise<unknown> = Promise.resolve();
// A login flow owns the window (see getContext); the idle close leaves it alone.
let pinned = false;

// Five minutes unless SHOPEE_BROWSER_IDLE_MS says otherwise; 0 means never.
const IDLE_MS = envMs(process.env.SHOPEE_BROWSER_IDLE_MS, 5 * 60 * 1000);
/** Wrap anything that uses the browser: it is closed after IDLE_MS without any. */
const trackActivity = idleTimer(IDLE_MS, () => {
  if (pinned || !contextPromise) return;
  debug(`Browser idle for ${IDLE_MS}ms; closing it until the next call`);
  void closeContext().catch(() => {});
});

async function createContext(headless: boolean): Promise<BrowserContext> {
  debug(
    `Launching CloakBrowser (headless=${headless}, locale=${LOCALE}, tz=${TIMEZONE}) ` +
      `with profile: ${PROFILE_DIR}`,
  );
  return launchPersistentContext({
    userDataDir: PROFILE_DIR,
    headless,
    userAgent: USER_AGENT,
    locale: LOCALE,
    timezone: TIMEZONE,
    viewport: { width: 1366, height: 768 },
    humanize: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

/**
 * Get the shared browser context, launching it on first use.
 *
 * Passing `headless` is what a login flow does to force a visible window. The
 * person may take minutes to sign in, so it also holds the window open against
 * the idle close until closeContext() is called.
 */
export async function getContext(headless?: boolean): Promise<BrowserContext> {
  if (headless !== undefined) pinned = true;
  await closing;
  if (!contextPromise) {
    // Forget a failed launch (profile locked by a terminal login, binary download failed)
    // and a closed window, so the next call relaunches instead of replaying the
    // same error until the server restarts.
    const launch = createContext(headless ?? HEADLESS).then(
      (ctx) => ctx.on('close', forget),
      (err: unknown) => {
        forget();
        throw err;
      },
    );
    function forget(): void {
      if (contextPromise === launch) contextPromise = null;
    }
    contextPromise = launch;
  }
  return contextPromise;
}

/** Whether a browser is launched or launching. A failed launch leaves none. */
export const hasContext = (): boolean => contextPromise !== null;

/** The single reused page. */
async function getPage(): Promise<Page> {
  const ctx = await getContext();
  const existing = ctx.pages().find((p) => !p.isClosed());
  return existing ?? (await ctx.newPage());
}

// ─── Serialized navigation + interception ──────────────────────────────────────
//
// A single page is shared across tool calls; serialize access so overlapping
// calls don't clobber each other's navigation. Two primitives cover every tool:
// captureJson for the one response a page load fires, and captureAll for pages
// that have to be scrolled or clicked.

let lock: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return trackActivity(() => run);
}

/** Run `fn` on the shared page under the page lock, e.g. to hold it while a person signs in. */
export function withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  return withLock(async () => fn(await getPage()));
}

export interface CaptureOptions {
  /** Substring the target /api/v4 response URL must contain. */
  apiMatch: string;
  /** Max time to wait for the matching response (ms). */
  timeoutMs?: number;
}

/**
 * Navigate to `pageUrl` and return the JSON body of the first `/api/v4/*`
 * response whose URL contains `apiMatch` — i.e. the request Shopee's own app
 * fires (carrying the valid anti-fraud signature). Returns the raw parsed JSON;
 * callers inspect its `error` field.
 */
export async function captureJson<T>(pageUrl: string, opts: CaptureOptions): Promise<T> {
  // 60s, not 30s: Shopee's search page only fires its `search_items` request at
  // ~28-30s, so a 30s budget lost the race often enough to trigger the retry in
  // shopeeCapture — turning a healthy-but-slow page into a 60s+ round trip.
  const timeoutMs = opts.timeoutMs ?? 60000;
  return withLock(async () => {
    const page = await getPage();

    // The body is read inside the predicate so an unreadable match is skipped
    // rather than fatal: a page that redirects (e.g. /<username> → shop page)
    // fires the call twice, and the first body is gone once it navigates away.
    let json: T | undefined;
    const matched = page.waitForResponse(
      async (r: Response) => {
        if (!/\/api\/v\d+\//.test(r.url()) || !r.url().includes(opts.apiMatch)) return false;
        try {
          json = (await r.json()) as T;
          return true;
        } catch {
          debug(`Unreadable ${opts.apiMatch} response; waiting for the next one`);
          return false;
        }
      },
      { timeout: timeoutMs },
    );
    // If goto throws, nothing awaits `matched`; unhandled, its later timeout
    // would take the whole server down.
    matched.catch(() => {});

    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    await matched;
    return json as T;
  });
}

/** One JSON response gathered by captureAll. */
export interface CollectedResponse {
  url: string;
  /** The request body, for telling apart calls to one endpoint (e.g. cart/update actions). */
  postData: string;
  json: unknown;
}

export interface CollectOptions<T> {
  /** A response is collected when its URL contains any of these substrings. */
  apiMatches: string[];
  /**
   * Scroll the page until `done` is satisfied or `timeoutMs` passes, for data
   * Shopee fetches as it scrolls into view. Without `scrollPx` it only waits.
   */
  until?: {
    done: (collected: CollectedResponse[]) => boolean;
    timeoutMs: number;
    scrollPx?: number;
  };
  /**
   * Runs after navigation (and `until`), under the page lock, while responses
   * keep being collected: it reads them, clicks Shopee's own buttons, and
   * returns the call's result. `collected` fills in live.
   */
  interact: (page: Page, collected: CollectedResponse[]) => Promise<T>;
  timeoutMs?: number;
}

/**
 * Navigate to `pageUrl` and collect every matching API response fired while the
 * page loads and is driven, for data Shopee only fetches on scroll or click
 * (reviews, flash-sale batches, per-variant stock), which a single captureJson
 * can't reach. Resolves to what `interact` returned and everything collected.
 *
 * Matches any `/api/vN/` path, not just v4: reviews still live on /api/v2.
 */
export async function captureAll<T>(
  pageUrl: string,
  opts: CollectOptions<T>,
): Promise<{ value: T; collected: CollectedResponse[] }> {
  const timeoutMs = opts.timeoutMs ?? 60000;
  return withLock(async () => {
    const page = await getPage();
    const collected: CollectedResponse[] = [];
    const pending: Promise<void>[] = [];

    const onResponse = (r: Response): void => {
      const url = r.url();
      if (!/\/api\/v\d+\//.test(url) || !opts.apiMatches.some((m) => url.includes(m))) return;
      const postData = r.request().postData() ?? '';
      pending.push(
        r
          .json()
          .then((json: unknown) => {
            collected.push({ url, postData, json });
          })
          .catch(() => debug(`Unparsable response from ${url}`)),
      );
    };

    page.on('response', onResponse);
    try {
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      const { until } = opts;
      if (until) {
        const px = until.scrollPx;
        await waitForCollected(
          collected,
          until.done,
          until.timeoutMs,
          px === undefined
            ? undefined
            : async () => {
                // Wheel events scroll whatever is under the pointer, so keep it over the page.
                await page.mouse.move(683, 400);
                await page.mouse.wheel(0, px);
              },
        );
      }
      const value = await opts.interact(page, collected);
      await Promise.all(pending);
      return { value, collected };
    } finally {
      page.off('response', onResponse);
    }
  });
}

/**
 * Call `check` every `intervalMs` until it holds, `timeoutMs` passes, or
 * `signal` aborts. Resolves to whether it held; `onTick` runs between checks
 * (to keep scrolling, or to report progress).
 */
export async function pollUntil(
  check: () => boolean | Promise<boolean>,
  opts: {
    timeoutMs: number;
    intervalMs?: number;
    signal?: AbortSignal;
    onTick?: (elapsedMs: number) => void | Promise<void>;
  },
): Promise<boolean> {
  const start = Date.now();
  while (!opts.signal?.aborted) {
    if (await check()) return true;
    const elapsed = Date.now() - start;
    if (elapsed >= opts.timeoutMs) return false;
    await opts.onTick?.(elapsed);
    const wait = Math.min(opts.intervalMs ?? 500, opts.timeoutMs - elapsed);
    await new Promise((r) => setTimeout(r, wait));
  }
  return false;
}

/** pollUntil over the responses a capture has collected so far. */
export const waitForCollected = (
  collected: CollectedResponse[],
  done: (c: CollectedResponse[]) => boolean,
  timeoutMs: number,
  tick?: () => Promise<void>,
): Promise<boolean> => pollUntil(() => done(collected), { timeoutMs, onTick: tick });

// ─── Buttons ──────────────────────────────────────────────────────────────────
//
// Clicks are a plain DOM `click()`, not Playwright's: CloakBrowser's humanised
// pointer first scrolls the element into view, which throws on Shopee's
// virtualised option lists.

/** A button label to match: a case-insensitive regex source, or what `exactly` returns. */
export type ButtonPattern = string | { source: string; flags: string };

/**
 * A pattern for any of `labels`, whole and with its case: option labels come
 * from the listing, and "m" and "M" can be two different options.
 */
export const exactly = (...labels: string[]): ButtonPattern => ({
  source: labels.map((l) => `^${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).join('|'),
  flags: '',
});

const regexOf = (p: ButtonPattern): { source: string; flags: string } =>
  typeof p === 'string' ? { source: p, flags: 'i' } : p;

/**
 * Runs in the page. Finds the first <button> whose aria-label or text matches
 * and, when asked, clicks it unless it is disabled. Top-level on purpose: tsx
 * wraps nested named functions in a `__name` helper the page doesn't have.
 */
function matchButton({
  source,
  flags,
  click,
}: {
  source: string;
  flags: string;
  click: boolean;
}): boolean {
  const re = new RegExp(source, flags);
  const button = Array.from(document.querySelectorAll('button')).find(
    (b) =>
      re.test((b.getAttribute('aria-label') ?? '').trim()) || re.test((b.textContent ?? '').trim()),
  );
  if (!button) return false;
  if (!click) return true;
  if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
  button.click();
  return true;
}

/** Click the button matching `pattern`. */
export function clickButton(page: Page, pattern: ButtonPattern): Promise<boolean> {
  return page.evaluate(matchButton, { ...regexOf(pattern), click: true });
}

/** Whether a matching button rendered in time; payloads land before React paints. */
export function waitForButton(
  page: Page,
  pattern: ButtonPattern,
  timeoutMs = 30000,
): Promise<boolean> {
  return page
    .waitForFunction(matchButton, { ...regexOf(pattern), click: false }, { timeout: timeoutMs })
    .then(
      () => true,
      () => false,
    );
}

/**
 * Click a button and wait for the `apiMatch` request it fires. A rendered button
 * can predate React's click handler, and such a click is silently dropped, so a
 * second attempt is made when nothing fires.
 *
 * Resolves to the response, `null` if none fired, or `undefined` if there was no
 * enabled button to click.
 */
export async function clickForResponse(
  page: Page,
  pattern: ButtonPattern,
  apiMatch: string,
  timeoutMs: number,
  attempts = 2,
): Promise<Response | null | undefined> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const fired = page
      .waitForResponse((r: Response) => r.url().includes(apiMatch), { timeout: timeoutMs })
      .catch(() => null);
    if (!(await clickButton(page, pattern))) return undefined;
    const response = await fired;
    if (response) return response;
    debug(`No ${apiMatch} response to clicking ${regexOf(pattern).source} (attempt ${attempt})`);
  }
  return null;
}

/** Best-effort check that the saved profile is logged in. */
export function isLoggedIn(): Promise<boolean> {
  return trackActivity(async () => {
    const ctx = await getContext();
    const cookies = await ctx.cookies(BASE_URL);
    // SPC_U (user id) is set only once sign-in completes, and persists. SPC_EC can
    // appear mid-sign-in and is a session cookie, so it would report a login the
    // saved profile does not have after a restart.
    return cookies.some((c) => c.name === 'SPC_U' && c.value.length > 4);
  });
}

/**
 * Cleanly close the browser (on shutdown, after login, when idle). The next call
 * relaunches it. Resolves once this close and any close still running are done,
 * so a second caller never returns ahead of the first.
 */
export function closeContext(): Promise<void> {
  const launched = contextPromise;
  // Cleared before the first await, so a call arriving mid-close waits for the
  // close and relaunches instead of picking up a context that is going away.
  contextPromise = null;
  pinned = false;
  const earlier = closing;
  const closed = (async () => {
    try {
      await (await launched)?.close();
    } finally {
      await earlier;
    }
  })();
  closing = closed.catch(() => {});
  return closed;
}
