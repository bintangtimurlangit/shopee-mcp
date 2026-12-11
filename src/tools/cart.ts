/**
 * EXPERIMENTAL cart tools (account mode — only offered while logged in; see
 * src/account-mode.ts).
 *
 * Every change goes through Shopee's own UI (the product page's Add to Cart,
 * the cart page's +/−/Delete) — never a hand-crafted request — and nothing here
 * ever checks out or pays.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { collectedJson, shopeeCapture, shopeeCaptureAll, shopeeUrl } from '../api/client.js';
import {
  BASE_URL,
  CURRENCY,
  clickButton,
  clickForResponse,
  exactly,
  waitForButton,
  waitForCollected,
} from '../browser/session.js';
import type { CollectedResponse } from '../browser/session.js';
import { registerAccountTool } from '../account-mode.js';
import { ToolError } from '../utils/errors.js';
import { formatPrice } from '../utils/format.js';
import { optionTiers } from './product.js';
import { numericId, productArgs, requireProductIds, tool } from './shared.js';
import type { ProductIds } from './shared.js';
import type { PdpItem, PdpModel, PdpResponse } from '../api/types.js';

// ─── get_cart ────────────────────────────────────────────────────────────────

export interface CartItem {
  itemid: number;
  shopid: number;
  modelid?: number;
  name: string;
  model_name?: string | null;
  price: number;
  price_before_discount?: number | null;
  quantity: number;
  item_stock?: number | null;
  currency?: string;
  /** Whether the line's checkbox is ticked, i.e. it would go to checkout. */
  checkout?: boolean;
}

export interface CartBlock {
  shops?: Array<{ shopname?: string; shopid: number }> | null;
  items?: CartItem[] | null;
}

export interface CartResponse {
  error?: number;
  error_msg?: string;
  data?: { cart_blocks?: CartBlock[] | null };
}

/** Render the cart grouped by shop, with a subtotal of the listed prices. */
export function formatCart(blocks: CartBlock[], fallbackCurrency: string): string {
  const groups = blocks.filter((b) => b.items?.length);
  if (groups.length === 0) return '🛒 Your Shopee cart is empty.';

  let count = 0;
  let subtotal = 0;
  let currency = fallbackCurrency;
  const lines: string[] = [];
  for (const b of groups) {
    lines.push(`🏪 **${b.shops?.[0]?.shopname ?? `Shop ${b.shops?.[0]?.shopid ?? '?'}`}**`);
    for (const it of b.items ?? []) {
      currency = it.currency || currency;
      count += it.quantity;
      subtotal += it.price * it.quantity;
      const variant = it.model_name ? ` (${it.model_name})` : '';
      lines.push(
        `  • ${it.name}${variant}`,
        `    ${it.quantity} × ${formatPrice(it.price, currency)}` +
          (it.modelid ? ` | model_id: \`${it.modelid}\`` : '') +
          ` | 🔗 ${BASE_URL}/product/${it.shopid}/${it.itemid}`,
      );
    }
    lines.push('');
  }
  lines.unshift(
    `🛒 **Shopee Cart**: ${count} item${count === 1 ? '' : 's'}, ${formatPrice(subtotal, currency)} before vouchers & shipping`,
    '',
  );
  return lines.join('\n').trim();
}

// ─── add_to_cart ─────────────────────────────────────────────────────────────

/** The option labels (one per tier) that select `model` on the product page. */
export function modelOptionLabels(item: PdpItem, model: PdpModel): string[] | null {
  const real = optionTiers(item);
  if (real.length === 0) return [];
  // tier_index is positional over every tier, placeholders included.
  const tiers = item.tier_variations ?? [];
  const indexes = model.extinfo?.tier_index ?? [];
  if (indexes.length !== tiers.length) return null;
  const picks = tiers.map((t, i) => (real.includes(t) ? t.options[indexes[i]] : ''));
  const valid = picks.every((l, i) => !real.includes(tiers[i]) || (l ?? '').trim() !== '');
  if (!valid) return null;
  // Shopee renders no selector for a tier with a single option: nothing to click.
  return picks.filter((_, i) => real.includes(tiers[i]) && tiers[i].options.length > 1);
}

const ADD_TO_CART = 'add to cart|masukkan keranjang|tambah ke keranjang|加入購物車|加入购物车';
const SELECT_API = 'cart_panel/select_variation_pc';
// Quantity steppers and the cart row's remove link, in the storefront languages
// the account tools support (English, Indonesian, Chinese).
const INCREASE = '^(increase|tambah|增加)$';
const DECREASE = '^(decrease|kurangi|減少|减少)$';
const DELETE = '^(delete|hapus|刪除|删除)$';

/**
 * Set the buy box quantity by clicking its "+" — the box itself is a React-owned
 * text input that ignores programmatic fills. Picking a variant re-renders the
 * box and resets it to 1, so this re-reads after every click and keeps going
 * until it shows the target; it throws rather than add a different quantity.
 */
async function setQuantity(page: Page, quantity: number): Promise<void> {
  const read = (): Promise<string | null> =>
    page.evaluate((pattern: string) => {
      const re = new RegExp(pattern, 'i');
      const plus = Array.from(document.querySelectorAll('button')).find((b) =>
        re.test((b.getAttribute('aria-label') ?? '').trim()),
      );
      return plus?.parentElement?.querySelector('input')?.value ?? null;
    }, INCREASE);
  let shown = await read();
  for (let attempt = 0; attempt < quantity + 5 && shown !== String(quantity); attempt++) {
    if (shown !== null && Number(shown) > quantity) break;
    if (!(await clickButton(page, INCREASE))) break;
    await page.waitForTimeout(350);
    shown = await read();
  }
  if (shown !== String(quantity)) {
    throw new ToolError(
      `Could not set the quantity to ${quantity} (the page shows ${shown ?? 'nothing'}; stock or a purchase limit may cap it). Nothing was added.`,
    );
  }
}

/** The variant to add: the one asked for, or the only one a single-SKU listing has. */
export function pickModel(item: PdpItem, modelId?: string): PdpModel | undefined {
  const models = item.models ?? [];
  if (!modelId && models.length > 1) {
    throw new ToolError(
      `This listing has ${models.length} variants. Call get_product_variants and pass the exact \`modelId\`. Nothing was added.`,
    );
  }
  const model = modelId ? models.find((m) => String(m.model_id) === modelId) : models[0];
  if (modelId && !model) {
    throw new ToolError(
      `model_id ${modelId} is not a variant of this listing. Call get_product_variants for valid IDs. Nothing was added.`,
    );
  }
  if (model?.has_stock === false) {
    throw new ToolError(`"${model.name}" is out of stock. Nothing was added.`);
  }
  return model;
}

/**
 * Add one product to the cart through the product page's own buy box: one page
 * load, then select the variant, set the quantity and click "Add to Cart" — and
 * only that; the solid "Buy Now" button, which heads into checkout, is never a
 * fallback.
 */
async function addToCart(ids: ProductIds, modelId: string | undefined, quantity: number) {
  const productUrl = shopeeUrl(`/product/${ids.shopId}/${ids.itemId}`);
  let summary = '';

  await shopeeCaptureAll(productUrl, {
    apiMatches: ['pdp/get_pc'],
    interact: async (page, got) => {
      const data = await collectedJson<PdpResponse>(got, 'pdp/get_pc', 30000);
      const item = data?.data?.item;
      if (!item) throw new ToolError('Could not read product data. Nothing was added.');

      const model = pickModel(item, modelId);
      const labels = model ? modelOptionLabels(item, model) : [];
      if (labels === null) {
        throw new ToolError("Could not map this variant to the page's options. Nothing was added.");
      }

      await waitForButton(page, ADD_TO_CART);
      // The buy box renders before React attaches its handlers; let it settle.
      await page.waitForTimeout(1500);
      for (const label of labels) {
        const selected = await clickForResponse(page, exactly(label), SELECT_API, 6000);
        if (selected === undefined) {
          throw new ToolError(
            `Could not select the "${label}" option on the page. Nothing was added.`,
          );
        }
        if (!selected) {
          throw new ToolError(`Shopee did not register the "${label}" option. Nothing was added.`);
        }
      }
      // Let the variant's own request land and re-render the buy box first.
      await page.waitForTimeout(1200);
      await setQuantity(page, quantity);

      // One attempt only: a second click could add the item twice.
      const added = await clickForResponse(page, ADD_TO_CART, '/api/v4/cart/add_to_cart', 15000, 1);
      if (added === undefined) {
        throw new ToolError('Could not find an enabled "Add to Cart" button. Nothing was added.');
      }
      if (!added) throw new ToolError('Shopee did not confirm the cart update.');
      const result = (await added.json()) as { error?: number; error_msg?: string };
      if (result.error) {
        throw new ToolError(
          `Shopee rejected the cart update: ${result.error_msg || `error ${result.error}`}`,
        );
      }

      // Belt and braces: confirm the page sent the variant we meant.
      const sentModel = /"modelid":(\d+)/.exec(added.request().postData() ?? '')?.[1];
      const variantNote =
        model && sentModel && sentModel !== String(model.model_id)
          ? `\n⚠️ Shopee recorded model_id ${sentModel}, not ${model.model_id}. Check your cart.`
          : '';
      const price = model?.price ?? data.data?.product_price.price.single_value;
      summary =
        [
          '✅ Added to your Shopee cart.',
          `📦 ${item.title}${model?.name ? ` (${model.name})` : ''}`,
          `🔢 Quantity: ${quantity}${price !== undefined ? ` × ${formatPrice(price, item.currency || CURRENCY)}` : ''}`,
          `🔗 ${productUrl}`,
          '',
          'No checkout or payment was performed.',
        ].join('\n') + variantNote;
    },
  });
  return summary;
}

// ─── cart page edits ─────────────────────────────────────────────────────────

/** Find one line in the cart payload by item and (optionally) variant. */
export function findCartItem(
  blocks: CartBlock[],
  itemId: string,
  modelId?: string,
): { matches: CartItem[]; item?: CartItem } {
  const matches = blocks
    .flatMap((b) => b.items ?? [])
    .filter(
      (it) =>
        String(it.itemid) === itemId && (modelId === undefined || String(it.modelid) === modelId),
    );
  return { matches, item: matches.length === 1 ? matches[0] : undefined };
}

/**
 * Click a control (a pattern such as INCREASE or DELETE) inside one cart row. The
 * row is found from the product link (…-i.<shopid>.<itemid>) and, when an item
 * sits in the cart in several variants, the row's "Variations:<name>" label.
 */
async function clickInCartRow(page: Page, line: CartItem, control: string): Promise<boolean> {
  return page.evaluate(
    ({ shopid, itemid, variant, control }) => {
      const re = new RegExp(control, 'i');
      const links = Array.from(document.querySelectorAll('a')).filter((a) =>
        (a.getAttribute('href') || '').includes(`i.${shopid}.${itemid}`),
      );
      for (const link of links) {
        let row: HTMLElement | null = link;
        for (let i = 0; i < 12 && row; i++) {
          const hasControls = Array.from(row.querySelectorAll('button')).some((b) =>
            re.test((b.getAttribute('aria-label') || b.textContent || '').trim()),
          );
          if (hasControls && row.querySelector('input')) break;
          row = row.parentElement;
        }
        if (!row) continue;
        if (variant && !(row.textContent || '').includes(variant)) continue;
        const btn = Array.from(row.querySelectorAll('button')).find((b) =>
          re.test((b.getAttribute('aria-label') || b.textContent || '').trim()),
        );
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      }
      return false;
    },
    { shopid: line.shopid, itemid: line.itemid, variant: line.model_name || '', control },
  );
}

/** cart/update calls that edited this item (action_type 1 = quantity, 2 = delete). */
const cartEdits = (got: CollectedResponse[], itemid: number): CollectedResponse[] =>
  got.filter(
    (c) =>
      c.url.includes('cart/update') &&
      /"action_type":[12]/.test(c.postData) &&
      c.postData.includes(`"itemid":${itemid}`),
  );

/** The largest quantity change applied in one call, one click at a time. */
const MAX_QUANTITY_STEP = 20;

export function registerCartTools(server: McpServer): void {
  registerAccountTool(
    tool(
      server,
      'get_cart',
      {
        description:
          '[Experimental, account] Read your Shopee cart: items grouped by shop, with variant, quantity, price, and ' +
          'model IDs. Changes nothing.',
        inputSchema: {},
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      async () => {
        const data = await shopeeCapture<CartResponse>(shopeeUrl('/cart'), 'cart/get');
        return formatCart(data.data?.cart_blocks ?? [], CURRENCY);
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'add_to_cart',
      {
        description:
          "[Experimental: changes your Shopee account] Add a product to your Shopee cart by clicking Shopee's own " +
          '"Add to Cart" button. Never checks out or pays. For a listing with variants, call get_product_variants ' +
          'first and pass the exact modelId. Without it, nothing is added. Call this only when the user asks for it.',
        inputSchema: {
          ...productArgs,
          modelId: numericId(
            'Exact model_id from get_product_variants. Required when the listing has variants.',
          ).optional(),
          quantity: z
            .number()
            .int()
            .min(1)
            .max(20)
            .default(1)
            .describe('Quantity to add, 1-20 (default: 1)'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      ({ modelId, quantity, ...product }) =>
        addToCart(requireProductIds(product), modelId, quantity),
    ),
  );

  registerAccountTool(
    tool(
      server,
      'update_cart_item',
      {
        description:
          '[Experimental: changes your Shopee account] Change the quantity of a line already in the cart, or remove it ' +
          "with quantity=0, by clicking the cart page's own plus, minus and Delete controls. Get itemId and modelId " +
          'from get_cart. Call this only when the user asks for it.',
        inputSchema: {
          itemId: numericId('Numeric item ID of the cart line (from get_cart)'),
          modelId: numericId(
            'model_id of the cart line (from get_cart). Required when the item is in the cart in several variants.',
          ).optional(),
          quantity: z
            .number()
            .int()
            .min(0)
            .max(999)
            .describe(
              `New quantity; 0 removes the line. Changes by at most ${MAX_QUANTITY_STEP} per call.`,
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ itemId, modelId, quantity }) => {
        let outcome: string | undefined;
        let line: CartItem | undefined;
        let applied = 0;

        await shopeeCaptureAll(shopeeUrl('/cart'), {
          apiMatches: ['cart/get', 'cart/update'],
          interact: async (page, got) => {
            const cart = await collectedJson<CartResponse>(got, 'cart/get', 30000);
            if (!cart) {
              throw new ToolError('The cart did not load. Nothing was changed.');
            }
            const { matches, item } = findCartItem(cart.data?.cart_blocks ?? [], itemId, modelId);
            if (matches.length === 0) {
              throw new ToolError(
                `Item ${itemId}${modelId ? ` (model_id ${modelId})` : ''} is not in your cart. Nothing was changed.`,
              );
            }
            if (!item) {
              throw new ToolError(
                `Item ${itemId} is in your cart in ${matches.length} variants. Pass the exact \`modelId\` from get_cart. Nothing was changed.`,
              );
            }
            line = item;
            // Give React a moment to paint the rows the payload describes.
            await page.waitForTimeout(1500);

            const diff = quantity - item.quantity;
            if (quantity === 0) {
              if (!(await clickInCartRow(page, item, DELETE))) {
                throw new ToolError(
                  "Could not find this line's Delete button. Nothing was changed.",
                );
              }
              await waitForCollected(got, (c) => cartEdits(c, item.itemid).length > 0, 12000);
              applied = cartEdits(got, item.itemid).length;
              return;
            }
            if (diff === 0) {
              outcome = `ℹ️ Quantity is already ${quantity}. Nothing was changed.`;
              return;
            }
            if (Math.abs(diff) > MAX_QUANTITY_STEP) {
              throw new ToolError(
                `That changes the quantity by ${Math.abs(diff)}; the limit is ${MAX_QUANTITY_STEP} per call. Nothing was changed.`,
              );
            }
            for (let n = 0; n < Math.abs(diff); n++) {
              const before = cartEdits(got, item.itemid).length;
              if (!(await clickInCartRow(page, item, diff > 0 ? INCREASE : DECREASE))) break;
              if (
                !(await waitForCollected(
                  got,
                  (c) => cartEdits(c, item.itemid).length > before,
                  12000,
                ))
              )
                break;
            }
            applied = cartEdits(got, item.itemid).length;
          },
        });

        if (outcome) return outcome;
        if (!line) throw new ToolError('Nothing was changed.');
        const name = `${line.name}${line.model_name ? ` (${line.model_name})` : ''}`;
        if (quantity === 0) {
          if (!applied) throw new ToolError(`Shopee did not confirm removing ${name}.`);
          return `🗑 Removed from your cart: ${name}`;
        }
        const target = Math.abs(quantity - line.quantity);
        const reached = line.quantity + Math.sign(quantity - line.quantity) * applied;
        return applied === target
          ? `✅ ${name}: quantity ${line.quantity} → ${quantity}`
          : `⚠️ ${name}: only reached quantity ${reached} of ${quantity} (stock or a purchase limit may cap it).`;
      },
    ),
  );
}
