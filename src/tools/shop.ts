import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { shopeeCapture, shopeeUrl } from '../api/client.js';
import { BASE_URL } from '../browser/session.js';
import { cached } from '../utils/cache.js';
import { ToolError } from '../utils/errors.js';
import { formatCount, truncate } from '../utils/format.js';
import { buildSearchPath, flattenSearchItems, formatResultList } from './search.js';
import { READ_ONLY, limitArg, numericId, tool } from './shared.js';
import type {
  SearchItemsResponse,
  SearchUser,
  SearchUserResponse,
  ShopBase,
  ShopBaseResponse,
} from '../api/types.js';

/** "2h", "3 days" — Shopee reports response time in seconds. */
export function formatDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

/** " [Shopee Mall, Star+]", or nothing for an unbadged shop. */
export function shopBadges(s: {
  is_official_shop?: boolean;
  is_preferred_plus_seller?: boolean;
  is_shopee_verified?: boolean;
}): string {
  const badges = [
    s.is_official_shop ? 'Shopee Mall' : '',
    s.is_preferred_plus_seller ? 'Star+' : '',
    s.is_shopee_verified ? 'Verified' : '',
  ].filter(Boolean);
  return badges.length ? ` [${badges.join(', ')}]` : '';
}

/** Render a shop profile. `now` is injectable so tests are deterministic. */
export function formatShop(s: ShopBase, now: number = Date.now()): string {
  const username = s.account?.username;
  const lines = [
    `🏪 **${s.name}**${shopBadges(s)}`,
    username ? `👤 @${username}` : '',
    '',
    `📊 **Stats:**`,
    s.rating_star ? `  ⭐ Shop rating: ${s.rating_star.toFixed(2)}` : '',
    s.item_count !== undefined ? `  📦 Products: ${formatCount(s.item_count)}` : '',
    s.follower_count !== undefined ? `  👥 Followers: ${formatCount(s.follower_count)}` : '',
    s.response_rate !== undefined
      ? `  💬 Chat response: ${s.response_rate}%${s.response_time ? ` (within ~${formatDuration(s.response_time)})` : ''}`
      : '',
    s.ctime ? `  📅 Joined: ${new Date(s.ctime * 1000).toISOString().slice(0, 10)}` : '',
    s.last_active_time
      ? `  🕒 Last active: ${formatDuration(Math.max(0, now / 1000 - s.last_active_time))} ago`
      : '',
    s.vacation ? '  🏖 On vacation, so orders may be delayed' : '',
    `  🆔 Shop ID: \`${s.shopid}\``,
  ];
  const desc = s.description?.replace(/\s+/g, ' ').trim();
  if (desc) lines.push('', '📝 **About:**', truncate(desc, 400));
  lines.push(
    '',
    `🔗 ${BASE_URL}/${username ?? `shop/${s.shopid}`}`,
    "💡 Use get_shop_products to browse this shop's listings.",
  );
  // Drop empty rows, but keep the intentional blank separators.
  return lines.filter((l, i) => l !== '' || (i > 0 && lines[i - 1] !== '')).join('\n');
}

/** One shop from a shop search, as a numbered entry. */
export function formatShopResult(u: SearchUser, rank: number): string {
  const location = u.items?.find((i) => i.item_basic?.shop_location)?.item_basic?.shop_location;
  const stats = [
    u.shop_rating ? `⭐ ${u.shop_rating.toFixed(1)}` : '',
    typeof u.follower_count === 'number' ? `👥 ${formatCount(u.follower_count)} followers` : '',
    typeof u.products === 'number' ? `📦 ${formatCount(u.products)} products` : '',
    typeof u.response_rate === 'number'
      ? `💬 ${u.response_rate}% response${u.response_time ? ` (~${formatDuration(u.response_time)})` : ''}`
      : '',
    location ? `📍 ${location}` : '',
  ].filter(Boolean);
  const badges = shopBadges({
    is_official_shop: Boolean(u.is_official_shop),
    is_preferred_plus_seller: Boolean(u.ps_plus),
  });
  return [
    `${rank}. **${u.shopname?.trim() || u.username || `Shop ${u.shopid}`}**${badges}${u.username ? ` · @${u.username}` : ''}`,
    stats.length ? `   ${stats.join(' | ')}` : '',
    `   🆔 Shop ID: \`${u.shopid}\` | 🔗 ${BASE_URL}/${u.username || `shop/${u.shopid}`}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function registerShopTools(server: McpServer): void {
  tool(
    server,
    'search_shops',
    {
      description:
        "Search Shopee shops (sellers) by name or keyword. Returns each shop's name, username, Shopee Mall and Star+ " +
        'badges, rating, follower and product counts, chat response rate, location, and shop ID. ' +
        'Follow up with get_shop_info or get_shop_products.',
      inputSchema: {
        query: z.string().min(1).describe('Shop name or keyword, e.g. "logitech"'),
        limit: limitArg(20, 10, 'shops'),
      },
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      cached(['shop-search', query, limit], async () => {
        // The shop tab of search. The product results page also calls this API,
        // but only for the single shop it features above the products.
        const data = await shopeeCapture<SearchUserResponse>(
          shopeeUrl(`/search_user?${new URLSearchParams({ keyword: query }).toString()}`),
          'search/search_user',
        );
        const shops = (data.data?.users ?? []).slice(0, limit);
        if (shops.length === 0) return `No shops found for "${query}". Try a different keyword.`;
        const total = data.data?.total_count ?? shops.length;
        return [
          `🏪 Shops matching "${query}"`,
          `📊 Showing ${shops.length} of ${formatCount(Math.max(total, shops.length))}`,
          '',
          shops.map((u, i) => formatShopResult(u, i + 1)).join('\n\n'),
        ].join('\n');
      }),
  );

  tool(
    server,
    'get_shop_info',
    {
      description:
        "Get a Shopee seller's profile: name, Shopee Mall, Star+ and verified badges, shop rating, product and follower " +
        'counts, chat response rate and time, join date, last active, vacation status, and description. ' +
        "Pass the numeric shopId (from search_products or get_product_detail) or the shop's username. " +
        'Works without signing in.',
      inputSchema: {
        shopId: numericId('Numeric shop ID').optional(),
        username: z
          .string()
          .optional()
          .describe('Shop username, the part of the shop URL after the domain'),
      },
      annotations: READ_ONLY,
    },
    async ({ shopId, username }) => {
      const handle = username?.replace(/^@/, '').trim();
      if (!shopId && !handle)
        throw new ToolError('Please provide a `shopId` or a shop `username`.');

      return cached(['shop', shopId ?? `@${handle}`], async () => {
        const path = shopId ? `/shop/${shopId}` : `/${encodeURIComponent(handle!)}`;
        // Shop profiles are the one read Shopee still serves anonymously, so skip
        // the signed-out fast-fail: this works in read-only mode without a login.
        const data = await shopeeCapture<ShopBaseResponse>(
          shopeeUrl(path),
          'shop/get_shop_base_v2',
          { checkLogin: async () => true },
        );
        if (!data.data?.shopid) {
          throw new ToolError('Could not read shop data. Check the shopId or username.');
        }
        return formatShop(data.data);
      });
    },
  );

  tool(
    server,
    'get_shop_products',
    {
      description:
        'List the products one Shopee shop sells, with sorting and paging. Returns names, prices, units sold, ' +
        "ratings, product IDs, and URLs. Use it to browse a seller's catalogue after search_products or get_shop_info.",
      inputSchema: {
        shopId: numericId('Numeric shop ID'),
        page: z.number().int().min(1).default(1).describe('Page number (default: 1)'),
        limit: limitArg(60, 20, 'results to show from the page'),
        sort: z
          .enum(['popular', 'newest', 'top_sales', 'price_low', 'price_high'])
          .default('popular')
          .describe('Sort order (default: popular)'),
      },
      annotations: READ_ONLY,
    },
    ({ shopId, page, limit, sort }) =>
      cached(['shop-products', shopId, page, limit, sort], async () => {
        // /shop/<id>/search redirects here; going direct saves a hop.
        const data = await shopeeCapture<SearchItemsResponse>(
          shopeeUrl(buildSearchPath({ shop: shopId }, page, sort)),
          'search/search_items',
        );

        const items = flattenSearchItems(data.items);
        if (items.length === 0) {
          return `No products found for shop \`${shopId}\`${page > 1 ? ` on page ${page}` : ''}.`;
        }
        return formatResultList(items, {
          title: `🏪 Products from shop \`${shopId}\``,
          page,
          limit,
          totalCount: data.total_count ?? 0,
          nomore: data.nomore,
        });
      }),
  );
}
