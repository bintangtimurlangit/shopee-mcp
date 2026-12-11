import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { collectedJson, shopeeCapture, shopeeCaptureAll, shopeeUrl } from '../api/client.js';
import {
  BASE_URL,
  CURRENCY,
  clickForResponse,
  debug,
  exactly,
  waitForButton,
} from '../browser/session.js';
import { cached } from '../utils/cache.js';
import { ToolError } from '../utils/errors.js';
import { formatCount, formatPrice } from '../utils/format.js';
import { optionTiers } from './product.js';
import { READ_ONLY, productArgs, requireProductIds, tool } from './shared.js';
import type { PdpItem, PdpModel, PdpResponse, SelectVariationResponse } from '../api/types.js';

/** A ceiling for pathological listings; the time budget normally stops the loop first. */
const MAX_STOCK_LOOKUPS = 30;
/**
 * Wall-clock budget for a stock lookup, page load included. Lookups stop once
 * it's spent, so a long option list can't push the tool past the ~60s request
 * timeout most MCP clients default to. Partial results beat a dead request.
 */
const STOCK_BUDGET_MS = parseBudgetMs(process.env.SHOPEE_VARIANT_BUDGET_MS);

/** A budget under ~10s can't finish the page load, so it is ignored, not half-applied. */
export function parseBudgetMs(raw: string | undefined, fallback = 50000): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 10000 ? n : fallback;
}
const SELECT_API = 'cart_panel/select_variation_pc';

/** One variant, normalised for display. */
export interface VariantRow {
  modelId: number;
  name: string;
  /** Real amount × 100000. */
  price: number;
  priceBeforeDiscount?: number;
  /** Exact count — only present when the opt-in stock lookup ran. */
  stock?: number;
  /** Availability from get_pc; the fallback when exact counts weren't fetched. */
  inStock?: boolean;
  isPreOrder?: boolean;
}

/**
 * Normalise a listing's models into display rows, folding in exact stock counts
 * when the caller gathered them (keyed by variant name, which matches the tier
 * option label that was clicked).
 */
export function buildVariantRows(
  models: PdpModel[] | null | undefined,
  stockByName?: Map<string, number>,
): VariantRow[] {
  return (models ?? []).map((m) => {
    // `?? undefined` rather than `||`: a genuine 0 is a sold-out count, not a miss.
    const exact = stockByName?.get(m.name);
    return {
      modelId: m.model_id,
      name: m.name,
      price: m.price,
      priceBeforeDiscount: m.price_before_discount ?? undefined,
      stock: exact,
      inStock: m.has_stock ?? undefined,
      isPreOrder: m.extinfo?.is_pre_order,
    };
  });
}

/**
 * The option buttons worth clicking for an exact stock count. Only a listing
 * with one real axis has any: there each option selects exactly one model and
 * is labelled with its name. With several axes no single click selects a model.
 *
 * `match` narrows the lookups to options containing it. An unmatched filter
 * yields nothing rather than every option: silently doing the slow thing is
 * worse than reporting no match.
 */
export function stockLookupLabels(item: PdpItem | undefined, match?: string): string[] {
  const tiers = item ? optionTiers(item) : [];
  if (tiers.length !== 1) return [];
  const needle = match?.trim().toLowerCase() ?? '';
  return tiers[0].options.filter((o) => o.trim() && o.toLowerCase().includes(needle));
}

/**
 * Load the product page and click each option for its exact stock count, which
 * Shopee reveals only in the response to selecting a variant.
 */
function lookUpStock(
  pageUrl: string,
  match?: string,
): Promise<{ data?: PdpResponse; stockByName: Map<string, number> }> {
  const deadline = Date.now() + STOCK_BUDGET_MS;
  return shopeeCaptureAll(pageUrl, {
    apiMatches: ['pdp/get_pc'],
    interact: async (page, got) => {
      const stockByName = new Map<string, number>();
      const data = await collectedJson<PdpResponse>(got, 'pdp/get_pc', { timeoutMs: 30000 });
      const labels = stockLookupLabels(data?.data?.item, match).slice(0, MAX_STOCK_LOOKUPS);
      if (labels.length === 0) return { data, stockByName };
      if (!(await waitForButton(page, exactly(...labels)))) {
        debug('Variant options never rendered; skipping stock lookups');
        return { data, stockByName };
      }
      // The buttons render before React attaches their handlers; let it settle.
      await page.waitForTimeout(3000);

      for (const label of labels) {
        // Each lookup is a full round trip, so check the budget before starting
        // another rather than discovering mid-flight that we've overrun.
        const remaining = deadline - Date.now();
        if (remaining < 6000) {
          debug(`Stock budget spent; ${stockByName.size}/${labels.length} gathered`);
          break;
        }
        const timeoutMs = Math.min(8000, remaining);
        const response = await clickForResponse(
          page,
          exactly(label),
          SELECT_API,
          timeoutMs,
          remaining >= 2 * timeoutMs ? 2 : 1,
        );
        const selected = (await response?.json().catch(() => null)) as
          SelectVariationResponse | null | undefined;
        if (typeof selected?.data?.stock === 'number') stockByName.set(label, selected.data.stock);
      }
      return { data, stockByName };
    },
  });
}

function stockLabel(r: VariantRow): string {
  if (r.stock !== undefined) return `📦 ${formatCount(r.stock)} in stock`;
  if (r.inStock === true) return '✅ In stock';
  if (r.inStock === false) return '❌ Out of stock';
  return '📦 Stock unknown';
}

export function registerVariantTools(server: McpServer): void {
  tool(
    server,
    'get_product_variants',
    {
      description:
        'List every variant (model) of a Shopee product with its model ID, name, price, and whether it is in stock. ' +
        'add_to_cart needs the model ID for a listing with variants. Set includeStock=true for exact stock counts. ' +
        'That is slower, because Shopee reveals counts one variant at a time. Add `match` to look up only the ' +
        'variants the question is about.',
      inputSchema: {
        ...productArgs,
        match: z
          .string()
          .optional()
          .describe(
            'With includeStock: only look up variants whose name contains this text, e.g. "65W". ' +
              'Each lookup costs a round trip, so this is much faster when the question is about ' +
              'one option. Every variant is still listed.',
          ),
        includeStock: z
          .boolean()
          .default(false)
          .describe(
            'Fetch exact per-variant stock counts. Off by default because it costs a round trip ' +
              'per variant; when off, each variant is reported as in/out of stock.',
          ),
      },
      annotations: READ_ONLY,
    },
    async ({ includeStock, match, ...product }) => {
      const { shopId: sid, itemId: iid } = requireProductIds(product);
      return cached(['variants', sid, iid, includeStock, match ?? ''], async () => {
        const pageUrl = shopeeUrl(`/product/${sid}/${iid}`);

        const { data, stockByName } = includeStock
          ? await lookUpStock(pageUrl, match)
          : {
              data: await shopeeCapture<PdpResponse>(pageUrl, 'pdp/get_pc'),
              stockByName: undefined,
            };

        const item = data?.data?.item;
        if (!item) {
          throw new ToolError('Could not read product data. Check the shopId/itemId or URL.');
        }

        const rows = buildVariantRows(item.models, stockByName);
        const tiers = optionTiers(item);
        if (rows.length === 0 || tiers.length === 0) {
          return (
            `📦 **${item.title}**\n\nThis listing has no variants. It is sold as a single option.\n` +
            `Use get_product_detail for its price and stock.`
          );
        }

        const currency = item.currency || CURRENCY;
        const lines: string[] = [
          `🎚 **${item.title}**`,
          `${rows.length} variant${rows.length === 1 ? '' : 's'}${tiers.length ? ` | ${tiers.map((t) => t.name).join(' × ')}` : ''}`,
          '',
        ];

        rows.forEach((r, i) => {
          const before =
            r.priceBeforeDiscount && r.priceBeforeDiscount > r.price
              ? ` ~~${formatPrice(r.priceBeforeDiscount, currency)}~~`
              : '';
          lines.push(`${i + 1}. **${r.name}**`);
          lines.push(`   💰 ${formatPrice(r.price, currency)}${before}`);
          lines.push(
            `   ${stockLabel(r)}${r.isPreOrder ? ' | ⏳ Pre-order' : ''} | 🆔 model_id: \`${r.modelId}\``,
          );
          if (i < rows.length - 1) lines.push('');
        });

        if (!includeStock) {
          lines.push('', '💡 Set `includeStock=true` for exact per-variant stock counts.');
        } else if (tiers.length > 1) {
          // Each variant is a combination across axes, so clicking one option
          // never selects a single model and no count comes back for it.
          lines.push(
            '',
            `⚠️ This listing varies across ${tiers.length} options (${tiers.map((t) => t.name).join(' × ')}), ` +
              'so exact counts are unavailable. Showing availability instead.',
          );
        } else {
          const got = rows.filter((r) => r.stock !== undefined).length;
          const wanted = stockLookupLabels(item, match).length;
          if (wanted === 0) {
            lines.push(
              '',
              `⚠️ No variant name contains "${match}", so nothing was looked up. ` +
                'Check the names above and retry, or drop `match`.',
            );
          } else if (got < wanted) {
            // The lookup is capped by a time budget so the call stays inside the
            // ~60s most MCP clients allow; say so rather than look inconsistent.
            lines.push(
              '',
              `⚠️ Exact counts for ${got} of ${wanted} variants${match ? ` matching "${match}"` : ''}. The rest ` +
                `show availability only. Each count costs a round trip and the lookup stopped after ` +
                `${Math.round(STOCK_BUDGET_MS / 1000)}s. Narrow it with \`match\`, or raise ` +
                `\`SHOPEE_VARIANT_BUDGET_MS\` together with your client's request timeout.`,
            );
          } else if (match) {
            lines.push(
              '',
              `ℹ️ Exact counts for the ${got} variant${got === 1 ? '' : 's'} matching "${match}"; ` +
                'the rest show availability only. Drop `match` to cover them all.',
            );
          }
        }

        lines.push('', `🔗 ${BASE_URL}/product/${item.shop_id}/${item.item_id}`);

        return lines.join('\n');
      });
    },
  );
}
