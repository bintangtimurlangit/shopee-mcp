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
  pollUntil,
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
  const read = async (): Promise<string | null> =>
    (await useControl(page, { control: INCREASE, act: 'read' })).value;
  let shown = await read();
  for (let attempt = 0; attempt < quantity + 5 && shown !== String(quantity); attempt++) {
    if (shown !== null && Number(shown) > quantity) break;
    const before = shown;
    if (!(await clickButton(page, INCREASE))) break;
    await pollUntil(async () => (shown = await read()) !== before, {
      timeoutMs: 350,
      intervalMs: 50,
    });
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
 * What add_to_cart reports once Shopee has confirmed the add. It runs after the
 * item is in the cart, so it must not throw on a field Shopee left out: a failed
 * call here would be retried and add the item twice.
 */
export function formatAdded(
  data: PdpResponse['data'],
  model: PdpModel | undefined,
  quantity: number,
  productUrl: string,
  sentBody: string | null,
): string {
  const item = data?.item;
  // Belt and braces: confirm the page sent the variant we meant.
  const sentModel = /"modelid":(\d+)/.exec(sentBody ?? '')?.[1];
  const price = model?.price ?? data?.product_price?.price?.single_value;
  return [
    '✅ Added to your Shopee cart.',
    `📦 ${item?.title ?? 'Item'}${model?.name ? ` (${model.name})` : ''}`,
    `🔢 Quantity: ${quantity}${price !== undefined ? ` × ${formatPrice(price, item?.currency || CURRENCY)}` : ''}`,
    `🔗 ${productUrl}`,
    '',
    'No checkout or payment was performed.',
    ...(model && sentModel && sentModel !== String(model.model_id)
      ? [`⚠️ Shopee recorded model_id ${sentModel}, not ${model.model_id}. Check your cart.`]
      : []),
  ].join('\n');
}

/**
 * Add one product to the cart through the product page's own buy box: one page
 * load, then select the variant, set the quantity and click "Add to Cart" — and
 * only that; the solid "Buy Now" button, which heads into checkout, is never a
 * fallback.
 */
async function addToCart(ids: ProductIds, modelId: string | undefined, quantity: number) {
  const productUrl = shopeeUrl(`/product/${ids.shopId}/${ids.itemId}`);

  return shopeeCaptureAll(productUrl, {
    apiMatches: ['pdp/get_pc'],
    interact: async (page, got) => {
      const data = await collectedJson<PdpResponse>(got, 'pdp/get_pc', { timeoutMs: 30000 });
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
      // Picking a variant re-renders the buy box; let that finish first.
      if (labels.length) await page.waitForTimeout(1200);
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

      return formatAdded(data.data, model, quantity, productUrl, added.request().postData());
    },
  });
}

// ─── cart page edits ─────────────────────────────────────────────────────────

/** Every line in the cart, across shops. */
export const cartLines = (cart: CartResponse): CartItem[] =>
  (cart.data?.cart_blocks ?? []).flatMap((b) => b.items ?? []);

/** The one cart line a call points at. Throws unless exactly one line matches. */
export function matchCartLine(
  lines: CartItem[],
  { shopId, itemId, modelId }: { shopId?: string; itemId: string; modelId?: string },
): CartItem {
  const matches = lines.filter(
    (l) =>
      (shopId === undefined || String(l.shopid) === shopId) &&
      String(l.itemid) === itemId &&
      (modelId === undefined || String(l.modelid) === modelId),
  );
  if (matches.length === 0) {
    throw new ToolError(
      `Item ${shopId ? `${shopId}/` : ''}${itemId}${modelId ? ` (model_id ${modelId})` : ''} is not in your cart (see get_cart). Nothing was changed.`,
    );
  }
  if (matches.length > 1) {
    throw new ToolError(
      `Item ${itemId} is in your cart in ${matches.length} variants. Pass the exact \`modelId\` from get_cart. Nothing was changed.`,
    );
  }
  return matches[0];
}

// ─── cart rows ───────────────────────────────────────────────────────────────

/** A control to act on; see findControl. */
export interface ControlQuery {
  /**
   * The cart line whose row holds the control. Without one the whole page is
   * searched, which is how the product page's buy box is read.
   */
  line?: { shopid: number; itemid: number; variant: string };
  /** Label pattern of the button. Without one, the row's own checkbox. */
  control?: string;
  /** 'find' only counts the matching rows. */
  act: 'click' | 'read' | 'find';
}

export interface ControlResult {
  /** Rows that matched `line`. Anything but 1 means nothing was touched. */
  rows: number;
  clicked: boolean;
  /** For 'read': what the quantity box beside the button shows. */
  value: string | null;
}

/**
 * Runs in the page. Finds one cart row from its product link
 * (…-i.<shopid>.<itemid>) and, when `variant` is given, its variation label,
 * then clicks or reads a control inside it. It acts only when exactly one row
 * matches, so a lookalike row is refused, never guessed at.
 *
 * Top-level, and free of named inner functions, on purpose: tsx wraps those in
 * a `__name` helper the page doesn't have.
 */
export function findControl({ line, control, act }: ControlQuery): ControlResult {
  let roots: Element[] = [document.body];
  if (line) {
    const href = new RegExp(`i\\.${line.shopid}\\.${line.itemid}(?!\\d)`);
    const rows = new Set<Element>();
    for (const a of Array.from(document.querySelectorAll('a'))) {
      if (!href.test(a.getAttribute('href') ?? '')) continue;
      // The row is the nearest ancestor holding a checkbox. One that holds
      // several is a whole shop's block, not a row.
      let row = a.parentElement;
      while (row && !row.querySelector('input[type="checkbox"]')) row = row.parentElement;
      if (row && row.querySelectorAll('input[type="checkbox"]').length === 1) rows.add(row);
    }
    // The label reads "Variations:<name>": the whole name, not a part of it,
    // so "L" never matches the "XL" row or a title that contains an L.
    const variant = line.variant.trim();
    roots = Array.from(rows).filter(
      (row) =>
        !variant ||
        Array.from(row.querySelectorAll('*')).some((el) => {
          const text = (el.textContent ?? '').trim();
          return (
            text === variant ||
            (text.endsWith(variant) && /[:：]\s*$/.test(text.slice(0, -variant.length)))
          );
        }),
    );
  }
  const none = { rows: roots.length, clicked: false, value: null };
  if (roots.length !== 1 || act === 'find') return none;

  if (!control) {
    const box = roots[0].querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box || box.disabled) return none;
    box.click();
    return { ...none, clicked: true };
  }
  const re = new RegExp(control, 'i');
  const button = Array.from(roots[0].querySelectorAll('button')).find(
    (b) =>
      re.test((b.getAttribute('aria-label') ?? '').trim()) || re.test((b.textContent ?? '').trim()),
  );
  if (!button) return none;
  if (act === 'read') {
    return { ...none, value: button.parentElement?.querySelector('input')?.value ?? null };
  }
  if (button.disabled) return none;
  button.click();
  return { ...none, clicked: true };
}

export const useControl = (page: Page, query: ControlQuery): Promise<ControlResult> =>
  page.evaluate(findControl, query);

/**
 * Wait for the cart page to paint this line's row. The payload that describes
 * it lands first, and the row gets its handlers as it is painted.
 */
export const waitForRow = (page: Page, line: ControlQuery['line']): Promise<boolean> =>
  pollUntil(async () => (await useControl(page, { line, act: 'find' })).rows > 0, {
    timeoutMs: 5000,
    intervalMs: 100,
  });

/**
 * How to find a line's row on the cart page. The variation label is checked
 * only when the item is in the cart more than once; otherwise the product link
 * already identifies the row.
 */
export const rowOf = (line: CartItem, lines: CartItem[]): NonNullable<ControlQuery['line']> => ({
  shopid: line.shopid,
  itemid: line.itemid,
  variant:
    lines.filter((l) => l.shopid === line.shopid && l.itemid === line.itemid).length > 1
      ? (line.model_name ?? '')
      : '',
});

type LineRef = Pick<CartItem, 'itemid' | 'modelid'>;

function findEntry(value: unknown, line: LineRef): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as Record<string, unknown>;
  if (
    String(entry.itemid) === String(line.itemid) &&
    (line.modelid === undefined || String(entry.modelid) === String(line.modelid))
  ) {
    return entry;
  }
  for (const child of Object.values(entry)) {
    const hit = findEntry(child, line);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * This line's entry in each cart/update request that Shopee accepted. The entry
 * has to name both the item and the variant, so a click that landed on another
 * line is never counted. `actionTypes` are digits: 1 quantity, 2 delete, 4 tick.
 */
export function lineUpdates(
  got: CollectedResponse[],
  line: LineRef,
  actionTypes: string,
): Array<Record<string, unknown>> {
  const action = new RegExp(`"action_type":[${actionTypes}]\\b`);
  return got.flatMap((c) => {
    if (!c.url.includes('cart/update') || !action.test(c.postData)) return [];
    if ((c.json as { error?: unknown } | null)?.error) return [];
    try {
      const entry = findEntry(JSON.parse(c.postData), line);
      return entry ? [entry] : [];
    } catch {
      return [];
    }
  });
}

/** Quantity changes and deletes Shopee accepted for this line. */
const cartEdits = (got: CollectedResponse[], line: LineRef): number =>
  lineUpdates(got, line, '12').length;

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
      ({ itemId, modelId, quantity }) =>
        shopeeCaptureAll(shopeeUrl('/cart'), {
          apiMatches: ['cart/get', 'cart/update'],
          interact: async (page, got) => {
            const cart = await collectedJson<CartResponse>(got, 'cart/get', {
              timeoutMs: 30000,
              orThrow: new ToolError('The cart did not load. Nothing was changed.'),
            });
            const lines = cartLines(cart);
            const item = matchCartLine(lines, { itemId, modelId });
            const name = `${item.name}${item.model_name ? ` (${item.model_name})` : ''}`;
            const diff = quantity - item.quantity;
            if (quantity !== 0 && diff === 0) {
              return `ℹ️ Quantity is already ${quantity}. Nothing was changed.`;
            }
            if (quantity !== 0 && Math.abs(diff) > MAX_QUANTITY_STEP) {
              throw new ToolError(
                `That changes the quantity by ${Math.abs(diff)}; the limit is ${MAX_QUANTITY_STEP} per call. Nothing was changed.`,
              );
            }
            const row = rowOf(item, lines);
            await waitForRow(page, row);
            const click = async (control: string): Promise<boolean> => {
              const hit = await useControl(page, { line: row, control, act: 'click' });
              if (hit.rows !== 1 && !cartEdits(got, item)) {
                throw new ToolError(
                  `Could not single out this line on the cart page (${hit.rows} rows match it). Nothing was changed.`,
                );
              }
              return hit.clicked;
            };

            if (quantity === 0) {
              if (!(await click(DELETE))) {
                throw new ToolError(
                  "Could not find this line's Delete button. Nothing was changed.",
                );
              }
              if (!(await waitForCollected(got, (c) => cartEdits(c, item) > 0, 12000))) {
                throw new ToolError(`Shopee did not confirm removing ${name}.`);
              }
              return `🗑 Removed from your cart: ${name}`;
            }

            for (let n = 0; n < Math.abs(diff); n++) {
              const before = cartEdits(got, item);
              if (!(await click(diff > 0 ? INCREASE : DECREASE))) break;
              if (!(await waitForCollected(got, (c) => cartEdits(c, item) > before, 12000))) break;
            }
            const applied = cartEdits(got, item);
            return applied === Math.abs(diff)
              ? `✅ ${name}: quantity ${item.quantity} → ${quantity}`
              : `⚠️ ${name}: only reached quantity ${item.quantity + Math.sign(diff) * applied} of ${quantity} (stock or a purchase limit may cap it).`;
          },
        }),
    ),
  );
}
