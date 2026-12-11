import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { shopeeCapture, shopeeUrl } from '../api/client.js';
import { BASE_URL, CURRENCY } from '../browser/session.js';
import { cached } from '../utils/cache.js';
import {
  amount,
  asNumber,
  asText,
  formatCount,
  formatPrice,
  formatPriceRange,
} from '../utils/format.js';
import { READ_ONLY, limitArg, tool } from './shared.js';
import type { SearchItemsResponse, SearchItem, ItemBasic, SearchResult } from '../api/types.js';

/** Normalise a legacy `item_basic` card. */
function fromItemBasic(b: ItemBasic): SearchResult {
  return {
    itemid: b.itemid,
    shopid: b.shopid,
    name: b.name,
    price: b.price,
    priceMin: b.price_min,
    priceMax: b.price_max,
    priceBeforeDiscount: b.price_before_discount,
    currency: b.currency,
    ratingStar: b.item_rating?.rating_star,
    sold: b.historical_sold || b.sold,
    shopLocation: b.shop_location,
    isOfficialShop: b.is_official_shop,
  };
}

/** Normalise a newer card-shaped result (`item_data` + `item_card_displayed_asset`). */
function fromCard(it: SearchItem): SearchResult | null {
  const d = it.item_data ?? undefined;
  const asset = it.item_card_displayed_asset ?? undefined;
  const p = d?.item_card_display_price ?? undefined;
  const name = asset?.name?.trim();

  // Without a name or a price there's nothing worth showing.
  if (!name || !p || typeof p.price !== 'number') return null;

  const soldCount = d?.item_card_display_sold_count ?? undefined;
  const before = p.original_price ?? p.strikethrough_price ?? undefined;
  // When a shop voucher is folded into `price`, this is the price without it.
  const unvouchered = p.applied_product_promo_price ?? 0;
  const hasVoucher = unvouchered > p.price;

  // On a "virtual item" card the top-level ids are a synthetic selection-model
  // placeholder that pdp/get_pc rejects (266900504); real_items holds the actual
  // listing. Display still comes from the card the user sees.
  const real = it.real_items?.[0];

  return {
    itemid: real?.item_id ?? it.itemid ?? d?.itemid ?? 0,
    shopid: real?.shop_id ?? it.shopid ?? d?.shopid ?? 0,
    name,
    price: hasVoucher ? unvouchered : p.price,
    priceWithVoucher: hasVoucher ? p.price : undefined,
    priceBeforeDiscount: before ?? undefined,
    // Newer cards carry no currency field at all — left undefined so the caller
    // falls back to the region's currency.
    currency: undefined,
    ratingStar: d?.item_rating?.rating_star,
    sold: soldCount?.historical_sold_count ?? soldCount?.monthly_sold_count ?? undefined,
    soldText:
      soldCount?.historical_sold_count_text ?? soldCount?.monthly_sold_count_text ?? undefined,
    shopLocation: asset?.shop_location ?? d?.shop_data?.shop_location ?? undefined,
    // No Shopee Mall equivalent is exposed on these cards (`shopee_verified` is a
    // different, seller-level flag), so the badge is simply omitted.
    isOfficialShop: undefined,
  };
}

/**
 * Flatten a search response into products, detecting each card's shape
 * individually rather than assuming one shape per domain — Shopee is rolling the
 * newer card format out per-market, and a single response can mix forms.
 *
 * Order matters: newer cards also carry a `real_items` array, but there it
 * describes the same product (see fromCard) rather than extra ones, so the
 * legacy fan-out is only tried once both other shapes have been ruled out.
 */
export function flattenSearchItems(items: SearchItem[] | null | undefined): SearchResult[] {
  return (items ?? []).flatMap((it) => {
    // 1. Legacy plain card.
    if (it.item_basic) return [fromItemBasic(it.item_basic)];

    // 2. Newer card shape — the product lives on the card itself.
    if (it.item_data || it.item_card_displayed_asset) {
      const card = fromCard(it);
      if (card) return [card];
    }

    // 3. Legacy recommendation/ads card nesting real products.
    if (it.real_items?.length) {
      return it.real_items
        .map((ri) => ri.item_basic)
        .filter((b): b is ItemBasic => Boolean(b))
        .map(fromItemBasic);
    }

    return [];
  });
}

/** search_products' structured output. Money is in whole currency units. */
export const searchShape = {
  totalCount: z.number(),
  page: z.number(),
  hasMore: z.boolean(),
  results: z.array(
    z.object({
      shopId: z.string(),
      itemId: z.string(),
      url: z.string(),
      name: z.string(),
      currency: z.string(),
      price: z
        .number()
        .describe('Current price before any voucher; the lowest when variants differ'),
      priceMax: z.number().nullable(),
      priceBeforeDiscount: z.number().nullable(),
      priceWithVoucher: z.number().nullable(),
      rating: z.number().nullable(),
      sold: z.string().nullable().describe('Units sold, as a count or as Shopee displays it'),
      location: z.string().nullable(),
    }),
  ),
};

/** One result as data: the same facts formatResultList renders. */
export function resultData(r: SearchResult): z.infer<(typeof searchShape)['results']>[number] {
  const price = amount(r.priceMin) || amount(r.price) || 0;
  const priceMax = amount(r.priceMax);
  const before = amount(r.priceBeforeDiscount);
  return {
    shopId: String(r.shopid),
    itemId: String(r.itemid),
    url: `${BASE_URL}/product/${r.shopid}/${r.itemid}`,
    name: asText(r.name) ?? '',
    currency: asText(r.currency) ?? CURRENCY,
    price,
    priceMax: priceMax !== null && priceMax > price ? priceMax : null,
    priceBeforeDiscount: before !== null && before > price ? before : null,
    priceWithVoucher: amount(r.priceWithVoucher),
    rating: asNumber(r.ratingStar) || null,
    sold: asText(r.soldText) ?? (r.sold ? String(r.sold) : null),
    location: asText(r.shopLocation),
  };
}

/** Numbered product entries, the first numbered `firstRank`. */
export function formatResults(items: SearchResult[], firstRank = 1): string {
  return items
    .map((r, i) => {
      const rating = r.ratingStar ? `⭐ ${r.ratingStar.toFixed(1)}` : '⭐ N/A';
      // Newer cards give a pre-formatted string ("20k+ sold"); older ones a raw count.
      const soldLabel = r.soldText ? r.soldText : r.sold ? `${formatCount(r.sold)} sold` : '';
      const soldText = soldLabel ? ` | 📦 ${soldLabel}` : '';
      const official = r.isOfficialShop ? ' [Shopee Mall]' : '';
      const currency = r.currency || CURRENCY;
      return [
        `${firstRank + i}. **${r.name}**`,
        `   💰 ${formatPriceRange(r.price, r.priceMin || -1, r.priceMax || -1, currency)}` +
          (r.priceWithVoucher
            ? ` | 🎟 ${formatPrice(r.priceWithVoucher, currency)} with shop voucher`
            : ''),
        `   ${rating}${soldText} | 🏪 ${r.shopLocation || 'N/A'}${official} | 🆔 ${r.itemid}`,
        `   🔗 ${BASE_URL}/product/${r.shopid}/${r.itemid}`,
      ].join('\n');
    })
    .join('\n\n');
}

export interface ResultListOptions {
  /** First line of the listing, e.g. `🛒 Search Results for "laptop"`. */
  title: string;
  page: number;
  limit: number;
  totalCount: number;
  nomore: boolean;
}

/**
 * Render a page of normalised results. Shared by keyword search and a shop's
 * product listing, which both come back as `search_items` payloads.
 */
export function formatResultList(items: SearchResult[], opts: ResultListOptions): string {
  const { page, limit, totalCount } = opts;
  const shown = items.slice(0, limit);
  // Estimate only: `items.length` is Shopee's per-request page size, but flattening
  // an ads card into multiple real_items (see flattenSearchItems) can inflate it
  // above that true size, undercounting totalPages. Shopee doesn't expose the real
  // page size otherwise, so this stays an approximation — it doesn't affect
  // pagination itself, only the displayed page count.
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / items.length) : page;

  const lines: string[] = [
    opts.title,
    `📊 ${formatCount(totalCount)} total products | Page ${page}${totalPages > 1 ? `/${totalPages}` : ''}`,
    ``,
  ];

  lines.push(formatResults(shown, (page - 1) * limit + 1));

  if (!opts.nomore) {
    lines.push(``, `📄 Use page=${page + 1} to see more results.`);
  }
  return lines.join('\n');
}

// Sort option → Shopee search-URL params ("popular" is a shop listing's default).
export const SORT_MAP: Record<string, { sortBy: string; order?: string }> = {
  relevance: { sortBy: 'relevancy' },
  popular: { sortBy: 'pop' },
  newest: { sortBy: 'ctime' },
  top_sales: { sortBy: 'sales' },
  price_low: { sortBy: 'price', order: 'asc' },
  price_high: { sortBy: 'price', order: 'desc' },
};

export interface SearchFilters {
  /** Whole currency units, as typed into Shopee's price-range box. */
  minPrice?: number;
  maxPrice?: number;
  /** Minimum star rating, 1-5. */
  minRating?: number;
  /** Seller location as Shopee lists it under "Shipped From", e.g. "DKI Jakarta". */
  location?: string;
  officialMallOnly?: boolean;
}

/**
 * Build the /search page URL. The filters are the page's own query params —
 * Shopee's app reads them and forwards them to search_items (as price_min,
 * rating_filter, locations, official_mall), so we never craft the API call.
 */
export function buildSearchPath(
  /** A keyword to search for, or one shop whose whole catalogue to list. */
  target: string | { shop: string },
  page: number,
  sort: string,
  filters: SearchFilters = {},
): string {
  const { sortBy, order } = SORT_MAP[sort] ?? SORT_MAP.relevance;
  const qs = new URLSearchParams({
    ...(typeof target === 'string' ? { keyword: target } : target),
    page: String(page - 1),
    sortBy,
  });
  if (order) qs.set('order', order);
  if (filters.minPrice !== undefined) qs.set('minPrice', String(filters.minPrice));
  if (filters.maxPrice !== undefined) qs.set('maxPrice', String(filters.maxPrice));
  if (filters.minRating !== undefined) qs.set('ratingFilter', String(filters.minRating));
  if (filters.location) qs.set('locations', filters.location);
  if (filters.officialMallOnly) qs.set('officialMall', 'true');
  return `/search?${qs.toString()}`;
}

export function registerSearchTools(server: McpServer): void {
  tool(
    server,
    'search_products',
    {
      description:
        'Search Shopee products by keyword. Filter by price range, minimum rating, seller location or Shopee Mall, ' +
        "sort, and page through the results. Returns each product's name, price, voucher price when Shopee shows one, " +
        'rating, units sold, seller location, shop and item IDs, and URL. Shopee blocks anonymous searches, so this ' +
        'needs a signed-in session. If the result says you are not signed in, call the `login` tool.',
      inputSchema: {
        query: z.string().min(1).describe('The search query, e.g. "laptop gaming", "sepatu nike"'),
        page: z.number().int().min(1).default(1).describe('Page number (default: 1)'),
        limit: limitArg(60, 20, 'results to show from the page'),
        sort: z
          .enum(['relevance', 'newest', 'top_sales', 'price_low', 'price_high'])
          .default('relevance')
          .describe('Sort order (default: relevance)'),
        minPrice: z
          .number()
          .min(0)
          .optional()
          .describe('Minimum price in whole currency units, e.g. 200000 for Rp200.000'),
        maxPrice: z.number().min(0).optional().describe('Maximum price in whole currency units'),
        minRating: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('Only products rated at least this many stars (1-5)'),
        location: z
          .string()
          .optional()
          .describe('Seller location as Shopee names it, e.g. "DKI Jakarta", "Jawa Barat"'),
        officialMallOnly: z
          .boolean()
          .optional()
          .describe('Only products from Shopee Mall (official) shops'),
      },
      outputSchema: searchShape,
      annotations: READ_ONLY,
    },
    ({ query, page, limit, sort, ...filters }) =>
      cached(['search', query, page, limit, sort, JSON.stringify(filters)], async () => {
        const searchUrl = shopeeUrl(buildSearchPath(query, page, sort, filters));
        const data = await shopeeCapture<SearchItemsResponse>(searchUrl, 'search/search_items');

        const items = flattenSearchItems(data.items);
        const totalCount = asNumber(data.total_count) ?? 0;
        const filtered = Object.values(filters).some((v) => v !== undefined);
        return {
          text: items.length
            ? formatResultList(items, {
                title: `🛒 Search Results for "${query}"`,
                page,
                limit,
                totalCount,
                nomore: data.nomore,
              })
            : `No products found for "${query}"` +
              (filtered
                ? ' with these filters. Try loosening them.'
                : '. Try a different keyword.'),
          data: {
            totalCount,
            page,
            hasMore: !data.nomore,
            results: items.slice(0, limit).map(resultData),
          },
        };
      }),
  );
}
