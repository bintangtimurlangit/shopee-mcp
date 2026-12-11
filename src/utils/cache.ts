// Lightweight in-memory TTL cache.
// Prevents re-issuing identical Shopee queries in a short window.

import { envMs } from './env.js';

const TTL_MS = envMs(process.env.CACHE_TTL_MS, 30000);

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
