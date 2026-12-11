/**
 * EXPERIMENTAL checkout preview (account mode): what chosen cart lines would
 * cost, as Shopee's own checkout page computes it, without ordering anything.
 *
 * The rules that keep it from buying or leaking, enforced here:
 *  - Nothing on /checkout is ever clicked (Place Order sits there). The page is
 *    left as soon as its checkout/get response is read.
 *  - Lines are ticked with the cart page's own checkboxes, and the cart's ticks
 *    are put back as they were afterwards.
 *  - Only the fields of CheckoutPreview leave this module. The response also
 *    holds the buyer's address, phone, name and payment method; none of it is read.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { checkShopeeJson, shopeeCaptureAll, shopeeUrl } from '../api/client.js';
import { CURRENCY, clickButton, waitForCollected } from '../browser/session.js';
import type { CollectedResponse } from '../browser/session.js';
import { registerAccountTool } from '../account-mode.js';
import { NotedError, ToolError } from '../utils/errors.js';
import { formatPrice } from '../utils/format.js';
import { numericId, tool } from './shared.js';
import { lineUpdates, rowOf, useControl } from './cart.js';
import type { CartItem, CartResponse } from './cart.js';

// ─── Choosing and ticking cart lines ─────────────────────────────────────────

export type CheckoutSelection =
  'selected' | Array<{ shopId: string; itemId: string; modelId?: string }>;

/** A cart line, identified the way its checkbox acts on it. */
export const lineKey = (l: CartItem): string => `${l.shopid}/${l.itemid}/${l.modelid ?? 0}`;

export const cartLines = (cart: CartResponse): CartItem[] =>
  (cart.data?.cart_blocks ?? []).flatMap((b) => b.items ?? []);

/** The lines to preview. Refuses anything that is not exactly one cart line. */
export function linesToPreview(lines: CartItem[], selection: CheckoutSelection): CartItem[] {
  if (selection === 'selected') {
    const ticked = lines.filter((l) => l.checkout);
    if (!ticked.length) {
      throw new ToolError(
        'No cart lines are ticked. Pass `items` to choose which lines to preview. Nothing was changed.',
      );
    }
    return ticked;
  }
  return selection.map(({ shopId, itemId, modelId }) => {
    const matches = lines.filter(
      (l) =>
        String(l.shopid) === shopId &&
        String(l.itemid) === itemId &&
        (modelId === undefined || String(l.modelid) === modelId),
    );
    if (!matches.length) {
      throw new ToolError(
        `Item ${shopId}/${itemId}${modelId ? ` (model_id ${modelId})` : ''} is not in your cart. ` +
          'preview_checkout only prices cart lines (see get_cart). Nothing was changed.',
      );
    }
    if (matches.length > 1) {
      throw new ToolError(
        `Item ${itemId} is in your cart in ${matches.length} variants. Pass its \`modelId\` from get_cart. Nothing was changed.`,
      );
    }
    return matches[0];
  });
}

/** Lines whose checkbox must be clicked so that exactly `want` is ticked. */
export const togglesFor = (lines: CartItem[], want: Set<string>): CartItem[] =>
  lines.filter((l) => Boolean(l.checkout) !== want.has(lineKey(l)));

const CHECKOUT_BUTTON = '^(check ?out|結帳|结账|去買單|去买单)( ?\\(\\d+\\))?$';

const responsesTo = (got: CollectedResponse[], path: string): CollectedResponse[] =>
  got.filter((c) => new URL(c.url).pathname.endsWith(path));

/** Accepted cart/update calls that left this line's checkbox in the `ticked` state. */
export const selectionUpdates = (
  got: CollectedResponse[],
  line: CartItem,
  ticked: boolean,
): number =>
  lineUpdates(got, line, '4').filter((e) => e.checkout === undefined || e.checkout === ticked)
    .length;

/** Every click in this module goes through here, so none can land on the checkout page. */
function assertOffCheckout(page: Page): void {
  if (new URL(page.url()).pathname.startsWith('/checkout')) {
    throw new Error('Refusing to click anything on the checkout page.');
  }
}

/** Click one line's own checkbox and wait for the cart/update that confirms it. */
async function toggleLine(
  page: Page,
  got: CollectedResponse[],
  line: CartItem,
  lines: CartItem[],
): Promise<boolean> {
  assertOffCheckout(page);
  const want = !line.checkout;
  const before = selectionUpdates(got, line, want);
  const { clicked } = await useControl(page, { line: rowOf(line, lines), act: 'click' });
  return (
    clicked && (await waitForCollected(got, (c) => selectionUpdates(c, line, want) > before, 12000))
  );
}

const RESTORE_FAILED =
  "⚠️ Could not confirm that your cart's ticked lines are back as they were. Check them in the cart.";

/**
 * Put the ticks back and confirm they held: read the cart, click the lines that
 * differ from `ticked`, and read it again. A click Shopee acknowledged is not
 * proof, so only a read that needs no clicks counts as restored.
 */
export async function restoreTicks(
  read: () => Promise<CartItem[] | undefined>,
  toggle: (line: CartItem, lines: CartItem[]) => Promise<boolean>,
  ticked: Set<string>,
): Promise<boolean> {
  for (let round = 0; ; round++) {
    const lines = await read();
    if (!lines) return false;
    const off = togglesFor(lines, ticked);
    if (!off.length) return true;
    if (round === 2) return false;
    for (const line of off) if (!(await toggle(line, lines))) break;
  }
}

/** Leave whatever page this is for the cart, and tick exactly the lines that were ticked before. */
async function restoreSelection(
  page: Page,
  got: CollectedResponse[],
  ticked: Set<string>,
): Promise<string> {
  const read = async (): Promise<CartItem[] | undefined> => {
    const seen = responsesTo(got, '/cart/get').length;
    await page.goto(shopeeUrl('/cart'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForCollected(got, (c) => responsesTo(c, '/cart/get').length > seen, 30000);
    const fresh = responsesTo(got, '/cart/get')[seen];
    if (!fresh) return undefined;
    await page.waitForTimeout(1500);
    return cartLines(fresh.json as CartResponse);
  };
  try {
    const restored = await restoreTicks(
      read,
      (line, lines) => toggleLine(page, got, line, lines),
      ticked,
    );
    return restored ? '' : RESTORE_FAILED;
  } catch {
    return RESTORE_FAILED;
  }
}

// ─── Reading checkout/get ────────────────────────────────────────────────────

interface CheckoutGetResponse {
  error?: number | null;
  error_msg?: string;
  checkout_price_data?: {
    price_breakdown?: Array<{ id?: string; name?: string; value?: number }> | null;
    merchandise_subtotal?: number;
    shipping_subtotal?: number;
    buyer_service_fee?: number;
    insurance_subtotal?: number;
    total_payable?: number;
  } | null;
  promotion_data?: {
    use_coins?: boolean;
    coin_info?: { coin_used?: number } | null;
    voucher_info?: { voucher_code?: string | null; discount_value?: number } | null;
  } | null;
  shoporders?: Array<{
    shop?: { shop_name?: string };
    items?: Array<{
      name?: string;
      model_name?: string | null;
      quantity?: number;
      price?: number;
      insurances?: Array<{ name?: string; premium?: number; selected?: boolean }> | null;
    }> | null;
    shipping_fee?: number;
  }> | null;
  shipping_orders?: Array<{
    shoporder_indexes?: number[] | null;
    selected_logistic_channelid?: number;
    logistics?: {
      logistic_channels?: Record<
        string,
        {
          channel_data?: { name?: string } | null;
          delivery_data?: { min_days?: number; max_days?: number } | null;
        }
      > | null;
    } | null;
  }> | null;
  can_checkout?: boolean;
}

/** Everything preview_checkout reports. Money is raw (× 100000). Nothing personal fits here. */
export interface CheckoutPreview {
  shops: Array<{
    name: string;
    items: Array<{ name: string; variant: string | null; quantity: number; price: number }>;
    shippingFee: number;
    courier: string | null;
    deliveryDays: string | null;
  }>;
  breakdown: Array<{ label: string; amount: number }>;
  /** Damage protection Shopee ticked by default, already in the total. */
  protection: { name: string; amount: number } | null;
  coinsUsed: number;
  voucher: { code: string | null; discount: number } | null;
  totalPayable: number;
  canCheckout: boolean;
}

const BREAKDOWN_LABELS: Record<string, string> = {
  merchandise_total: 'Merchandise subtotal',
  estimated_shipping_fee: 'Shipping',
  buyer_service_fee: 'Service fee',
  insurance_price_before_discount: 'Damage protection',
  insurance_discount: 'Damage protection discount',
};

/** Copy out the whitelisted fields. The address, phone, name and payment data are never read. */
export function checkoutPreviewFrom(res: CheckoutGetResponse): CheckoutPreview {
  const d = res;
  const price = d.checkout_price_data ?? {};
  const shoporders = d.shoporders ?? [];

  const shops = shoporders.map((so, i) => {
    const shipping = (d.shipping_orders ?? []).find((s) => s.shoporder_indexes?.includes(i));
    const channel =
      shipping?.selected_logistic_channelid !== undefined
        ? shipping.logistics?.logistic_channels?.[String(shipping.selected_logistic_channelid)]
        : undefined;
    const { min_days: min, max_days: max } = channel?.delivery_data ?? {};
    return {
      name: so.shop?.shop_name ?? 'Shop',
      items: (so.items ?? []).map((it) => ({
        name: it.name ?? 'Item',
        variant: it.model_name || null,
        quantity: it.quantity ?? 1,
        price: it.price ?? 0,
      })),
      shippingFee: so.shipping_fee ?? 0,
      courier: channel?.channel_data?.name ?? null,
      deliveryDays:
        min && max
          ? min === max
            ? `${min} day${min === 1 ? '' : 's'}`
            : `${min}-${max} days`
          : null,
    };
  });

  const breakdown = (price.price_breakdown ?? [])
    .filter((b) => b.value)
    .map((b) => ({
      label: BREAKDOWN_LABELS[b.id ?? ''] ?? b.name ?? b.id ?? 'Other',
      amount: b.value ?? 0,
    }));
  const fallback: Array<[string, number | undefined]> = [
    ['Merchandise subtotal', price.merchandise_subtotal],
    ['Shipping', price.shipping_subtotal],
    ['Service fee', price.buyer_service_fee],
    ['Damage protection', price.insurance_subtotal],
  ];

  const chosen = shoporders
    .flatMap((so) => so.items ?? [])
    .flatMap((it) => (it.insurances ?? []).filter((ins) => ins.selected));
  const promo = d.promotion_data;
  const voucherDiscount = promo?.voucher_info?.discount_value ?? 0;

  return {
    shops,
    breakdown: breakdown.length
      ? breakdown
      : fallback.flatMap(([label, amount]) => (amount ? [{ label, amount }] : [])),
    protection: chosen.length
      ? {
          name: chosen[0].name ?? 'Damage protection',
          amount: chosen.reduce((sum, ins) => sum + (ins.premium ?? 0), 0),
        }
      : null,
    coinsUsed: promo?.use_coins ? (promo.coin_info?.coin_used ?? 0) : 0,
    voucher:
      voucherDiscount > 0
        ? { code: promo?.voucher_info?.voucher_code ?? null, discount: voucherDiscount }
        : null,
    totalPayable: price.total_payable ?? 0,
    canCheckout: d.can_checkout !== false,
  };
}

const signed = (raw: number, currency: string): string =>
  raw < 0 ? `-${formatPrice(-raw, currency)}` : formatPrice(raw, currency);

export function formatCheckoutPreview(p: CheckoutPreview, currency: string): string {
  const lines = ['🧾 **Checkout preview**', ''];
  for (const shop of p.shops) {
    lines.push(`🏪 **${shop.name}**`);
    for (const it of shop.items) {
      lines.push(
        `  • ${it.name}${it.variant ? ` (${it.variant})` : ''}: ${it.quantity} × ${formatPrice(it.price, currency)}`,
      );
    }
    const courier = [shop.courier, shop.deliveryDays].filter(Boolean).join(', ');
    lines.push(
      `  🚚 Shipping${courier ? ` (${courier})` : ''}: ${formatPrice(shop.shippingFee, currency)}`,
      '',
    );
  }
  lines.push('💰 **Price breakdown**');
  for (const b of p.breakdown) lines.push(`  ${b.label}: ${signed(b.amount, currency)}`);
  lines.push(`  **Total payable: ${formatPrice(p.totalPayable, currency)}**`, '');

  if (p.voucher) {
    lines.push(
      `🎟 Voucher applied${p.voucher.code ? ` (\`${p.voucher.code}\`)` : ''}: -${formatPrice(p.voucher.discount, currency)}`,
    );
  }
  lines.push(p.coinsUsed ? `🪙 ${p.coinsUsed} Shopee Coins applied` : '🪙 No Shopee Coins applied');
  if (p.protection) {
    lines.push(
      `⚠️ Shopee pre-ticks damage protection ("${p.protection.name}", ${formatPrice(p.protection.amount, currency)}) ` +
        'on its checkout page, and the total above includes it. Untick it there if you do not want it.',
    );
  }
  if (!p.canCheckout) {
    lines.push('⚠️ Shopee would not accept this order as it stands; its checkout page says why.');
  }
  lines.push(
    '',
    'Shipping uses your saved default address and courier. Nothing was ordered or paid.',
  );
  return lines.join('\n');
}

// ─── The tool ────────────────────────────────────────────────────────────────

async function previewCheckout(selection: CheckoutSelection): Promise<string> {
  let preview: CheckoutPreview | undefined;
  let restoreNote = '';
  let failure: unknown;

  try {
    await shopeeCaptureAll(shopeeUrl('/cart'), {
      apiMatches: ['cart/get', 'cart/update', 'checkout/get'],
      interact: async (page, got) => {
        await waitForCollected(got, (c) => responsesTo(c, '/cart/get').length > 0, 30000);
        const first = responsesTo(got, '/cart/get')[0];
        if (!first) throw new ToolError('The cart did not load. Nothing was changed.');
        await checkShopeeJson(first.json, 'cart/get');
        const lines = cartLines(first.json as CartResponse);
        const wasTicked = new Set(lines.filter((l) => l.checkout).map(lineKey));
        const want = new Set(linesToPreview(lines, selection).map(lineKey));
        // Give React a moment to paint the rows the payload describes.
        await page.waitForTimeout(1500);

        try {
          for (const line of togglesFor(lines, want)) {
            if (!(await toggleLine(page, got, line, lines))) {
              throw new ToolError(
                `Could not tick "${line.name}" in the cart. Nothing was ordered.`,
              );
            }
          }
          await page.waitForTimeout(1000);
          assertOffCheckout(page);
          if (!(await clickButton(page, CHECKOUT_BUTTON))) {
            throw new ToolError(
              'Could not find an enabled Checkout button in the cart. Nothing was ordered.',
            );
          }
          await waitForCollected(got, (c) => responsesTo(c, '/checkout/get').length > 0, 30000);
          const hit = responsesTo(got, '/checkout/get')[0];
          if (!hit)
            throw new ToolError('Shopee did not open its checkout page. Nothing was ordered.');
          await checkShopeeJson(hit.json, 'checkout/get');
          preview = checkoutPreviewFrom(hit.json as CheckoutGetResponse);
        } catch (e) {
          failure = e;
        }
        restoreNote = await restoreSelection(page, got, wasTicked);
      },
    });
  } catch (e) {
    // Thrown before anything was ticked, or by the capture after the restore ran.
    failure = e;
  }

  // Whatever went wrong, a cart left with different ticks has to be said.
  if (failure) throw restoreNote ? new NotedError(failure, restoreNote) : failure;
  if (!preview) throw new ToolError('Shopee returned no checkout data. Nothing was ordered.');
  return formatCheckoutPreview(preview, CURRENCY) + (restoreNote ? `\n${restoreNote}` : '');
}

export function registerCheckoutTools(server: McpServer): void {
  registerAccountTool(
    tool(
      server,
      'preview_checkout',
      {
        description:
          "[Experimental, account] Price cart lines the way Shopee's checkout page does, without placing an order: " +
          'merchandise subtotal, shipping per shop (courier and delivery days), service fee, damage protection, ' +
          'vouchers and coins applied, and the total payable. It ticks the chosen lines in the cart, opens the ' +
          'checkout page, reads the figures, leaves without clicking anything there, and puts the cart ticks back ' +
          'as they were. Shipping is priced to the saved default address. The items must already be in the cart ' +
          '(see get_cart).',
        inputSchema: {
          items: z
            .union([
              z.literal('selected'),
              z
                .array(
                  z.object({
                    shopId: numericId('Shop ID of the cart line (from get_cart)'),
                    itemId: numericId('Item ID of the cart line (from get_cart)'),
                    modelId: numericId(
                      'model_id of the cart line. Required when the item is in the cart in several variants.',
                    ).optional(),
                  }),
                )
                .min(1)
                .max(20),
            ])
            .describe(
              'The cart lines to price, or "selected" for the lines already ticked in the cart',
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      ({ items }) => previewCheckout(items),
    ),
  );
}
