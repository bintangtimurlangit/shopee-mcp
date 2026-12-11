// The browser launches on the first tool call and is reused, which keeps calls
// fast but holds a Chromium window and the profile lock for as long as the
// server runs. Closing it after a quiet spell frees both.

/** SHOPEE_BROWSER_IDLE_MS: unset or invalid means 5 minutes, 0 means never. */
export function idleMsFrom(value: string | undefined): number {
  const ms = value?.trim() ? Number(value) : NaN;
  // setTimeout fires at once for a delay over 2^31-1 ms.
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 2 ** 31 - 1) : 5 * 60 * 1000;
}

/**
 * Calls `onIdle` once `idleMs` pass with nothing tracked in flight. The
 * countdown starts when the last tracked call settles, so it never fires
 * mid-call.
 */
export function idleTimer(idleMs: number, onIdle: () => void) {
  let active = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return async function track<T>(fn: () => Promise<T>): Promise<T> {
    active++;
    clearTimeout(timer);
    try {
      return await fn();
    } finally {
      if (--active === 0 && idleMs > 0) {
        // unref: a pending idle close must not keep the process alive.
        timer = setTimeout(onIdle, idleMs).unref();
      }
    }
  };
}
