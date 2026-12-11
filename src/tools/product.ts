import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { shopeeCapture, shopeeUrl } from '../api/client.js';
import { BASE_URL, CURRENCY } from '../browser/session.js';
import { cached } from '../utils/cache.js';
import { ToolError } from '../utils/errors.js';
import {
  amount,
  asNumber,
  asText,
  formatCount,
  formatPrice,
  formatPriceRange,
  truncate,
} from '../utils/format.js';
import { shopBadges } from './shop.js';
import { READ_ONLY, parseProductRef, productArgs, requireProductIds, tool } from './shared.js';
import type { ProductIds } from './shared.js';
import type {
  PdpResponse,
  PdpPriceValue,
  PdpProductPrice,
  PdpAttribute,
  PdpItem,
  PdpTierVariation,
  PdpShipping,
  PdpShop,
} from '../api/types.js';

/** Render a PDP price value, which is either a single price or a range. */
export function priceText(p: PdpPriceValue, currency: string): string {
  return formatPriceRange(p.single_value, p.range_min, p.range_max, currency);
}

/**
 * Shopee's headline price can already include a shop voucher (shown on the page
 * as "with voucher"), which the buyer still has to claim and qualify for. This
 * splits it back into the price anyone pays and the price with the voucher.
 * Item-level only: Shopee reports it for one variant, not per variant.
 */
export function voucherPrice(
  pp: PdpProductPrice,
): { price: number; withVoucher: number; code?: string } | undefined {
  const voucher = pp.final_price_info?.final_price_vouchers?.shop_voucher;
  const withVoucher = pp.price.single_value;
  if (!voucher?.voucher_discount || withVoucher < 0) return undefined;
  return {
    price: withVoucher + voucher.voucher_discount,
    withVoucher,
    code: voucher.voucher_code ?? undefined,
  };
}

/**
 * The listing's real variation axes. Single-SKU listings can carry a placeholder
 * tier whose only option is "" (issue #57), which is nothing a buyer can pick.
 */
export function optionTiers(item: PdpItem): PdpTierVariation[] {
  return (item.tier_variations ?? []).filter((t) => t.options?.some((o) => o.trim()));
}

/**
 * Real spec rows only. Shopee mixes in synthetic rows (stock labels) with a
 * null id, and fills blank specs with "-".
 */
export function specLines(attrs: PdpAttribute[] | null | undefined, max = 12): string[] {
  return (attrs ?? [])
    .filter((a) => a.id !== null && a.id !== undefined && a.value && a.value.trim() !== '-')
    .slice(0, max)
    .map((a) => `  • ${a.name}: ${a.value}`);
}

/** Shipping origin, fee range, free-shipping threshold and the fastest delivery estimate. */
export function shippingLines(ship: PdpShipping | null | undefined, currency: string): string[] {
  if (!ship) return [];
  const lines: string[] = [];
  const from = ship.shipping_fee_info?.ship_from_location;
  if (from) lines.push(`  📍 Ships from: ${from}`);

  const fee = ship.shipping_fee_info?.price;
  if (fee) {
    // A single_value of -1 means "see the range"; a 0-0 range is free.
    if (fee.single_value >= 0)
      lines.push(`  💸 Shipping fee: ${formatPrice(fee.single_value, currency)}`);
    else if (fee.range_max > 0) lines.push(`  💸 Shipping fee: ${priceText(fee, currency)}`);
  }

  const min = ship.free_shipping?.min_spend;
  if (ship.free_shipping?.has_fss && min && min.single_value > 0) {
    lines.push(`  🚚 Free shipping on orders over ${formatPrice(min.single_value, currency)}`);
  }

  for (const ch of (ship.ungrouped_channel_infos ?? []).slice(0, 3)) {
    const edt = ch.channel_delivery_info?.edt_text;
    if (edt) lines.push(`  🕒 ${ch.name}: ${edt}`);
  }
  return lines;
}

/** One-glance seller summary from the shop block bundled with the listing. */
export function sellerLines(shop: PdpShop | null | undefined): string[] {
  if (!shop) return [];

  const stats = [
    shop.rating_star ? `⭐ ${shop.rating_star.toFixed(1)}` : '',
    shop.response_rate !== undefined ? `💬 ${shop.response_rate}% response` : '',
    shop.follower_count !== undefined ? `👥 ${formatCount(shop.follower_count)} followers` : '',
  ].filter(Boolean);
  return [
    `  🏪 ${shop.name}${shopBadges(shop)} · Shop ID \`${shop.shopid}\``,
    stats.length ? `  ${stats.join(' | ')}` : '',
    shop.vacation ? '  🏖 Seller is on vacation, so orders may be delayed' : '',
  ].filter(Boolean);
}

/** get_product_detail's structured output. Money is in whole currency units. */
export const productShape = {
  shopId: z.string(),
  itemId: z.string(),
  url: z.string(),
  title: z.string(),
  currency: z.string().describe('ISO code, e.g. IDR'),
  price: z.number().describe('Current price before any voucher; the lowest when variants differ'),
  priceMax: z.number().nullable().describe('Highest variant price, when variants differ'),
  priceBeforeDiscount: z.number().nullable(),
  discountPercent: z.number().nullable(),
  priceWithVoucher: z.number().nullable().describe('Price with the shop voucher Shopee advertises'),
  voucherCode: z.string().nullable(),
  rating: z.number().nullable().describe('Average stars, 0-5'),
  ratingCount: z.number().nullable(),
  sold: z.string().nullable().describe('Units sold as Shopee displays it, e.g. "1,2rb"'),
  stock: z.number().nullable(),
  brand: z.string().nullable(),
  condition: z.enum(['new', 'used', 'unknown']),
  categories: z.array(z.string()),
  variantCount: z.number(),
  shopName: z.string().nullable(),
  shopRating: z.number().nullable(),
  shopeeMall: z.boolean(),
  shipsFrom: z.string().nullable(),
  shippingFee: z.number().nullable().describe('Lowest shipping fee to the saved address'),
  freeShipping: z.boolean(),
};
export type ProductSummary = z.infer<z.ZodObject<typeof productShape>>;

/** The facts of a listing, normalised: what the text is rendered from and compare_products reads. */
export function summarizeProduct(data: NonNullable<PdpResponse['data']>): ProductSummary {
  const { item, product_price: pp, product_review: review, shop_detailed: shop } = data;
  const voucher = voucherPrice(pp);
  // Same rule as formatPriceRange: a range is two distinct, real bounds.
  const { single_value, range_min, range_max } = pp.price;
  const ranged = !voucher && range_min >= 0 && range_max > range_min;
  const price = amount(ranged ? range_min : (voucher?.price ?? single_value)) ?? 0;
  const before = amount(pp.price_before_discount?.single_value);
  const fee = data.product_shipping?.shipping_fee_info?.price;
  return {
    shopId: String(item.shop_id),
    itemId: String(item.item_id),
    url: `${BASE_URL}/product/${item.shop_id}/${item.item_id}`,
    title: asText(item.title) ?? '',
    // Shopee omits the currency on some regions' responses; fall back to the
    // one implied by SHOPEE_DOMAIN rather than assuming Indonesia.
    currency: asText(item.currency) ?? CURRENCY,
    price,
    priceMax: ranged ? amount(range_max) : null,
    priceBeforeDiscount: before !== null && before > price ? before : null,
    discountPercent:
      before !== null && before > price ? Math.round((1 - price / before) * 100) : null,
    priceWithVoucher: amount(voucher?.withVoucher),
    voucherCode: asText(voucher?.code),
    rating: asNumber(item.item_rating?.rating_star) || null,
    ratingCount: asNumber(review?.total_rating_count) ?? asNumber(review?.cmt_count),
    sold:
      asText(review?.sold_count_display) ??
      asText(review?.historical_sold_display) ??
      asText(review?.global_sold_display),
    stock: asNumber(item.stock) ?? asNumber(item.normal_stock),
    brand: asText(item.brand),
    condition: item.condition === 1 ? 'new' : item.condition ? 'used' : 'unknown',
    categories: (item.categories ?? []).flatMap((c) => asText(c.display_name) ?? []),
    variantCount: optionTiers(item).length ? (item.models?.length ?? 0) : 0,
    shopName: asText(shop?.name),
    shopRating: asNumber(shop?.rating_star) || null,
    shopeeMall: Boolean(shop?.is_official_shop ?? item.is_official_shop),
    shipsFrom: asText(data.product_shipping?.shipping_fee_info?.ship_from_location),
    shippingFee: fee ? (amount(fee.single_value) ?? amount(fee.range_min)) : null,
    freeShipping: Boolean(item.is_free_shipping),
  };
}

const CONDITION_LABEL = { new: 'New', used: 'Used', unknown: 'Unknown' } as const;

export function formatProduct(data: NonNullable<PdpResponse['data']>, p: ProductSummary): string {
  const { item } = data;
  const money = (n: number): string => formatPrice(n * 100000, p.currency);
  const price = p.priceMax === null ? money(p.price) : `${money(p.price)} – ${money(p.priceMax)}`;
  const lines: string[] = [
    `📦 **${p.title}**`,
    '',
    `💰 **Price:** ${price}` +
      (p.priceBeforeDiscount !== null
        ? ` ~~${money(p.priceBeforeDiscount)}~~ (-${p.discountPercent}%)`
        : ''),
    p.priceWithVoucher !== null
      ? `🎟 **With shop voucher:** ${money(p.priceWithVoucher)}` +
        (p.voucherCode ? ` (code \`${p.voucherCode}\`)` : '')
      : '',
    '',
    `📊 **Stats:**`,
    `  ⭐ Rating: ${p.rating ? p.rating.toFixed(2) : 'N/A'}${p.ratingCount ? ` (${formatCount(p.ratingCount)} reviews)` : ''}`,
    p.sold ? `  ✅ Sold: ${p.sold}` : '',
    '',
    `📋 **Details:**`,
    p.brand ? `  🏷 Brand: ${p.brand}` : '',
    `  🆕 Condition: ${CONDITION_LABEL[p.condition]}`,
    p.categories.length ? `  🗂 Category: ${p.categories.join(' › ')}` : '',
    p.stock !== null ? `  📦 Stock: ${formatCount(p.stock)}` : '',
    p.freeShipping ? `  🚚 Free shipping` : '',
    `  📍 Location: ${item.shop_location || 'N/A'}`,
    `  🆔 Item ID: \`${p.itemId}\` | Shop ID: \`${p.shopId}\``,
  ].filter((l) => l !== '');

  const specs = specLines(data.product_attributes?.attrs);
  if (specs.length) lines.push('', '🧾 **Specs:**', ...specs);
  const shipping = shippingLines(data.product_shipping, p.currency);
  if (shipping.length) lines.push('', '🚚 **Shipping:**', ...shipping);
  const seller = sellerLines(data.shop_detailed);
  if (seller.length) lines.push('', '🏪 **Seller:**', ...seller);
  if (item.models && item.models.length > 1) {
    lines.push(
      '',
      `🎚 ${item.models.length} variants. Use get_product_variants for per-variant prices.`,
    );
  }
  if (item.description) {
    lines.push(
      '',
      '📝 **Description:**',
      truncate(item.description.replace(/\n+/g, ' ').trim(), 400),
    );
  }
  lines.push('', `🔗 ${p.url}`);
  return lines.join('\n');
}

/** Load one listing: its rendered text and its facts. Cached like every read. */
export function fetchProduct({ shopId, itemId }: ProductIds) {
  return cached(['product', shopId, itemId], async () => {
    const pageUrl = shopeeUrl(`/product/${shopId}/${itemId}`);
    const { data } = await shopeeCapture<PdpResponse>(pageUrl, 'pdp/get_pc');
    if (!data?.item || !data.product_price) {
      throw new ToolError('Could not read product data. Check the shopId/itemId or URL.');
    }
    const summary = summarizeProduct(data);
    return { text: formatProduct(data, summary), data: summary };
  });
}

/** A side-by-side table of listings, one column each, plus which is cheapest. */
export function formatComparison(products: ProductSummary[]): string {
  const money = (p: ProductSummary, n: number | null): string =>
    n === null ? 'n/a' : formatPrice(n * 100000, p.currency);
  const rows: Array<[string, (p: ProductSummary) => string]> = [
    ['Product', (p) => truncate(p.title, 60).replaceAll('|', '/')],
    ['Price', (p) => money(p, p.price) + (p.priceMax === null ? '' : ` – ${money(p, p.priceMax)}`)],
    ['With shop voucher', (p) => money(p, p.priceWithVoucher)],
    [
      'Discount',
      (p) =>
        p.discountPercent === null
          ? 'n/a'
          : `-${p.discountPercent}% (was ${money(p, p.priceBeforeDiscount)})`,
    ],
    [
      'Rating',
      (p) =>
        p.rating === null
          ? 'n/a'
          : `⭐ ${p.rating.toFixed(2)}${p.ratingCount ? ` (${formatCount(p.ratingCount)})` : ''}`,
    ],
    ['Sold', (p) => p.sold ?? 'n/a'],
    ['Stock', (p) => (p.stock === null ? 'n/a' : formatCount(p.stock))],
    [
      'Shop',
      (p) =>
        (p.shopName ?? 'n/a').replaceAll('|', '/') +
        (p.shopeeMall ? ' [Shopee Mall]' : '') +
        (p.shopRating === null ? '' : ` ⭐ ${p.shopRating.toFixed(1)}`),
    ],
    [
      'Shipping',
      (p) =>
        [
          p.freeShipping
            ? 'free shipping'
            : p.shippingFee === null
              ? ''
              : `from ${money(p, p.shippingFee)}`,
          p.shipsFrom ? `ships from ${p.shipsFrom}` : '',
        ]
          .filter(Boolean)
          .join(', ') || 'n/a',
    ],
    ['Link', (p) => p.url],
  ];
  // The lowest price a buyer can actually reach, voucher included.
  const best = (p: ProductSummary): number => p.priceWithVoucher ?? p.price;
  const cheapest = products.reduce((a, b) => (best(b) < best(a) ? b : a));
  return [
    `⚖️ **Comparing ${products.length} products**`,
    '',
    `| | ${products.map((_, i) => `#${i + 1}`).join(' | ')} |`,
    `|---|${products.map(() => '---').join('|')}|`,
    ...rows
      .map(([label, cell]) => [label, products.map(cell)] as const)
      .filter(([, cells]) => cells.some((c) => c !== 'n/a'))
      .map(([label, cells]) => `| ${label} | ${cells.join(' | ')} |`),
    '',
    `💰 Lowest price: #${products.indexOf(cheapest) + 1} at ${money(cheapest, best(cheapest))}` +
      (cheapest.priceWithVoucher === null ? '' : ' with its shop voucher') +
      '. Shipping is not included.',
  ].join('\n');
}

export function registerProductTools(server: McpServer): void {
  tool(
    server,
    'compare_products',
    {
      description:
        'Compare 2-5 Shopee products side by side: price, voucher price, discount, rating, units sold, stock, shop and shipping, ' +
        'and which is cheapest. Each product is one page load, so two or three compare fastest.',
      inputSchema: {
        products: z
          .array(z.string())
          .min(2)
          .max(5)
          .describe(
            `The products, each as a product URL or "shopId/itemId", e.g. ["78730497/47060432055", "${BASE_URL}/product/1/2"]`,
          ),
      },
      outputSchema: { products: z.array(z.object(productShape)) },
      annotations: READ_ONLY,
    },
    async ({ products }) => {
      const ids = products.map((ref) => {
        const parsed = parseProductRef(ref);
        if (!parsed) {
          throw new ToolError(`"${ref}" is not a product URL or a "shopId/itemId" pair.`);
        }
        return parsed;
      });
      // ponytail: one after another through the single shared page, ~5-10s each.
      // Past five this outruns a client's request timeout; it would need a second page.
      const summaries: ProductSummary[] = [];
      for (const id of ids) summaries.push((await fetchProduct(id)).data);
      return { text: formatComparison(summaries), data: { products: summaries } };
    },
  );

  tool(
    server,
    'get_product_detail',
    {
      description:
        'Get one Shopee product: title, price, discount, voucher price, brand, condition, category, rating, stock, specs, ' +
        'shipping (origin, fee, free-shipping threshold, delivery estimate), a seller summary, and the description. ' +
        'Pass shopId and itemId from search_products, or a product URL. For per-variant prices, use get_product_variants.',
      inputSchema: productArgs,
      outputSchema: productShape,
      annotations: READ_ONLY,
    },
    (args) => fetchProduct(requireProductIds(args)),
  );
}
