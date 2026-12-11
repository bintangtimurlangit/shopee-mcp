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
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { requireLogin, shopeeUrl } from '../api/client.js';
import { BASE_URL, CURRENCY, captureAll, waitForCollected } from '../browser/session.js';
import type { CollectedResponse } from '../browser/session.js';
import { registerAccountTool } from '../account-mode.js';
import { ToolError } from '../utils/errors.js';
import { formatPrice } from '../utils/price.js';
import { numericId, productArgs, requireProductIds, tool } from './shared.js';
import { voucherBenefit, formatDateTime } from './account.js';
import type { WalletVoucher } from './account.js';
import type { PdpResponse, ShopBaseResponse } from '../api/types.js';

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

/** Click the first button whose visible text matches `pattern` (a regex source). */
async function clickButton(page: Page, pattern: string): Promise<string | null> {
  return page.evaluate((src: string) => {
    const re = new RegExp(src, 'i');
    const b = Array.from(document.querySelectorAll('button')).find((x) =>
      re.test((x.textContent || '').trim()),
    );
    if (!b) return null;
    b.click();
    return (b.textContent || '').trim();
  }, pattern);
}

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
    const meta = [
      v.min_spend ? `min. spend ${formatPrice(v.min_spend, CURRENCY)}` : 'no min. spend',
      v.end_time ? `until ${formatDateTime(v.end_time)}` : '',
      v.percentage_used ? `${v.percentage_used}% used up` : '',
      v.is_claimed_before ? '✅ claimed' : '',
    ].filter(Boolean);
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

// ─── tools ───────────────────────────────────────────────────────────────────

export function registerActionTools(server: McpServer): void {
  registerAccountTool(
    tool(
      server,
      'like_product',
      {
        description:
          '[Experimental — modifies your Shopee account] Like (favourite) or unlike a product, via the product ' +
          'page’s own heart button. Does nothing if it is already in the requested state.',
        inputSchema: {
          ...productArgs,
          like: z.boolean().default(true).describe('true to like, false to unlike (default: true)'),
        },
        annotations: WRITE,
      },
      async ({ like, ...product }) => {
        const ids = requireProductIds(product);

        await requireLogin();

        let already: boolean | undefined;
        let clicked = false;
        const action = like ? 'pages/like_items' : 'pages/unlike_items';
        const got = await captureAll(shopeeUrl(`/product/${ids.shopId}/${ids.itemId}`), {
          apiMatches: ['pdp/get_pc', action],
          interact: async (page, c) => {
            if (!(await waitForCollected(c, (x) => !!find(x, 'pdp/get_pc'), 30000))) return;
            const pdp = find(c, 'pdp/get_pc')!.json as PdpResponse & {
              data?: { product_review?: { liked?: boolean } };
            };
            already = pdp.data?.product_review?.liked;
            if (already === like) return;
            // The heart button reads "Favorite (6,3k)" / "Favorit (…)" / "喜歡 (…)".
            await page.waitForTimeout(1500);
            clicked = !!(await clickButton(
              page,
              '^(favorite|favorit|disukai|suka|喜歡|喜欢)\\s*\\(',
            ));
            if (clicked) await waitForCollected(c, (x) => !!find(x, action), 12000);
          },
        });

        const link = `🔗 ${BASE_URL}/product/${ids.shopId}/${ids.itemId}`;
        if (already === undefined)
          throw new ToolError('Could not read the product page. Nothing was changed.');
        if (already === like)
          return `ℹ️ Already ${like ? 'liked' : 'not liked'}. Nothing was changed.\n${link}`;
        if (!clicked) throw new ToolError('Could not find the like button. Nothing was changed.');
        if (!succeeded(find(got, action))) {
          throw new ToolError(`Shopee did not confirm the ${like ? 'like' : 'unlike'}.\n${link}`);
        }
        return `${like ? '❤️ Liked' : '🤍 Unliked'} the product.\n${link}`;
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'follow_shop',
      {
        description:
          '[Experimental — modifies your Shopee account] Follow or unfollow a shop, via the shop page’s own ' +
          'Follow button. Does nothing if it is already in the requested state.',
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
        await requireLogin();
        let already: boolean | undefined;
        let name = `shop ${shopId}`;
        let clicked = false;
        const action = follow ? 'shop/follow' : 'shop/unfollow';
        const got = await captureAll(shopeeUrl(`/shop/${shopId}`), {
          apiMatches: ['shop/get_shop_base_v2', action],
          interact: async (page, c) => {
            if (!(await waitForCollected(c, (x) => !!find(x, 'get_shop_base_v2'), 30000))) return;
            const base = (
              find(c, 'get_shop_base_v2')!.json as ShopBaseResponse & {
                data?: { followed?: boolean };
              }
            ).data;
            already = base?.followed;
            if (base?.name) name = base.name;
            if (already === follow) return;
            await page.waitForTimeout(1500);
            // Follow ⇄ Following ("Ikuti" ⇄ "Mengikuti", "關注" ⇄ "已關注").
            clicked = !!(await clickButton(
              page,
              follow ? '^(follow|ikuti|關注|关注)$' : '^(following|mengikuti|已關注|已关注)$',
            ));
            if (clicked) await waitForCollected(c, (x) => !!find(x, action), 12000);
          },
        });

        if (already === undefined)
          throw new ToolError('Could not read the shop page. Nothing was changed.');
        if (already === follow) {
          return `ℹ️ Already ${follow ? 'following' : 'not following'} ${name}. Nothing was changed.`;
        }
        if (!clicked) throw new ToolError('Could not find the Follow button. Nothing was changed.');
        if (!succeeded(find(got, action))) {
          throw new ToolError(`Shopee did not confirm the ${follow ? 'follow' : 'unfollow'}.`);
        }
        return `${follow ? '➕ Now following' : '➖ Unfollowed'} ${name}.\n🔗 ${BASE_URL}/shop/${shopId}`;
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
        await requireLogin();
        const got = await captureAll(shopeeUrl(`/shop/${shopId}`), {
          apiMatches: ['shop/get_shop_tab'],
          interact: async (_page, c) => {
            await waitForCollected(c, (x) => x.length > 0, 30000);
          },
        });
        const tab = got[0]?.json as ShopTabResponse | undefined;
        if (!tab) throw new ToolError('Could not read the shop page.');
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
          '[Experimental — modifies your Shopee account] Claim (save) one of a shop’s vouchers into your voucher ' +
          'wallet, via the shop page’s own Claim button. Get the code from get_shop_vouchers. A claim cannot be undone.',
        inputSchema: {
          shopId: numericId('Numeric shop ID'),
          voucherCode: z.string().min(1).describe('Voucher code from get_shop_vouchers'),
        },
        annotations: { ...WRITE, idempotentHint: true },
      },
      async ({ shopId, voucherCode }) => {
        await requireLogin();
        let outcome: string | undefined;
        let target: ShopVoucher | undefined;
        const got = await captureAll(shopeeUrl(`/shop/${shopId}`), {
          apiMatches: ['shop/get_shop_tab', 'voucher_wallet/save_voucher'],
          interact: async (page, c) => {
            if (!(await waitForCollected(c, (x) => !!find(x, 'get_shop_tab'), 30000))) {
              throw new ToolError('Could not read the shop page. Nothing was claimed.');
            }
            const vouchers = shopVouchersFrom(find(c, 'get_shop_tab')!.json as ShopTabResponse);
            const index = vouchers.findIndex((v) => v.voucher_code === voucherCode);
            if (index < 0) {
              throw new ToolError(
                `Shop ${shopId} has no voucher \`${voucherCode}\` right now (see get_shop_vouchers). Nothing was claimed.`,
              );
            }
            target = vouchers[index];
            if (target.is_claimed_before) {
              outcome = `ℹ️ You already claimed \`${voucherCode}\`. Nothing was changed.`;
              return;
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
              outcome = `ℹ️ \`${voucherCode}\` is not claimable (already claimed or fully used). Nothing was changed.`;
              return;
            }
            if (clicked !== 'ok') {
              throw new ToolError(
                `The page’s voucher buttons didn’t line up with the shop’s voucher list (${clicked}), so nothing was clicked.`,
              );
            }
            await waitForCollected(c, (x) => !!find(x, 'save_voucher'), 12000);
          },
        });

        if (outcome) return outcome;
        const saved = find(got, 'save_voucher');
        const code = (saved?.json as { data?: { voucher?: { voucher_code?: string } } } | undefined)
          ?.data?.voucher?.voucher_code;
        if (!succeeded(saved))
          throw new ToolError(`Shopee did not confirm claiming \`${voucherCode}\`.`);
        if (code && code !== voucherCode) {
          return `⚠️ Shopee saved \`${code}\`, not \`${voucherCode}\` — check your voucher wallet.`;
        }
        return `🎟 Claimed \`${voucherCode}\` — ${target ? voucherBenefit(target) : 'saved'} — into your voucher wallet.`;
      },
    ),
  );
}
