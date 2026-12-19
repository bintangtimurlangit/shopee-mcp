/**
 * Context-aware buyer-to-seller chat tools (`read_chats` and `chat_seller`),
 * backed by Shopee's embedded mini-chat (`#shopee-mini-chat-embedded` /
 * `webchat/api`) inside the signed-in CloakBrowser session.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page, Response } from 'playwright-core';
import { z } from 'zod';
import { accountToolsSetting, registerAccountTool, setLoggedIn } from '../account-mode.js';
import { collectedJson, shopeeCaptureAll, shopeeUrl } from '../api/client.js';
import { BASE_URL, CURRENCY, clickButton, pollUntil, waitForButton } from '../browser/session.js';
import type { PdpResponse, ShopBaseResponse } from '../api/types.js';
import { ToolError } from '../utils/errors.js';
import { formatPrice, truncate } from '../utils/format.js';
import { limitArg, numericId, parseProductUrl, tool } from './shared.js';

/** Matches the Chat trigger button on both product pages ("Chat Sekarang") and shop pages ("Chat"). */
const CHAT_BUTTON_PATTERN = '^(chat sekarang|chat now|chat|chat penjual|聊聊)$';

/** Hard ceiling for populating the chat message box (pointer focus + typing). */
export const MAX_CHAT_TYPING_MS = 2000;
/**
 * Each CDP keystroke round-trip in headed CloakBrowser takes ~110ms plus ~0.9s
 * for pointer movement & focus. Typing up to 6 chars directly (or a 5-char human
 * prefix + instant paste for longer messages) keeps total input time under 2s.
 */
export const FULL_KEYSTROKE_CHAR_LIMIT = 6;
const HYBRID_PREFIX_CHARS = 5;

export interface FastTypingPlan {
  mode: 'keystrokes' | 'hybrid_paste';
  typedText: string;
  humanConfig: Record<string, unknown>;
}

/**
 * Compute a CloakBrowser `human_config` override (and whether to hybrid-paste
 * long messages) so focusing + filling the chat box finishes within `budgetMs`
 * (default 2000ms) with zero artificial typos while keeping real keystroke events.
 */
export function planChatTyping(
  message: string,
  budgetMs: number = MAX_CHAT_TYPING_MS,
): FastTypingPlan {
  const chars = [...message];
  const mode = chars.length <= FULL_KEYSTROKE_CHAR_LIMIT ? 'keystrokes' : 'hybrid_paste';
  const typedChars = mode === 'keystrokes' ? chars : chars.slice(0, HYBRID_PREFIX_CHARS);
  const typingWindowMs = Math.max(120, budgetMs - 900);
  const perCharMs = Math.max(
    12,
    Math.min(25, Math.floor(typingWindowMs / Math.max(1, typedChars.length))),
  );

  return {
    mode,
    typedText: typedChars.join(''),
    humanConfig: {
      field_switch_delay: [15, 35],
      mouse_time_base: 45,
      mouse_time_per_bit: 16,
      mouse_max_steps: 25,
      mouse_overshoot_chance: 0,
      click_aim_delay_input: [15, 30],
      click_hold_input: [12, 25],
      typing_delay: perCharMs,
      typing_delay_spread: Math.max(2, Math.floor(perCharMs * 0.2)),
      key_hold: [6, 14],
      shift_down_delay: [5, 12],
      shift_up_delay: [-6, 5],
      typing_pause_chance: 0,
      mistype_chance: 0,
    },
  };
}

export interface WebchatConversation {
  id: string;
  to_id?: number;
  to_name?: string;
  to_shop_id?: number;
  unread_count?: number;
  pinned?: boolean;
  last_message_time?: string;
  latest_message_id?: string;
  latest_message_type?: string;
  latest_message_content?: Record<string, unknown> | null;
  latest_message_from_id?: number;
}

export interface WebchatProductInfo {
  id: number;
  shop_id?: number;
  name?: string;
  models?: Array<{
    model_id?: number;
    name?: string;
    actual_price?: string;
    stock?: number;
  }>;
}

export interface WebchatMessage {
  id: string;
  from_id?: number;
  to_id?: number;
  from_shop_id?: number;
  to_shop_id?: number;
  from_user_name?: string;
  to_user_name?: string;
  type?: string;
  content?: Record<string, unknown> | null;
  source_type?: string;
  source_content?: {
    shop_id?: number;
    product_id?: number;
    item_id?: number;
    model_id?: number;
    order_id?: number | string;
  } | null;
  quoted_msg?: {
    type?: string;
    content?: Record<string, unknown> | null;
  } | null;
  faq_info?: { is_faq_reply?: boolean } | null;
  label_info?: { label_type?: number } | null;
  created_timestamp?: number;
  created_at?: string;
  status?: string;
  source?: string;
}

interface WebchatRedirection {
  id?: string;
  to_id?: number;
  to_name?: string;
  to_shop_id?: number;
  unread_count?: number;
  is_blocked?: boolean;
  msg_limited?: boolean;
}

export type ChatTarget =
  | { kind: 'product'; shopId: string; itemId: string; pagePath: string }
  | { kind: 'shop'; shopId: string; pagePath: string };

/**
 * Resolve `chat_seller` (or URL-based `read_chats`) inputs to either a product page
 * (`/product/<shopId>/<itemId>`) or a shop page (`/shop/<shopId>`).
 */
export function resolveChatTarget(args: {
  shopId?: string;
  itemId?: string;
  url?: string;
  productUrl?: string;
}): ChatTarget {
  if (args.shopId && args.itemId) {
    return {
      kind: 'product',
      shopId: args.shopId,
      itemId: args.itemId,
      pagePath: `/product/${args.shopId}/${args.itemId}`,
    };
  }

  const rawUrl = args.productUrl ?? args.url;
  if (rawUrl) {
    const prod = parseProductUrl(rawUrl);
    if (prod) {
      const shopId = args.shopId ?? prod.shopId;
      const itemId = args.itemId ?? prod.itemId;
      return {
        kind: 'product',
        shopId,
        itemId,
        pagePath: `/product/${shopId}/${itemId}`,
      };
    }
    const shopMatch = /\/shop\/(\d+)/.exec(rawUrl);
    if (shopMatch) {
      const shopId = args.shopId ?? shopMatch[1];
      return { kind: 'shop', shopId, pagePath: `/shop/${shopId}` };
    }
  }

  if (args.shopId && !args.itemId) {
    return { kind: 'shop', shopId: args.shopId, pagePath: `/shop/${args.shopId}` };
  }

  throw new ToolError(
    'Please provide `shopId` (with optional `itemId`), or a Shopee `productUrl` / `url`.',
  );
}

/** Whether Shopee tagged a message as an automated greeting / FAQ bot reply rather than a human seller. */
export function isAutoReplyMessage(m: WebchatMessage): boolean {
  return (
    m.status === 'auto_reply' ||
    m.source === 'server' ||
    m.faq_info?.is_faq_reply === true ||
    m.label_info?.label_type === 1
  );
}

/** Read a string or `{ text: string }` field from Shopee WebChat card objects. */
function nestedText(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val === 'object' && typeof (val as { text?: unknown }).text === 'string') {
    return ((val as { text: string }).text ?? '').trim();
  }
  return '';
}

/** Format Shopee's 100000x micro-currency string (e.g. `"6207700000"` -> `"Rp62.077"`). */
function microPriceText(raw: unknown, currency = CURRENCY): string {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(num) && num > 0 ? formatPrice(num, currency) : '';
}

/**
 * Extract rich, human-readable text from a Shopee WebChat message payload,
 * including `item_card_v2` product/variant cards, prices, stock, orders, and vouchers.
 */
export function summarizeMessageContent(
  type: string | undefined,
  content: Record<string, unknown> | null | undefined,
  opts: { multiline?: boolean; products?: ReadonlyMap<number, WebchatProductInfo> } = {},
): string {
  const raw = typeof content?.text === 'string' ? content.text.trim() : '';
  const cleanText = opts.multiline
    ? raw.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    : raw.replace(/\s+/g, ' ');
  const kind = (type ?? 'text').toLowerCase();

  if (kind === 'text' || (!kind && cleanText)) {
    return cleanText || '(empty message)';
  }
  if (kind === 'image') return cleanText ? `[📷 Image] ${cleanText}` : '[📷 Image]';
  if (kind === 'video') return cleanText ? `[🎬 Video] ${cleanText}` : '[🎬 Video]';
  if (kind === 'sticker') return '[😊 Sticker]';

  if (kind === 'product' || kind === 'item' || kind === 'variation_card') {
    const card = (content?.item_card_v2 ?? null) as Record<string, unknown> | null;
    const itemIdNum = Number(
      content?.product_id ?? content?.item_id ?? card?.item_id ?? content?.id ?? 0,
    );
    const shopIdNum = Number(content?.shop_id ?? card?.shop_id ?? 0);
    const cachedProd = itemIdNum ? opts.products?.get(itemIdNum) : undefined;

    const name =
      nestedText(content?.name) ||
      nestedText(content?.product_name) ||
      nestedText(card?.name) ||
      cachedProd?.name ||
      '';

    // Variant details on `variation_card` live in `item_card_v2.item_model_v2[0]`
    const models = Array.isArray(card?.item_model_v2)
      ? (card.item_model_v2 as Array<Record<string, unknown>>)
      : [];
    const modelIdNum = Number(content?.model_id ?? models[0]?.model_id ?? 0);
    const cachedModel =
      modelIdNum && cachedProd?.models
        ? cachedProd.models.find((m) => m.model_id === modelIdNum)
        : undefined;

    const variantName =
      nestedText(content?.model_name) || nestedText(models[0]?.name) || cachedModel?.name || '';

    const priceInfo = (content?.price_info ?? null) as Record<string, unknown> | null;
    const modelPriceObj = (models[0]?.display_price ?? null) as Record<string, unknown> | null;
    const cardPriceObj = (card?.display_price ?? null) as Record<string, unknown> | null;
    const currency =
      nestedText(modelPriceObj?.currency) || nestedText(cardPriceObj?.currency) || CURRENCY;

    const priceStr =
      microPriceText(modelPriceObj?.discount_price, currency) ||
      nestedText(priceInfo?.final_price_range_str) ||
      microPriceText(cardPriceObj?.discount_price, currency);

    const stockVal = models[0]?.stock ?? cachedModel?.stock ?? card?.stock;
    const stockStr = typeof stockVal === 'number' ? `stock: ${stockVal}` : '';
    const idStr =
      shopIdNum && itemIdNum ? `ID ${shopIdNum}/${itemIdNum}` : itemIdNum ? `#${itemIdNum}` : '';

    const tag = kind === 'variation_card' && variantName ? '📦 Product Variant' : '📦 Product';
    const meta = [
      name ? truncate(name, 75) : '',
      variantName ? `Variant: ${variantName}` : '',
      priceStr,
      stockStr,
      idStr,
    ].filter(Boolean);

    const badge = meta.length > 0 ? `[${tag}: ${meta.join(' · ')}]` : `[${tag}]`;
    return cleanText ? `${badge} ${cleanText}` : badge;
  }

  if (kind === 'order') {
    const sn = content?.order_sn ?? content?.order_id;
    return `[🧾 Order${sn ? ` ${String(sn)}` : ''}]${cleanText ? ` ${cleanText}` : ''}`;
  }
  if (kind === 'voucher') {
    const code = content?.voucher_code ?? content?.code;
    return `[🎟 Voucher${code ? ` ${String(code)}` : ''}]${cleanText ? ` ${cleanText}` : ''}`;
  }
  return cleanText || `[${type || 'message'}]`;
}

function formatChatTime(isoOrUndefined: string | undefined, tsSeconds?: number): string {
  if (isoOrUndefined) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(isoOrUndefined);
    if (m) return `${m[1]} ${m[2]}`;
  }
  if (tsSeconds && tsSeconds > 0) {
    return new Date(tsSeconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }
  return '';
}

/** Merge pinned + regular conversation lists and fold in batch last-message details. */
export function mergeConversations(
  regular: WebchatConversation[],
  pinned: WebchatConversation[] = [],
  lastMsgBatch: Record<string, WebchatMessage> = {},
): WebchatConversation[] {
  const seen = new Set<string>();
  const out: WebchatConversation[] = [];

  for (const c of [...pinned, ...regular]) {
    if (!c?.id || seen.has(c.id)) continue;
    seen.add(c.id);
    const batchMsg = lastMsgBatch[c.id];
    const hasInlineText =
      typeof c.latest_message_content?.text === 'string' &&
      c.latest_message_content.text.trim().length > 0;

    if (batchMsg && !hasInlineText) {
      out.push({
        ...c,
        latest_message_type: batchMsg.type ?? c.latest_message_type,
        latest_message_content: batchMsg.content ?? c.latest_message_content,
        latest_message_from_id: batchMsg.from_id ?? c.latest_message_from_id,
        last_message_time: c.last_message_time || batchMsg.created_at,
      });
    } else {
      out.push(c);
    }
  }
  return out;
}

/** Render the recent Shopee conversation list. */
export function formatConversationList(
  conversations: WebchatConversation[],
  opts: { limit: number; totalUnread?: number; filterNote?: string },
): string {
  if (conversations.length === 0) {
    return opts.filterNote
      ? `💬 No Shopee chat conversations matched (${opts.filterNote}).`
      : '💬 No Shopee chat conversations found.';
  }
  const shown = conversations.slice(0, opts.limit);
  const unreadSuffix =
    typeof opts.totalUnread === 'number' && opts.totalUnread > 0
      ? ` · 🔴 ${opts.totalUnread} unread`
      : '';
  const noteSuffix = opts.filterNote ? ` · ${opts.filterNote}` : '';
  const lines = [
    `💬 **Shopee Chats** (showing ${shown.length} of ${conversations.length}${unreadSuffix}${noteSuffix})`,
    '',
  ];

  shown.forEach((c, idx) => {
    const shopName = c.to_name?.trim() || (c.to_shop_id ? `Shop ${c.to_shop_id}` : `Chat ${c.id}`);
    const shopTag = c.to_shop_id ? ` · Shop ID \`${c.to_shop_id}\`` : '';
    const pinTag = c.pinned ? ' 📌' : '';
    const unreadTag = c.unread_count && c.unread_count > 0 ? ` 🔴 ${c.unread_count} unread` : '';
    const time = formatChatTime(c.last_message_time);
    const fromSeller =
      c.to_id !== undefined &&
      c.latest_message_from_id !== undefined &&
      c.latest_message_from_id === c.to_id;
    const who =
      c.latest_message_from_id === undefined ? '' : fromSeller ? '🏪 Seller: ' : '🧑 You: ';
    const preview = truncate(
      summarizeMessageContent(c.latest_message_type, c.latest_message_content),
      150,
    );
    lines.push(
      `${idx + 1}. **${shopName}**${shopTag}${pinTag}${unreadTag}`,
      `   ${time ? `🕒 ${time} | ` : ''}${who}${preview}`,
    );
  });

  lines.push(
    '',
    '💡 Pass `shopId`, `shopName`, `productUrl`, or `includeMessages: true` to `read_chats` to read full conversation threads.',
  );
  return lines.join('\n');
}

function messageProductId(m: WebchatMessage): number | undefined {
  const fromSource =
    m.source_type === 'product'
      ? Number(m.source_content?.product_id ?? m.source_content?.item_id ?? 0)
      : 0;
  if (fromSource > 0) return fromSource;
  const kind = (m.type ?? '').toLowerCase();
  if (kind === 'product' || kind === 'item' || kind === 'variation_card') {
    const card = (m.content?.item_card_v2 ?? null) as Record<string, unknown> | null;
    const id = Number(m.content?.product_id ?? m.content?.item_id ?? card?.item_id ?? 0);
    if (id > 0) return id;
  }
  return undefined;
}

/** Compare two WebChat messages oldest -> newest (tie-breaking same-second timestamps by Snowflake ID). */
export function compareMessagesChronologically(a: WebchatMessage, b: WebchatMessage): number {
  const dt = (a.created_timestamp ?? 0) - (b.created_timestamp ?? 0);
  if (dt !== 0) return dt;
  if (/^\d+$/.test(a.id) && /^\d+$/.test(b.id) && a.id !== b.id) {
    return BigInt(a.id) < BigInt(b.id) ? -1 : 1;
  }
  return 0;
}

function isSellerMessage(
  m: WebchatMessage,
  shopId: string | number | undefined,
  sellerUserId?: number,
): boolean {
  return (
    (shopId !== undefined &&
      m.from_shop_id !== undefined &&
      String(m.from_shop_id) === String(shopId)) ||
    (sellerUserId !== undefined && m.from_id === sellerUserId)
  );
}

export interface FormatThreadOptions {
  products?: ReadonlyMap<number, WebchatProductInfo>;
  targetItemId?: string;
  unreadCount?: number;
}

/** Render a chronological message thread with rich product/variant/auto-reply context. */
export function formatMessageThread(
  shopName: string,
  shopId: string | number | undefined,
  messages: WebchatMessage[],
  limit: number,
  sellerUserId?: number,
  opts: FormatThreadOptions = {},
): string {
  const headerShop = shopId ? `${shopName} (Shop ID \`${shopId}\`)` : shopName;
  const unreadBadge =
    opts.unreadCount && opts.unreadCount > 0 ? ` · 🔴 ${opts.unreadCount} unread` : '';

  if (messages.length === 0) {
    return `💬 **Chat with ${headerShop}**${unreadBadge}\n\n(No prior messages in this conversation.)`;
  }

  // Shopee's API returns newest-first (`direction=older`); reverse + sort oldest -> newest (with Snowflake ID tie-break).
  const chronological = [...messages].reverse().sort(compareMessagesChronologically).slice(-limit);

  const lines = [
    `💬 **Chat with ${headerShop}** (${chronological.length} latest message${chronological.length === 1 ? '' : 's'}${unreadBadge})`,
    '',
  ];

  let activeItemId: number | undefined;
  for (const m of chronological) {
    const refItemId = messageProductId(m);
    const kind = (m.type ?? '').toLowerCase();
    const isCardItself = kind === 'product' || kind === 'item' || kind === 'variation_card';

    // When a plain text message carries `source_content.product_id` for a new item, surface that context!
    if (refItemId && refItemId !== activeItemId) {
      activeItemId = refItemId;
      if (!isCardItself) {
        const prodName = opts.products?.get(refItemId)?.name;
        const label = prodName
          ? `${truncate(prodName, 75)} (\`${shopId ?? ''}/${refItemId}\`)`
          : `Item \`${refItemId}\``;
        lines.push(`   📌 *Context switched to product: ${label}*`);
      }
    }

    const fromSeller = isSellerMessage(m, shopId, sellerUserId);
    const auto = fromSeller && isAutoReplyMessage(m);
    const sender = fromSeller
      ? auto
        ? `🤖 ${m.from_user_name || shopName} [Auto-Reply]`
        : `🏪 ${m.from_user_name || shopName}`
      : '🧑 You';
    const time = formatChatTime(m.created_at, m.created_timestamp);

    let quotePrefix = '';
    if (m.quoted_msg?.content) {
      const q = truncate(
        summarizeMessageContent(m.quoted_msg.type, m.quoted_msg.content, {
          products: opts.products,
        }),
        70,
      );
      quotePrefix = `↳ *(Replying to: "${q}")* `;
    }

    const body = summarizeMessageContent(m.type, m.content, {
      multiline: true,
      products: opts.products,
    });
    const formattedBody = body.includes('\n')
      ? body
          .split('\n')
          .map((line, i) => (i === 0 ? line : `   ${line}`))
          .join('\n')
      : body;

    lines.push(`${time ? `[${time}] ` : ''}**${sender}:** ${quotePrefix}${formattedBody}`);
  }

  // Summarize conversation state at the bottom so an LLM immediately sees who spoke last & about which product.
  const lastMsg = chronological[chronological.length - 1];
  const lastFromSeller = isSellerMessage(lastMsg, shopId, sellerUserId);
  const lastIsAuto = lastFromSeller && isAutoReplyMessage(lastMsg);
  const lastState = lastFromSeller
    ? lastIsAuto
      ? '🤖 Last message was an automated store greeting (human seller has not replied yet).'
      : '🏪 Seller replied last — make sure any follow-up directly acknowledges their answer.'
    : '⏳ You sent the last message (waiting for seller reply).';

  const summaryLines = ['', `📊 **Context Summary:** ${lastState}`];
  if (opts.targetItemId) {
    const targetNum = Number(opts.targetItemId);
    const discussedIds = new Set(
      messages.map(messageProductId).filter((x): x is number => x !== undefined),
    );
    if (discussedIds.has(targetNum)) {
      summaryLines.push(
        `📦 **Product Match:** Target item \`${opts.targetItemId}\` is **already part of this chat**.`,
      );
    } else if (discussedIds.size > 0) {
      summaryLines.push(
        `🆕 **Product Switch:** Earlier messages discussed item(s) \`${[...discussedIds].join(', ')}\`; your new message from this page attaches item \`${opts.targetItemId}\`.`,
      );
    } else {
      summaryLines.push(
        `🆕 **New Product Inquiry:** Item \`${opts.targetItemId}\` will be attached as product context.`,
      );
    }
  }
  if (shopId) {
    summaryLines.push(`🔗 ${BASE_URL}/shop/${shopId}`);
  }
  lines.push(...summaryLines);
  return lines.join('\n');
}

function normalizeForDuplicateCheck(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export type ChatSendBlockReason = 'unread_seller_reply' | 'duplicate_message';

/**
 * Guard `chat_seller(..., dryRun: false)` against sending disconnected or duplicate messages:
 * - Blocks if the buyer already sent the exact same normalized message recently (unless `force: true`).
 * - Blocks if the seller has unread human messages waiting to be read first (unless `force: true`).
 */
export function evaluateChatSendGuard(opts: {
  message: string;
  unreadCount?: number;
  messages: WebchatMessage[];
  shopId?: string | number;
  sellerUserId?: number;
  force?: boolean;
}): { allowed: boolean; reason?: ChatSendBlockReason; detail?: string } {
  if (opts.force) return { allowed: true };

  const normDraft = normalizeForDuplicateCheck(opts.message);
  const recent = [...opts.messages].reverse().sort(compareMessagesChronologically).slice(-8);

  if (normDraft.length > 0) {
    const dup = recent.find(
      (m) =>
        !isSellerMessage(m, opts.shopId, opts.sellerUserId) &&
        (m.type ?? 'text') === 'text' &&
        normalizeForDuplicateCheck(String(m.content?.text ?? '')) === normDraft,
    );
    if (dup) {
      return {
        allowed: false,
        reason: 'duplicate_message',
        detail: 'You already sent this exact question in the recent chat history.',
      };
    }
  }

  if ((opts.unreadCount ?? 0) > 0) {
    const hasHumanSellerMsg = recent.some(
      (m) => isSellerMessage(m, opts.shopId, opts.sellerUserId) && !isAutoReplyMessage(m),
    );
    if (hasHumanSellerMsg || recent.length > 0) {
      return {
        allowed: false,
        reason: 'unread_seller_reply',
        detail: `Seller has ${opts.unreadCount} unread message(s) in this chat — review them first so your reply connects naturally.`,
      };
    }
  }

  return { allowed: true };
}

// ─── Top-level browser DOM functions (no nested named functions for tsx safety) ─

/** Expand `#shopee-mini-chat-embedded` when it is in the collapsed floating badge state. */
function expandMiniChatDrawer(): { mounted: boolean; alreadyOpen: boolean; clicked: boolean } {
  const root = document.getElementById('shopee-mini-chat-embedded');
  if (!root) return { mounted: false, alreadyOpen: false, clicked: false };
  if (root.querySelector('textarea') || root.querySelector('input[placeholder]')) {
    return { mounted: true, alreadyOpen: true, clicked: false };
  }
  const svg = root.querySelector('svg.chat-icon');
  const clickable =
    (svg?.parentElement?.parentElement as HTMLElement | null) ??
    (root.firstElementChild as HTMLElement | null);
  if (!clickable) return { mounted: true, alreadyOpen: false, clicked: false };
  clickable.click();
  return { mounted: true, alreadyOpen: false, clicked: true };
}

/** Whether `#shopee-mini-chat-embedded` has finished mounting its composer textarea. */
function isChatComposerReady(): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  if (!root) return false;
  const ta = root.querySelector('textarea');
  if (!ta || ta.disabled) return false;
  const rect = ta.getBoundingClientRect();
  return rect.width > 40 && rect.height > 15;
}

/** Whether the active conversation pane has finished loading past the "Memuat ..." spinner. */
function isChatHistoryPaneSettled(): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  const mc = document.getElementById('messagesContainer');
  if (!root || !mc) return false;
  return !/Memuat\s*\.\.\.|Loading\s*\.\.\./i.test(mc.textContent ?? '');
}

/** Click a conversation entry in the mini-chat sidebar matching `targetName` (case-insensitive). */
function clickConversationRowInDom(targetName: string): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  if (!root) return false;
  const needle = targetName.trim().toLowerCase();
  const nodes = Array.from(root.querySelectorAll('div, span'));
  for (const el of nodes) {
    if (el.children.length > 0) continue;
    const txt = (el.textContent ?? '').trim().toLowerCase();
    if (txt === needle || (needle.length >= 3 && txt.includes(needle))) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        (el as HTMLElement).click();
        return true;
      }
    }
  }
  return false;
}

/** Fallback DOM reader if conversations were already cached in memory without refiring XHR. */
function scrapeDomConversationNames(maxItems: number): string[] {
  const root = document.getElementById('shopee-mini-chat-embedded');
  if (!root) return [];
  const names: string[] = [];
  const imgs = Array.from(root.querySelectorAll('img'));
  for (const img of imgs) {
    if (names.length >= maxItems) break;
    let row = img.parentElement;
    for (let d = 0; d < 4 && row && row !== root; d++) {
      const r = row.getBoundingClientRect();
      if (r.width >= 150 && r.height >= 40 && r.height <= 100) break;
      row = row.parentElement;
    }
    const text = (row?.textContent ?? '').trim().replace(/\s+/g, ' ');
    if (text && !names.includes(text)) names.push(text);
  }
  return names;
}

/** Set `#shopee-mini-chat-embedded textarea` via React's native value setter (for instant paste/clear). */
function setChatTextareaReactValue(nextValue: string): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  const ta = root?.querySelector('textarea') ?? null;
  if (!ta) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(ta, nextValue);
  } else {
    ta.value = nextValue;
  }
  ta.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: nextValue ? 'insertFromPaste' : 'deleteContentBackward',
      data: nextValue || null,
    }),
  );
  ta.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/** Inspect the mini-chat `<textarea>` value and its adjacent paper-plane Send button state. */
function inspectChatComposerState(): {
  textareaFound: boolean;
  value: string;
  sendButtonFound: boolean;
  sendButtonReady: boolean;
} {
  const root = document.getElementById('shopee-mini-chat-embedded');
  const ta = root?.querySelector('textarea') ?? null;
  if (!ta) {
    return { textareaFound: false, value: '', sendButtonFound: false, sendButtonReady: false };
  }
  const sendWrap = ta.nextElementSibling as HTMLElement | null;
  const svg = sendWrap?.querySelector('svg') ?? null;
  const icon = sendWrap?.querySelector('i') ?? null;
  const sendButtonFound = Boolean(sendWrap && svg);
  const iconClassCount = icon ? icon.classList.length : 0;
  const sendButtonReady =
    sendButtonFound && ta.value.trim().length > 0 && (iconClassCount >= 3 || !icon);
  return {
    textareaFound: true,
    value: ta.value,
    sendButtonFound,
    sendButtonReady,
  };
}

/** Click the paper-plane Send button immediately adjacent to `#shopee-mini-chat-embedded textarea`. */
function clickChatSendIcon(): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  const ta = root?.querySelector('textarea') ?? null;
  const sendWrap = ta?.nextElementSibling as HTMLElement | null;
  if (!ta || !sendWrap || ta.value.trim().length === 0) return false;
  const icon = (sendWrap.querySelector('i') as HTMLElement | null) ?? sendWrap;
  icon.click();
  return true;
}

// ─── WebChat network collector ───────────────────────────────────────────────

interface WebchatCaptureState {
  conversations: WebchatConversation[] | null;
  pinned: WebchatConversation[];
  lastMsgBatch: Record<string, WebchatMessage>;
  unreadTotal: number | undefined;
  redirection: WebchatRedirection | null;
  messagesByConv: Map<string, WebchatMessage[]>;
  latestMessages: WebchatMessage[] | null;
  productsById: Map<number, WebchatProductInfo>;
}

function attachWebchatCollector(page: Page): {
  state: WebchatCaptureState;
  detach: () => Promise<void>;
} {
  const state: WebchatCaptureState = {
    conversations: null,
    pinned: [],
    lastMsgBatch: {},
    unreadTotal: undefined,
    redirection: null,
    messagesByConv: new Map(),
    latestMessages: null,
    productsById: new Map(),
  };
  const pending: Promise<void>[] = [];

  const onResponse = (r: Response): void => {
    const url = r.url();
    if (!url.includes('webchat/api/')) return;
    if (r.status() < 200 || r.status() >= 300) return;

    if (/\/mini\/conversations\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            if (Array.isArray(j)) state.conversations = j as WebchatConversation[];
          })
          .catch(() => {}),
      );
    } else if (/\/mini\/conversations\/pinned\/list\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            if (Array.isArray(j)) state.pinned = j as WebchatConversation[];
          })
          .catch(() => {}),
      );
    } else if (/\/mini\/conversation\/last_msg_in_conversation_batch\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            if (j && typeof j === 'object' && !Array.isArray(j)) {
              Object.assign(state.lastMsgBatch, j as Record<string, WebchatMessage>);
            }
          })
          .catch(() => {}),
      );
    } else if (/\/mini\/conversation\/unread-count\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            const count = (j as { total_unread_count?: unknown } | null)?.total_unread_count;
            if (typeof count === 'number') state.unreadTotal = count;
          })
          .catch(() => {}),
      );
    } else if (/\/mini\/conversation\/redirection\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            if (j && typeof j === 'object') state.redirection = j as WebchatRedirection;
          })
          .catch(() => {}),
      );
    } else if (/\/mini\/products\/\d+\?/.test(url)) {
      pending.push(
        r
          .json()
          .then((j: unknown) => {
            const prod = j as WebchatProductInfo | null;
            if (prod && typeof prod.id === 'number') {
              state.productsById.set(prod.id, prod);
            }
          })
          .catch(() => {}),
      );
    } else {
      const msgMatch = /\/mini\/conversations\/([^/?]+)\/messages\?/.exec(url);
      if (msgMatch && r.request().method() === 'GET') {
        const convId = msgMatch[1];
        pending.push(
          r
            .json()
            .then((j: unknown) => {
              if (Array.isArray(j)) {
                const list = j as WebchatMessage[];
                state.messagesByConv.set(convId, list);
                state.latestMessages = list;
              }
            })
            .catch(() => {}),
        );
      }
    }
  };

  page.on('response', onResponse);
  return {
    state,
    detach: async () => {
      page.off('response', onResponse);
      await Promise.all(pending);
    },
  };
}

/** Click the page's "Chat Sekarang" / "Chat" button and wait for composer + history to settle. */
async function openSellerChatOnPage(
  page: Page,
  collector: { state: WebchatCaptureState },
): Promise<void> {
  if (!(await waitForButton(page, CHAT_BUTTON_PATTERN, 15000))) {
    throw new ToolError('Could not find the seller Chat button on this Shopee page.');
  }
  await page.waitForTimeout(1200);
  if (!(await clickButton(page, CHAT_BUTTON_PATTERN))) {
    throw new ToolError('The seller Chat button was disabled or could not be clicked.');
  }

  let ready = await pollUntil(() => page.evaluate(isChatComposerReady), {
    timeoutMs: 6000,
    intervalMs: 400,
  });
  if (!ready) {
    await clickButton(page, CHAT_BUTTON_PATTERN);
    ready = await pollUntil(() => page.evaluate(isChatComposerReady), {
      timeoutMs: 14000,
      intervalMs: 500,
    });
  }
  if (!ready) {
    throw new ToolError(
      'Shopee mini-chat drawer did not finish loading its message input in time.',
    );
  }

  // Wait for redirection + existing message history so context is always available!
  await pollUntil(
    async () =>
      collector.state.redirection !== null &&
      (collector.state.latestMessages !== null || (await page.evaluate(isChatHistoryPaneSettled))),
    { timeoutMs: 10000, intervalMs: 350 },
  );
  // Brief settle for `/mini/products/<id>` metadata lookup if any product cards are in thread.
  await page.waitForTimeout(500);
}

function assertAccountToolsAllowed(): void {
  if (accountToolsSetting() === 'off') {
    throw new ToolError(
      'Chat tools are disabled because SHOPEE_ACCOUNT_TOOLS=off (read-only mode).',
    );
  }
}

// ─── MCP Tool Registrations ──────────────────────────────────────────────────

export function registerChatTools(server: McpServer): void {
  registerAccountTool(
    tool(
      server,
      'read_chats',
      {
        description:
          'Read your Shopee buyer-seller chats with full product, variant, auto-reply, and message context. ' +
          'ALWAYS call this before `chat_seller` when continuing or checking an inquiry so your reply connects ' +
          'naturally to what the seller already said. ' +
          'Modes: (1) No target args -> lists recent conversations (set `unreadOnly: true` to filter unread, or ' +
          '`includeMessages: true` to expand full message threads of the top conversations in one go). ' +
          '(2) Pass `shopId`, `shopName`, `productUrl`, or `url` -> opens that seller conversation and returns the ' +
          'chronological message history, decoded product/variant cards, and a context summary.',
        inputSchema: {
          shopId: numericId('Numeric shop ID to read messages from a specific seller').optional(),
          shopName: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Filter or open a conversation by seller/shop name (case-insensitive)'),
          url: z
            .string()
            .url()
            .optional()
            .describe(
              `Shopee product or shop URL to check existing chat for, e.g. ${BASE_URL}/product/18498727/18724141229`,
            ),
          productUrl: z
            .string()
            .url()
            .optional()
            .describe('Alias for `url`: Shopee product or shop URL to check existing chat for'),
          unreadOnly: z
            .boolean()
            .default(false)
            .describe(
              'When listing conversations, only include chats with unread messages (default: false)',
            ),
          includeMessages: z
            .boolean()
            .default(false)
            .describe(
              'When listing conversations (no single shop specified), also open and read full message history for the top chats (up to 5, default: false)',
            ),
          limit: limitArg(20, 10, 'conversations or messages to return'),
        },
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      async ({ shopId, shopName, url, productUrl, unreadOnly, includeMessages, limit }) => {
        assertAccountToolsAllowed();

        const rawUrl = productUrl ?? url;
        const urlTarget =
          !shopId && rawUrl
            ? (() => {
                try {
                  return resolveChatTarget({ url: rawUrl });
                } catch {
                  return null;
                }
              })()
            : null;
        const resolvedShopId = shopId ?? urlTarget?.shopId;
        const targetItemId =
          urlTarget?.kind === 'product'
            ? urlTarget.itemId
            : rawUrl
              ? parseProductUrl(rawUrl)?.itemId
              : undefined;

        // Mode 1: Direct shop/product chat lookup via /shop/<shopId> -> click "Chat"
        if (resolvedShopId) {
          return shopeeCaptureAll(shopeeUrl(`/shop/${resolvedShopId}`), {
            apiMatches: ['shop/get_shop_base_v2'],
            interact: async (page, got) => {
              setLoggedIn(true);
              const collector = attachWebchatCollector(page);
              try {
                const shopResp = await collectedJson<ShopBaseResponse>(
                  got,
                  'shop/get_shop_base_v2',
                  {
                    timeoutMs: 30000,
                    orThrow: new ToolError(`Could not load shop \`${resolvedShopId}\`.`),
                  },
                );
                const resolvedName =
                  shopResp.data?.name ||
                  shopResp.data?.account?.username ||
                  `Shop ${resolvedShopId}`;

                await openSellerChatOnPage(page, collector);

                const convId = collector.state.redirection?.id;
                const msgs =
                  (convId ? collector.state.messagesByConv.get(convId) : undefined) ??
                  collector.state.latestMessages ??
                  [];
                const label = collector.state.redirection?.to_name || resolvedName;
                const convMeta = (collector.state.conversations ?? []).find(
                  (c) => String(c.to_shop_id) === String(resolvedShopId) || c.id === convId,
                );
                const unread =
                  convMeta?.unread_count ?? collector.state.redirection?.unread_count ?? 0;

                return formatMessageThread(
                  label,
                  resolvedShopId,
                  msgs,
                  limit,
                  collector.state.redirection?.to_id,
                  {
                    products: collector.state.productsById,
                    targetItemId,
                    unreadCount: unread,
                  },
                );
              } finally {
                await collector.detach();
              }
            },
          });
        }

        // Mode 2: Open floating mini-chat drawer on Shopee home page
        return shopeeCaptureAll(shopeeUrl('/'), {
          apiMatches: ['pages/get_category_tree'],
          interact: async (page, got) => {
            setLoggedIn(true);
            const collector = attachWebchatCollector(page);
            try {
              await collectedJson(got, 'pages/get_category_tree', { timeoutMs: 25000 });
              const mounted = await pollUntil(
                () =>
                  page.evaluate(() =>
                    Boolean(document.getElementById('shopee-mini-chat-embedded')),
                  ),
                { timeoutMs: 15000, intervalMs: 400 },
              );
              if (!mounted) {
                throw new ToolError('Shopee mini-chat widget did not appear on the home page.');
              }

              await page.waitForTimeout(800);
              await page.evaluate(expandMiniChatDrawer);

              let loaded = await pollUntil(() => collector.state.conversations !== null, {
                timeoutMs: 6000,
                intervalMs: 400,
              });
              if (!loaded) {
                await page.evaluate(expandMiniChatDrawer);
                loaded = await pollUntil(() => collector.state.conversations !== null, {
                  timeoutMs: 12000,
                  intervalMs: 500,
                });
              }
              await page.waitForTimeout(1000);

              const allMerged = mergeConversations(
                collector.state.conversations ?? [],
                collector.state.pinned,
                collector.state.lastMsgBatch,
              );
              const filtered = unreadOnly
                ? allMerged.filter((c) => (c.unread_count ?? 0) > 0)
                : allMerged;

              const openSidebarThread = async (
                conv: WebchatConversation,
                msgLimit = limit,
              ): Promise<string> => {
                collector.state.latestMessages = null;
                const targetLabel = conv.to_name ?? `Shop ${conv.to_shop_id ?? conv.id}`;
                const clicked = await page.evaluate(clickConversationRowInDom, targetLabel);
                if (clicked) {
                  await pollUntil(
                    () =>
                      collector.state.messagesByConv.has(conv.id) ||
                      collector.state.latestMessages !== null,
                    { timeoutMs: 8000, intervalMs: 350 },
                  );
                  await page.waitForTimeout(450);
                }
                const msgs =
                  collector.state.messagesByConv.get(conv.id) ??
                  collector.state.latestMessages ??
                  [];
                return formatMessageThread(
                  targetLabel,
                  conv.to_shop_id,
                  msgs,
                  msgLimit,
                  conv.to_id,
                  {
                    products: collector.state.productsById,
                    unreadCount: conv.unread_count,
                  },
                );
              };

              if (shopName) {
                const needle = shopName.toLowerCase();
                const matched = allMerged.find(
                  (c) =>
                    (c.to_name ?? '').toLowerCase().includes(needle) ||
                    String(c.to_shop_id ?? '') === needle,
                );
                if (!matched) {
                  return (
                    `ℹ️ No recent conversation matching "${shopName}".\n\n` +
                    formatConversationList(filtered, {
                      limit,
                      totalUnread: collector.state.unreadTotal,
                    })
                  );
                }
                return await openSidebarThread(matched);
              }

              if (includeMessages && filtered.length > 0) {
                const batchCount = Math.min(limit, 5, filtered.length);
                const sections: string[] = [
                  `💬 **Shopee Chat Threads** (expanded ${batchCount} of ${filtered.length}${unreadOnly ? ' unread' : ''} conversation${filtered.length === 1 ? '' : 's'})`,
                ];
                for (let i = 0; i < batchCount; i++) {
                  sections.push('---', await openSidebarThread(filtered[i], Math.max(limit, 10)));
                }
                return sections.join('\n\n');
              }

              if (allMerged.length === 0) {
                const domRows = await page.evaluate(scrapeDomConversationNames, limit);
                if (domRows.length > 0) {
                  return [
                    `💬 **Shopee Chats** (${domRows.length} visible in drawer)`,
                    '',
                    ...domRows.map((r, i) => `${i + 1}. ${truncate(r, 140)}`),
                  ].join('\n');
                }
              }

              return formatConversationList(filtered, {
                limit,
                totalUnread: collector.state.unreadTotal,
                filterNote: unreadOnly ? 'unread only' : undefined,
              });
            } finally {
              await collector.detach();
            }
          },
        });
      },
    ),
  );

  registerAccountTool(
    tool(
      server,
      'chat_seller',
      {
        description:
          '[Account] Context-aware seller chat tool: opens a Shopee product or shop page, opens the seller chat drawer, ' +
          'reads the existing conversation history (including product/variant cards and seller replies), and types `message` ' +
          'into the chat input box (<= ~2s human typing + paste). ' +
          'Safe & context-aware by default: `dryRun` defaults to `true` (previews existing chat history + verifies draft without sending). ' +
          'Even when `dryRun: false`, it automatically holds before sending if there are unread seller messages or a duplicate question ' +
          'so you never ask disconnected or repetitive questions (pass `force: true` once you have incorporated the latest context).',
        inputSchema: {
          shopId: numericId('Numeric shop ID (from search_products or get_shop_info)').optional(),
          itemId: numericId(
            'Numeric item ID (optional; omit to chat from the shop page)',
          ).optional(),
          url: z
            .string()
            .url()
            .optional()
            .describe(
              `Full Shopee product or shop URL, e.g. ${BASE_URL}/product/18498727/18724141229`,
            ),
          productUrl: z
            .string()
            .url()
            .optional()
            .describe('Alias for `url`: full Shopee product (or shop) URL'),
          message: z
            .string()
            .trim()
            .min(1, 'message cannot be empty')
            .max(1000, 'message must be at most 1000 characters')
            .describe(
              'Message text to type/send to the seller (make sure it connects to prior chat context!)',
            ),
          dryRun: z
            .boolean()
            .default(true)
            .describe(
              'When true (default), reads existing chat context and verifies the draft WITHOUT clicking Send. Set false to actually send.',
            ),
          force: z
            .boolean()
            .default(false)
            .describe(
              'When true with dryRun=false, bypasses the unread-reply / duplicate-question hold after you have reviewed the latest chat context.',
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ message, dryRun, force, ...targetArgs }) => {
        assertAccountToolsAllowed();
        const target = resolveChatTarget(targetArgs);
        const stateApi = target.kind === 'product' ? 'pdp/get_pc' : 'shop/get_shop_base_v2';

        return shopeeCaptureAll(shopeeUrl(target.pagePath), {
          apiMatches: [stateApi],
          interact: async (page, got) => {
            setLoggedIn(true);
            const collector = attachWebchatCollector(page);
            try {
              let sellerName = `Shop ${target.shopId}`;
              let productTitle: string | undefined;

              if (target.kind === 'product') {
                const pdp = await collectedJson<PdpResponse>(got, 'pdp/get_pc', {
                  timeoutMs: 35000,
                  orThrow: new ToolError('Could not load the product page. Nothing was sent.'),
                });
                sellerName = pdp.data?.shop_detailed?.name || sellerName;
                productTitle = pdp.data?.item?.title;
              } else {
                const shop = await collectedJson<ShopBaseResponse>(got, 'shop/get_shop_base_v2', {
                  timeoutMs: 35000,
                  orThrow: new ToolError('Could not load the shop page. Nothing was sent.'),
                });
                sellerName = shop.data?.name || shop.data?.account?.username || sellerName;
              }

              await openSellerChatOnPage(page, collector);

              if (collector.state.redirection?.is_blocked) {
                throw new ToolError(
                  `Cannot chat with ${sellerName}: this conversation is blocked.`,
                );
              }
              if (collector.state.redirection?.msg_limited) {
                throw new ToolError(
                  `Cannot chat with ${sellerName}: Shopee reports messaging is currently restricted for this chat.`,
                );
              }

              const activeSeller = collector.state.redirection?.to_name || sellerName;
              const convId = collector.state.redirection?.id;
              const priorMessages =
                (convId ? collector.state.messagesByConv.get(convId) : undefined) ??
                collector.state.latestMessages ??
                [];
              const convMeta = (collector.state.conversations ?? []).find(
                (c) => String(c.to_shop_id) === target.shopId || c.id === convId,
              );
              const unreadBefore =
                convMeta?.unread_count ?? collector.state.redirection?.unread_count ?? 0;

              const contextBlock = formatMessageThread(
                activeSeller,
                target.shopId,
                priorMessages,
                8,
                collector.state.redirection?.to_id,
                {
                  products: collector.state.productsById,
                  targetItemId: target.kind === 'product' ? target.itemId : undefined,
                  unreadCount: unreadBefore,
                },
              );

              // Safety hold on live sends (`dryRun: false`) if unread replies or duplicate question exist!
              if (!dryRun) {
                const guard = evaluateChatSendGuard({
                  message,
                  unreadCount: unreadBefore,
                  messages: priorMessages,
                  shopId: target.shopId,
                  sellerUserId: collector.state.redirection?.to_id,
                  force,
                });
                if (!guard.allowed) {
                  return [
                    `🛑 **Held before sending (\`${guard.reason}\`) — nothing was sent**`,
                    `⚠️ ${guard.detail}`,
                    `💬 Proposed message was: "${message}"`,
                    '',
                    contextBlock,
                    '',
                    '💡 Craft an updated message that connects naturally to the chat above, then call `chat_seller` with `dryRun: false, force: true` (or skip sending if the seller already answered your question!).',
                  ].join('\n');
                }
              }

              const composerLocator = page.locator('#shopee-mini-chat-embedded textarea').first();
              await page.evaluate(setChatTextareaReactValue, '');

              const tStart = Date.now();
              const plan = planChatTyping(message, MAX_CHAT_TYPING_MS);
              await (
                composerLocator as unknown as {
                  fill: (v: string, opts?: Record<string, unknown>) => Promise<void>;
                }
              ).fill(plan.typedText, { human_config: plan.humanConfig });
              if (plan.mode === 'hybrid_paste') {
                await page.evaluate(setChatTextareaReactValue, message);
              }
              const typingElapsedMs = Date.now() - tStart;
              await page.waitForTimeout(150);

              const check = await page.evaluate(inspectChatComposerState);
              if (!check.textareaFound || check.value !== message) {
                throw new ToolError(
                  'Failed to populate the Shopee chat input box. Nothing was sent.',
                );
              }
              if (!check.sendButtonFound) {
                throw new ToolError(
                  'Could not locate the Send button in Shopee mini-chat. Nothing was sent.',
                );
              }

              const link = `${BASE_URL}${target.pagePath}`;
              const contextLine =
                target.kind === 'product'
                  ? `📦 Target Product: ${productTitle ? `${truncate(productTitle, 90)} ` : ''}(\`${target.shopId}/${target.itemId}\`)`
                  : `🏪 Target Shop ID: \`${target.shopId}\``;

              if (dryRun) {
                await page.evaluate(setChatTextareaReactValue, '');
                const guardPreview = evaluateChatSendGuard({
                  message,
                  unreadCount: unreadBefore,
                  messages: priorMessages,
                  shopId: target.shopId,
                  sellerUserId: collector.state.redirection?.to_id,
                  force: false,
                });
                const guardLine = guardPreview.allowed
                  ? '🟢 Context check: clear to send (no duplicate question or unread hold)'
                  : `⚠️ Context warning: ${guardPreview.detail} (adjust message or pass \`force: true\` when sending)`;

                return [
                  `🧪 **Dry run (\`dryRun=true\`) — message verified, NOT sent**`,
                  `🏪 Seller: **${activeSeller}** (Shop ID \`${target.shopId}\`)`,
                  contextLine,
                  `💬 Draft verified in chat box: "${message}"`,
                  `⏱️ Input speed: ${(typingElapsedMs / 1000).toFixed(2)}s (${plan.mode === 'keystrokes' ? 'fast human keystrokes, 0 typos' : 'human prefix + instant paste'})`,
                  `📨 Send button state: ${check.sendButtonReady ? '✅ enabled & ready' : '⚠️ present (check state)'}`,
                  guardLine,
                  `🔗 ${link}`,
                  '',
                  '---',
                  contextBlock,
                  '',
                  '💡 Review the existing conversation context above to ensure your message connects naturally, then pass `dryRun: false` to send.',
                ].join('\n');
              }

              const sendResponsePromise = page
                .waitForResponse(
                  (r: Response) =>
                    r.url().includes('webchat/api/') &&
                    r.request().method() === 'POST' &&
                    /\/messages(\?|$)|\/send/i.test(r.url()),
                  { timeout: 12000 },
                )
                .catch(() => null);

              if (!(await page.evaluate(clickChatSendIcon))) {
                throw new ToolError(
                  'Could not click the Shopee chat Send button. Nothing was sent.',
                );
              }

              const sendResp = await sendResponsePromise;
              const cleared = await pollUntil(
                async () => (await page.evaluate(inspectChatComposerState)).value.trim() === '',
                { timeoutMs: 8000, intervalMs: 300 },
              );

              if (sendResp && (sendResp.status() < 200 || sendResp.status() >= 300)) {
                throw new ToolError(
                  `Shopee WebChat rejected the message (HTTP ${sendResp.status()}).`,
                );
              }
              if (!sendResp && !cleared) {
                throw new ToolError(
                  'Clicked Send, but Shopee did not confirm message delivery (input did not clear).',
                );
              }

              return [
                `✅ **Message sent to ${activeSeller}** (Shop ID \`${target.shopId}\`)`,
                contextLine,
                `💬 Sent: "${message}"`,
                `🔗 ${link}`,
                '',
                '---',
                contextBlock,
              ].join('\n');
            } finally {
              await collector.detach();
            }
          },
        });
      },
    ),
  );
}
