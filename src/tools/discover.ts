/** Ways to find products besides a keyword search: suggestions, categories, recommendations. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ShopeeAPIError,
  checkShopeeJson,
  shopeeCapture,
  shopeeCaptureAll,
  shopeeUrl,
} from '../api/client.js';
import { waitForCollected } from '../browser/session.js';
import type { CollectedResponse } from '../browser/session.js';
import { cached } from '../utils/cache.js';
import { READ_ONLY, tool } from './shared.js';

// ─── get_search_suggestions ──────────────────────────────────────────────────

const HINT_API = 'search/search_hint';
const TRENDING_API = 'search/search_suggestion?bundle=popsearch';
const SEARCH_BOX = 'input.shopee-searchbar-input__input';

export interface SearchHintResponse {
  error?: number | null;
  error_msg?: string;
  keywords?: Array<{ keyword?: string | null }> | null;
}

export interface TrendingResponse {
  error?: number | null;
  error_msg?: string;
  data?: { queries?: Array<{ text?: string | null }> | null } | null;
}

/** Distinct, non-blank phrases in Shopee's order. */
const phrases = (raw: Array<string | null | undefined>): string[] => [
  ...new Set(raw.map((s) => s?.trim()).filter((s): s is string => Boolean(s))),
];

export const hintKeywords = (r: SearchHintResponse): string[] =>
  phrases((r.keywords ?? []).map((k) => k.keyword));

export const trendingQueries = (r: TrendingResponse): string[] =>
  phrases((r.data?.queries ?? []).map((q) => q.text));

/** The search box fires search_hint per keystroke; this is the one for the whole query. */
export function hintFor(
  collected: CollectedResponse[],
  query: string,
): CollectedResponse | undefined {
  return collected.find(
    (c) => c.url.includes(HINT_API) && new URL(c.url).searchParams.get('keyword') === query,
  );
}

export function formatSuggestions(title: string, list: string[]): string {
  return [
    title,
    '',
    ...list.map((s, i) => `${i + 1}. ${s}`),
    '',
    '💡 Pass one to search_products.',
  ].join('\n');
}

async function autocomplete(query: string): Promise<string> {
  // search_hint has no page of its own: it only fires while someone types into
  // the search box, so type the query there and keep the response for all of it.
  const collected = await shopeeCaptureAll(shopeeUrl('/'), {
    apiMatches: [HINT_API],
    interact: async (page, got) => {
      await page.waitForSelector(SEARCH_BOX, { timeout: 30000 });
      await page.focus(SEARCH_BOX);
      await page.keyboard.type(query, { delay: 120 });
      await waitForCollected(got, (c) => !!hintFor(c, query), 15000);
    },
  });
  const hit = hintFor(collected, query);
  if (!hit) throw new ShopeeAPIError(`Shopee returned no suggestions for "${query}". Try again.`);
  await checkShopeeJson(hit.json, HINT_API);
  const list = hintKeywords(hit.json as SearchHintResponse);
  return list.length
    ? formatSuggestions(`🔎 Search suggestions for "${query}"`, list)
    : `No suggestions for "${query}". Try fewer or different letters.`;
}

async function trending(): Promise<string> {
  const data = await shopeeCapture<TrendingResponse>(shopeeUrl('/'), TRENDING_API);
  const list = trendingQueries(data);
  if (!list.length) throw new ShopeeAPIError('Shopee returned no trending searches. Try again.');
  return formatSuggestions('🔥 Trending searches on Shopee', list);
}

export function registerDiscoverTools(server: McpServer): void {
  tool(
    server,
    'get_search_suggestions',
    {
      description:
        'Get Shopee search suggestions. With a partial `query` ("mouse wirel"), returns the completions Shopee’s search ' +
        'box offers ("mouse wireless", "mouse wireless silent click"). Without one, returns the searches trending on ' +
        'Shopee now. Use the results as search_products queries.',
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe('Partial search text to complete. Omit for trending searches.'),
      },
      annotations: READ_ONLY,
    },
    ({ query }) =>
      cached(['suggest', query ?? ''], () => (query ? autocomplete(query) : trending())),
  );
}
