/**
 * EXPERIMENTAL account actions (account mode — only offered while logged in;
 * see src/account-mode.ts): like a product, follow a shop, claim a shop voucher.
 *
 * Each one reads the current state from the page's own payload first and only
 * clicks when a change is needed, so repeating a call is harmless. Every click
 * is Shopee's own button; the tool then waits for the matching API response and
 * reports what Shopee confirmed.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { collectedJson, shopeeCaptureAll, shopeeUrl } from '../api/client.js';
import { BASE_URL, clickButton, waitForCollected } from '../browser/session.js';
import type { CollectedResponse } from '../browser/session.js';
import { registerAccountTool } from '../account-mode.js';
import { ToolError } from '../utils/errors.js';
import { numericId, productArgs, requireProductIds, tool } from './shared.js';
import { voucherBenefit, voucherTerms } from './account.js';
import type { WalletVoucher } from './account.js';
import type { ShopBaseResponse } from '../api/types.js';

const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const find = (got: CollectedResponse[], match: string): CollectedResponse | undefined =>
  got.find((c) => c.url.includes(match));

/** Shopee's `{error: 0}` is success; anything else (or no response) is not. */
const succeeded = (c: CollectedResponse | undefined): boolean =>
  !!c && !((c.json as { error?: number | null }).error ?? 0);

// ─── shop vouchers ───────────────────────────────────────────────────────────

export interface ShopVoucher extends WalletVoucher {
  promotionid: number;
  voucher_code: string;
  is_claimed_before?: boolean;
}

interface ShopTabResponse {
  data?: {
    decoration?: Array<{ shop_voucher?: { voucher_list?: ShopVoucher[] | null } | null }> | null;
  };
}

export function shopVouchersFrom(tab: ShopTabResponse | undefined): ShopVoucher[] {
  return (tab?.data?.decoration ?? []).flatMap((d) => d.shop_voucher?.voucher_list ?? []);
}

export function formatShopVouchers(shopId: string, vouchers: ShopVoucher[]): string {
  if (vouchers.length === 0) return `🎟 Shop \`${shopId}\` has no claimable vouchers right now.`;
  const lines = [`🎟 **Vouchers from shop \`${shopId}\`**`, ''];
  vouchers.forEach((v, i) => {
    const meta = [...voucherTerms(v), ...(v.is_claimed_before ? ['✅ claimed'] : [])];
    lines.push(
      `${i + 1}. **${voucherBenefit(v)}** | code \`${v.voucher_code}\``,
      `   ${meta.join(' | ')}`,
    );
  });
  return lines.join('\n');
}

/** Buttons on a shop's voucher strip read "Claim" until claimed, then "Use". */
const VOUCHER_BUTTON = '^(claim|klaim|simpan|use|pakai|gunakan|領取|使用)$';
const VOUCHER_CLAIM = '^(claim|klaim|simpan|領取)$';

// ─── like and follow ─────────────────────────────────────────────────────────

/**
 * Put a two-state button in the wanted state: read the current state from the
 * page's own payload, click only when it differs, and wait for Shopee to
 * confirm. Resolves to whether anything changed, with the payload.
 */
function toggleViaButton<P>(
  pageUrl: string,
  t: {
    /** The response that holds the current state. */
    stateApi: string;
    /** The call the click fires. */
    actionApi: string;
    button: string;
    isOn: (payload: P) => boolean | undefined;
    want: boolean;
    /** For error messages: "product", "like", "unlike". */
    words: { page: string; button: string; action: string };
  },
): Promise<{ changed: boolean; payload: P }> {
  return shopeeCaptureAll(pageUrl, {
    apiMatches: [t.stateApi, t.actionApi],
    interact: async (page, got) => {
      const payload = await collectedJson<P>(got, t.stateApi, { timeoutMs: 30000 });
      const on = payload && t.isOn(payload);
      if (!payload || on === undefined) {
        throw new ToolError(`Could not read the ${t.words.page} page. Nothing was changed.`);
      }
      if (on === t.want) return { changed: false, payload };
      await page.waitForTimeout(1500);
      if (!(await clickButton(page, t.button))) {
        throw new ToolError(`Could not find the ${t.words.button} button. Nothing was changed.`);
      }
      await waitForCollected(got, (c) => !!find(c, t.actionApi), 12000);
      if (!succeeded(find(got, t.actionApi))) {
        throw new ToolError(`Shopee did not confirm the ${t.words.action}.`);
      }
      return { changed: true, payload };
    },
  });
}

// ─── tools ───────────────────────────────────────────────────────────────────

export function registerActionTools(server: McpServer): void {
  registerAccountTool(
    tool(
      server,
      'like_product',
      {
        description:
          '[Experimental: changes your Shopee account] Like (favourite) or unlike a product by clicking the heart ' +
          'button on its page. Does nothing if the product is already in the requested state.',
        inputSchema: {
          ...productArgs,
          like: z.boolean().default(true).describe('true to like, false to unlike (default: true)'),
        },
        annotations: WRITE,
      },
      async ({ like, ...product }) => {
        const ids = requireProductIds(product);
        const { changed } = await toggleViaButton<{
          data?: { product_review?: { liked?: boolean } };
        }>(shopeeUrl(`/product/${ids.shopId}/${ids.itemId}`), {
          stateApi: 'pdp/get_pc',
          actionApi: like ? 'pages/like_items' : 'pages/unlike_items',
          // The heart button reads "Favorite (6,3k)" / "Favorit (…)" / "喜歡 (…)".
          button: '^(favorite|favorit|disukai|suka|喜歡|喜欢)\\s*\\(',
          isOn: (pdp) => pdp.data?.product_review?.liked,
          want: like,
          words: { page: 'product', button: 'like', action: like ? 'like' : 'unlike' },
        });
        const link = `🔗 ${BASE_URL}/product/${ids.shopId}/${ids.itemId}`;
        return changed
          ? `${like ? '❤️ Liked' : '🤍 Unliked'} the product.\n${link}`
          : `ℹ️ Already ${like ? 'liked' : 'not liked'}. Nothing was changed.\n${link}`;
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'follow_shop',
      {
        description:
          '[Experimental: changes your Shopee account] Follow or unfollow a shop by clicking the Follow button on its ' +
          'page. Does nothing if the shop is already in the requested state.',
        inputSchema: {
          shopId: numericId('Numeric shop ID'),
          follow: z
            .boolean()
            .default(true)
            .describe('true to follow, false to unfollow (default: true)'),
        },
        annotations: WRITE,
      },
      async ({ shopId, follow }) => {
        const { changed, payload } = await toggleViaButton<
          ShopBaseResponse & { data?: { followed?: boolean } }
        >(shopeeUrl(`/shop/${shopId}`), {
          stateApi: 'shop/get_shop_base_v2',
          actionApi: follow ? 'shop/follow' : 'shop/unfollow',
          // Follow ⇄ Following ("Ikuti" ⇄ "Mengikuti", "關注" ⇄ "已關注").
          button: follow ? '^(follow|ikuti|關注|关注)$' : '^(following|mengikuti|已關注|已关注)$',
          isOn: (shop) => shop.data?.followed,
          want: follow,
          words: { page: 'shop', button: 'Follow', action: follow ? 'follow' : 'unfollow' },
        });
        const name = payload.data?.name || `shop ${shopId}`;
        return changed
          ? `${follow ? '➕ Now following' : '➖ Unfollowed'} ${name}.\n🔗 ${BASE_URL}/shop/${shopId}`
          : `ℹ️ Already ${follow ? 'following' : 'not following'} ${name}. Nothing was changed.`;
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'get_shop_vouchers',
      {
        description:
          '[Experimental, account] The vouchers a shop is currently giving away: benefit, minimum spend, expiry, ' +
          'code, and whether you have already claimed each one. Claim one with claim_shop_voucher.',
        inputSchema: { shopId: numericId('Numeric shop ID') },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ shopId }) => {
        const tab = await shopeeCaptureAll(shopeeUrl(`/shop/${shopId}`), {
          apiMatches: ['shop/get_shop_tab'],
          interact: (_page, c) =>
            collectedJson<ShopTabResponse>(c, 'get_shop_tab', {
              timeoutMs: 30000,
              orThrow: new ToolError('Could not read the shop page.'),
            }),
        });
        return formatShopVouchers(shopId, shopVouchersFrom(tab));
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'claim_shop_voucher',
      {
        description:
          "[Experimental: changes your Shopee account] Claim (save) one of a shop's vouchers into your voucher " +
          'wallet by clicking the Claim button on the shop page. Get the code from get_shop_vouchers. ' +
          'A claim cannot be undone.',
        inputSchema: {
          shopId: numericId('Numeric shop ID'),
          voucherCode: z.string().min(1).describe('Voucher code from get_shop_vouchers'),
        },
        annotations: WRITE,
      },
      ({ shopId, voucherCode }) =>
        shopeeCaptureAll(shopeeUrl(`/shop/${shopId}`), {
          apiMatches: ['shop/get_shop_tab', 'voucher_wallet/save_voucher'],
          interact: async (page, c) => {
            const tab = await collectedJson<ShopTabResponse>(c, 'get_shop_tab', {
              timeoutMs: 30000,
              orThrow: new ToolError('Could not read the shop page. Nothing was claimed.'),
            });
            const vouchers = shopVouchersFrom(tab);
            const index = vouchers.findIndex((v) => v.voucher_code === voucherCode);
            if (index < 0) {
              throw new ToolError(
                `Shop ${shopId} has no voucher \`${voucherCode}\` right now (see get_shop_vouchers). Nothing was claimed.`,
              );
            }
            const target = vouchers[index];
            if (target.is_claimed_before) {
              return `ℹ️ You already claimed \`${voucherCode}\`. Nothing was changed.`;
            }
            await page.waitForTimeout(1500);
            // The strip renders one button per voucher, in payload order. Only click
            // when the counts line up, so a layout change can't claim the wrong one.
            const clicked = await page.evaluate(
              ({ all, claim, index, total }) => {
                const btns = Array.from(document.querySelectorAll('button')).filter((b) =>
                  new RegExp(all, 'i').test((b.textContent || '').trim()),
                );
                if (btns.length !== total) return `mismatch:${btns.length}`;
                const b = btns[index];
                if (!new RegExp(claim, 'i').test((b.textContent || '').trim()))
                  return 'not-claimable';
                b.click();
                return 'ok';
              },
              { all: VOUCHER_BUTTON, claim: VOUCHER_CLAIM, index, total: vouchers.length },
            );
            if (clicked === 'not-claimable') {
              return `ℹ️ \`${voucherCode}\` is not claimable (already claimed or fully used). Nothing was changed.`;
            }
            if (clicked !== 'ok') {
              throw new ToolError(
                `The page's voucher buttons didn't line up with the shop's voucher list (${clicked}), so nothing was clicked.`,
              );
            }
            await waitForCollected(c, (x) => !!find(x, 'save_voucher'), 12000);
            const saved = find(c, 'save_voucher');
            if (!succeeded(saved)) {
              throw new ToolError(`Shopee did not confirm claiming \`${voucherCode}\`.`);
            }
            const code = (saved?.json as { data?: { voucher?: { voucher_code?: string } } })?.data
              ?.voucher?.voucher_code;
            if (code && code !== voucherCode) {
              return `⚠️ Shopee saved \`${code}\`, not \`${voucherCode}\`. Check your voucher wallet.`;
            }
            return `🎟 Claimed \`${voucherCode}\` (${voucherBenefit(target)}) into your voucher wallet.`;
          },
        }),
    ),
  );
}
