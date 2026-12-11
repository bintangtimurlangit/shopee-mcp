/**
 * A duration setting in milliseconds. `fallback` stands in for a value that is
 * unset, blank, not a number or below `min`. Capped at 2^31-1, past which
 * setTimeout fires at once.
 */
export function envMs(raw: string | undefined, fallback: number, min = 0): number {
  const ms = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(ms) && ms >= min ? Math.min(ms, 2 ** 31 - 1) : fallback;
}
