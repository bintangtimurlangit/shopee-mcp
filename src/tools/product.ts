import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { shopeeCapture, shopeeUrl } from '../api/client.js';
import { BASE_URL, CURRENCY } from '../browser/session.js';
import { cached } from '../utils/cache.js';
import { ToolError } from '../utils/errors.js';
import { formatCount, formatPrice, formatPriceRange, truncate } from '../utils/format.js';
import { shopBadges } from './shop.js';
import { READ_ONLY, productArgs, requireProductIds, tool } from './shared.js';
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
    `  🏪 ${shop.name}${shopBadges(shop)} — Shop ID \`${shop.shopid}\``,
    stats.length ? `  ${stats.join(' | ')}` : '',
    shop.vacation ? '  🏖 Seller is on vacation — orders may be delayed' : '',
  ].filter(Boolean);
}

export function registerProductTools(server: McpServer): void {
  tool(
    server,
    'get_product_detail',
    {
      description:
        'Get details for a Shopee product: title, price (and discount), brand, condition, category, rating, stock, specs, ' +
        'shipping (origin, fee, free-shipping threshold, delivery estimate), seller summary, and description. ' +
        'Provide the numeric shopId + itemId (from search_products), or a full product URL.',
      inputSchema: productArgs,
      annotations: READ_ONLY,
    },
    async (args) => {
      const { shopId, itemId } = requireProductIds(args);
      return cached(['product', shopId, itemId], async () => {
        const pageUrl = shopeeUrl(`/product/${shopId}/${itemId}`);
        const data = await shopeeCapture<PdpResponse>(pageUrl, 'pdp/get_pc');

        const item = data.data?.item;
        const pp = data.data?.product_price;
        if (!item || !pp) {
          throw new ToolError('Could not read product data. Check the shopId/itemId or URL.');
        }

        // Shopee omits the currency on some regions' responses; fall back to the
        // one implied by SHOPEE_DOMAIN rather than assuming Indonesia.
        const currency = item.currency || CURRENCY;
        const voucher = voucherPrice(pp);
        const amount = voucher?.price ?? pp.price.single_value;
        const price = voucher ? formatPrice(amount, currency) : priceText(pp.price, currency);
        const before =
          pp.price_before_discount && pp.price_before_discount.single_value > amount
            ? pp.price_before_discount
            : undefined;
        const discountPct = before ? Math.round((1 - amount / before.single_value) * 100) : 0;

        const review = data.data?.product_review;
        const conditionLabel = item.condition === 1 ? 'New' : item.condition ? 'Used' : 'Unknown';
        const rating = item.item_rating?.rating_star;
        const ratingCount = review?.total_rating_count ?? review?.cmt_count ?? 0;
        const soldText =
          review?.sold_count_display ??
          review?.historical_sold_display ??
          review?.global_sold_display;
        const breadcrumb = (item.categories ?? []).map((c) => c.display_name).join(' › ');
        const stock = item.stock ?? item.normal_stock ?? undefined;

        const lines: string[] = [
          `📦 **${item.title}**`,
          '',
          `💰 **Price:** ${price}${before ? ` ~~${priceText(before, currency)}~~ (-${discountPct}%)` : ''}`,
          voucher
            ? `🎟 **With shop voucher:** ${formatPrice(voucher.withVoucher, currency)}` +
              (voucher.code ? ` (code \`${voucher.code}\`)` : '')
            : '',

          '',
          `📊 **Stats:**`,
          `  ⭐ Rating: ${rating ? rating.toFixed(2) : 'N/A'}${ratingCount ? ` (${formatCount(ratingCount)} reviews)` : ''}`,
          soldText ? `  ✅ Sold: ${soldText}` : '',
          '',
          `📋 **Details:**`,
          item.brand ? `  🏷 Brand: ${item.brand}` : '',
          `  🆕 Condition: ${conditionLabel}`,
          breadcrumb ? `  🗂 Category: ${breadcrumb}` : '',
          stock !== undefined && stock !== null ? `  📦 Stock: ${formatCount(stock)}` : '',
          item.is_free_shipping ? `  🚚 Free shipping` : '',
          `  📍 Location: ${item.shop_location || 'N/A'}`,
          `  🆔 Item ID: \`${item.item_id}\` | Shop ID: \`${item.shop_id}\``,
        ].filter((l) => l !== '');

        const specs = specLines(data.data?.product_attributes?.attrs);
        if (specs.length) lines.push('', '🧾 **Specs:**', ...specs);
        const shipping = shippingLines(data.data?.product_shipping, currency);
        if (shipping.length) lines.push('', '🚚 **Shipping:**', ...shipping);
        const seller = sellerLines(data.data?.shop_detailed);
        if (seller.length) lines.push('', '🏪 **Seller:**', ...seller);
        if (item.models && item.models.length > 1) {
          lines.push(
            '',
            `🎚 ${item.models.length} variants — use get_product_variants for per-variant prices.`,
          );
        }

        if (item.description) {
          lines.push(
            '',
            '📝 **Description:**',
            truncate(item.description.replace(/\n+/g, ' ').trim(), 400),
          );
        }
        lines.push('', `🔗 ${BASE_URL}/product/${item.shop_id}/${item.item_id}`);
        return lines.join('\n');
      });
    },
  );
}
