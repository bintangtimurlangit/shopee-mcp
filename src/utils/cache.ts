// Lightweight in-memory TTL cache.
// Prevents re-issuing identical Shopee queries in a short window.

const DEFAULT_TTL_MS = 30000;
// A non-numeric CACHE_TTL_MS would make every expiry NaN, i.e. never expire.
const envTtl = Number(process.env.CACHE_TTL_MS);
const TTL_MS = Number.isFinite(envTtl) && envTtl >= 0 ? envTtl : DEFAULT_TTL_MS;

const store = new Map<string, { value: unknown; expiresAt: number }>();

/**
 * Return what `fn` produced for the same key parts within the TTL, running it
 * otherwise. Only results are cached; a throw leaves the key empty.
 */
export async function cached<T>(
  parts: unknown[],
  fn: () => Promise<T>,
  ttlMs: number = TTL_MS,
): Promise<T> {
  const key = parts.map(String).join(':');
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now <= hit.expiresAt) return hit.value as T;

  const value = await fn();
  for (const [k, entry] of store) if (now > entry.expiresAt) store.delete(k);
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}
