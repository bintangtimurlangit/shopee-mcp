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
import { ToolError } from '../utils/errors.js';
import { formatCount } from '../utils/format.js';
import { SORT_MAP, flattenSearchItems, formatResults } from './search.js';
import { READ_ONLY, limitArg, numericId, tool } from './shared.js';
import type { SearchItem, SearchItemsResponse, SearchResult } from '../api/types.js';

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

// ─── get_categories / browse_category ────────────────────────────────────────

const TREE_API = 'pages/get_category_tree';
const FEED_API = 'recommend/recommend_v2';

export interface CategoryNode {
  catid: number;
  display_name: string;
  children?: CategoryNode[] | null;
}

export interface CategoryTreeResponse {
  error?: number | null;
  error_msg?: string;
  data?: { category_list?: CategoryNode[] | null } | null;
}

/** A feed of product cards, as the recommend endpoints return it. */
export interface RecommendResponse {
  error?: number | null;
  error_msg?: string;
  data?: { total?: number | null; units?: Array<{ item?: SearchItem | null }> | null } | null;
}

export const recommendItems = (r: RecommendResponse): SearchResult[] =>
  flattenSearchItems((r.data?.units ?? []).flatMap((u) => (u.item ? [u.item] : [])));

export function findCategory(nodes: CategoryNode[], catid: number): CategoryNode | undefined {
  for (const n of nodes) {
    if (n.catid === catid) return n;
    const hit = findCategory(n.children ?? [], catid);
    if (hit) return hit;
  }
  return undefined;
}

/** The category page path, e.g. /Komputer-Aksesoris-cat.11044364. */
export function categoryPath(c: CategoryNode): string {
  const slug = c.display_name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  return `/${slug || 'category'}-cat.${c.catid}`;
}

const ID_NOTE =
  'These are storefront category IDs for browse_category. The category IDs inside product data are a different numbering.';

export function formatCategories(nodes: CategoryNode[], parent?: CategoryNode): string {
  const lines = [
    parent
      ? `🗂 **${parent.display_name}** (\`${parent.catid}\`): ${nodes.length} subcategories`
      : `🗂 **Shopee categories** (${nodes.length})`,
    '',
    ...nodes.map((n, i) => {
      const subs = n.children?.length;
      return `${i + 1}. ${n.display_name} | 🆔 \`${n.catid}\`${subs ? ` | ${subs} subcategories` : ''}`;
    }),
    '',
    parent
      ? '💡 Pass an ID to browse_category to list its products.'
      : '💡 Pass an ID to get_categories for its subcategories, or to browse_category for its products.',
    ID_NOTE,
  ];
  return lines.join('\n');
}

/** The category tree changes rarely and both category tools need it, so it is kept an hour. */
const fetchCategoryTree = (): Promise<CategoryNode[]> =>
  cached(
    ['category-tree'],
    async () => {
      const data = await shopeeCapture<CategoryTreeResponse>(shopeeUrl('/'), TREE_API);
      const tree = data.data?.category_list ?? [];
      if (!tree.length) throw new ShopeeAPIError('Shopee returned an empty category tree.');
      return tree;
    },
    60 * 60 * 1000,
  );

async function requireCategory(catid: string): Promise<CategoryNode> {
  const node = findCategory(await fetchCategoryTree(), Number(catid));
  if (!node) {
    throw new ToolError(
      `${catid} is not a Shopee storefront category. Call get_categories for valid IDs; the category IDs inside product data use a different numbering.`,
    );
  }
  return node;
}

export function formatCategoryListing(
  category: CategoryNode,
  items: SearchResult[],
  total: number,
  sortLabel: string,
): string {
  return [
    `🗂 **${category.display_name}** (\`${category.catid}\`), ${sortLabel}`,
    `📊 ${formatCount(total)} products | showing ${items.length}`,
    '',
    formatResults(items),
  ].join('\n');
}

type CategorySort = 'recommended' | 'top_sales' | 'newest' | 'price_low' | 'price_high';

async function browseCategory(catid: string, sort: CategorySort, limit: number): Promise<string> {
  const category = await requireCategory(catid);
  const path = categoryPath(category);
  const isFeed = (c: CollectedResponse): boolean =>
    c.url.includes(FEED_API) &&
    c.postData.includes('"bundle":"category_landing_page"') &&
    c.postData.includes(`"catid":${catid}`);

  if (sort === 'recommended') {
    // The default view is Shopee's recommendation feed for the category.
    const collected = await shopeeCaptureAll(shopeeUrl(path), {
      apiMatches: [FEED_API],
      interact: async (page, got) => {
        await waitForCollected(
          got,
          (c) => c.some(isFeed),
          40000,
          () => page.mouse.wheel(0, 900),
        );
      },
    });
    const feed = collected.find(isFeed);
    if (!feed) throw new ShopeeAPIError(`The category page did not load its products. Try again.`);
    await checkShopeeJson(feed.json, FEED_API);
    const data = feed.json as RecommendResponse;
    const items = recommendItems(data).slice(0, limit);
    if (!items.length) return `No products listed in ${category.display_name}.`;
    return formatCategoryListing(category, items, data.data?.total ?? items.length, 'recommended');
  }

  // Sorting is expected to switch the page to search_items, the keyword-search
  // API, which takes the same sortBy/order params. Not yet confirmed live.
  const { sortBy, order } = SORT_MAP[sort];
  const qs = new URLSearchParams({ sortBy, ...(order ? { order } : {}) });
  const data = await shopeeCapture<SearchItemsResponse>(
    shopeeUrl(`${path}?${qs.toString()}`),
    'search/search_items',
  );
  const items = flattenSearchItems(data.items).slice(0, limit);
  if (!items.length) return `No products listed in ${category.display_name}.`;
  return formatCategoryListing(
    category,
    items,
    data.total_count ?? items.length,
    `sorted by ${sort.replace('_', ' ')}`,
  );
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

  tool(
    server,
    'get_categories',
    {
      description:
        'List Shopee’s product categories. Without `categoryId`, returns the top-level categories; with one, returns ' +
        'its subcategories. The IDs are storefront category IDs for browse_category; the category IDs inside ' +
        'product data (get_product_detail) are a different numbering and do not work here.',
      inputSchema: {
        categoryId: numericId(
          'A storefront category ID from an earlier get_categories call',
        ).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ categoryId }) => {
      if (!categoryId) return formatCategories(await fetchCategoryTree());
      const parent = await requireCategory(categoryId);
      if (!parent.children?.length) {
        return `🗂 **${parent.display_name}** (\`${parent.catid}\`) has no subcategories. Pass its ID to browse_category to list its products.`;
      }
      return formatCategories(parent.children, parent);
    },
  );

  tool(
    server,
    'browse_category',
    {
      description:
        'List products in a Shopee category: names, prices, sold counts, ratings, seller location, IDs and URLs, ' +
        'plus how many products the category holds. Takes a storefront category ID from get_categories; the category ' +
        'IDs inside product data are a different numbering and are rejected. Returns the first page only.',
      inputSchema: {
        categoryId: numericId('Storefront category ID from get_categories'),
        sort: z
          .enum(['recommended', 'top_sales', 'newest', 'price_low', 'price_high'])
          .default('recommended')
          .describe('Sort order (default: recommended, Shopee’s own ranking for the category)'),
        limit: limitArg(60, 20, 'products'),
      },
      annotations: READ_ONLY,
    },
    ({ categoryId, sort, limit }) =>
      cached(['category', categoryId, sort, limit], () => browseCategory(categoryId, sort, limit)),
  );
}
