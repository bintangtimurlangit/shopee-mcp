/**
 * Context-aware buyer-to-seller chat tools (`read_chats` and `chat_seller`),
 * backed by Shopee's embedded mini-chat (`#shopee-mini-chat-embedded` /
 * `webchat/api`) inside the signed-in CloakBrowser session.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page, Request, Response } from 'playwright-core';
import { z } from 'zod';
import { accountToolsSetting, registerAccountTool, setLoggedIn } from '../account-mode.js';
import {
  ANTIBOT_ERROR,
  checkShopeeJson,
  collectedJson,
  shopeeCaptureAll,
  shopeeUrl,
} from '../api/client.js';
import { BASE_URL, CURRENCY, clickButton, pollUntil, waitForButton } from '../browser/session.js';
import type { PdpResponse, ShopBaseResponse } from '../api/types.js';
import { ToolError } from '../utils/errors.js';
import { formatPrice, truncate } from '../utils/format.js';
import { type ProductIds, limitArg, numericId, parseProductUrl, tool } from './shared.js';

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

/** How long a chat that does not exist yet gets to show a history before it counts as empty. */
const NEW_CHAT_HISTORY_MS = 6000;

/** How many recent messages `chat_seller` shows with its answer. */
const CONTEXT_MESSAGES = 8;

/** Shopee's chat app sends a message with a POST here. */
const SEND_REQUEST = /\/webchat\/api\/[^?]*\/messages(\?|$)/;

export interface FastTypingPlan {
  mode: 'keystrokes' | 'hybrid_paste';
  typedText: string;
  humanConfig: Record<string, unknown>;
}

/**
 * Compute a CloakBrowser `human_config` override (and whether to hybrid-paste
 * long messages) so focusing + filling the chat box finishes within `budgetMs`
 * (default 2000ms) with zero artificial typos while keeping real keystroke events.
 *
 * Only text before the first control character is typed. A typed newline is an
 * Enter press, which sends the message; pasted, it is only a line break.
 */
export function planChatTyping(
  message: string,
  budgetMs: number = MAX_CHAT_TYPING_MS,
): FastTypingPlan {
  const chars = [...message];
  const typeable = [...message.split(/\p{Cc}/u, 1)[0]];
  const mode =
    chars.length <= FULL_KEYSTROKE_CHAR_LIMIT && typeable.length === chars.length
      ? 'keystrokes'
      : 'hybrid_paste';
  const typedChars = mode === 'keystrokes' ? chars : typeable.slice(0, HYBRID_PREFIX_CHARS);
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
  message_option?: number;
}

interface WebchatRedirection {
  id?: string;
  to_id?: number;
  to_name?: string;
  to_shop_id?: number;
  unread_count?: number;
  is_blocked?: boolean;
  msg_limited?: boolean;
  /** The chat does not exist until its first message, so its history can load late or never. */
  faking?: boolean;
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
  const site = new URL(BASE_URL).host;
  let { shopId, itemId } = args;
  for (const link of [args.productUrl, args.url]) {
    if (!link) continue;
    // The same ID is another shop on another country's Shopee.
    const host = /^\s*(?:https?:\/\/)?(?:[^/@]*@)?([\w-]+(?:\.[\w-]+)+)/i.exec(link)?.[1];
    if (host && !`.${host.toLowerCase()}`.endsWith(`.${site}`)) {
      throw new ToolError(`That link is for ${host}, but this server uses ${site}.`);
    }
    const linked: Partial<ProductIds> = parseProductUrl(link) ?? {
      shopId: /\/shop\/(\d+)/.exec(link)?.[1],
    };
    if (
      (shopId && linked.shopId && shopId !== linked.shopId) ||
      (itemId && linked.itemId && itemId !== linked.itemId)
    ) {
      throw new ToolError('The IDs and links you passed are for different shops or products.');
    }
    shopId ??= linked.shopId;
    itemId ??= linked.itemId;
  }

  if (!shopId) {
    throw new ToolError(
      'Please provide `shopId` (with optional `itemId`), or a Shopee `productUrl` / `url`.',
    );
  }
  return itemId
    ? { kind: 'product', shopId, itemId, pagePath: `/product/${shopId}/${itemId}` }
    : { kind: 'shop', shopId, pagePath: `/shop/${shopId}` };
}

/**
 * Whether Shopee saved a message without delivering it. `message_option` is a
 * set of flags: 16 marks filtered words, and 66496 its cancel-order warning.
 */
function wasNotDelivered(messageOption: unknown): boolean {
  const flags = Number(messageOption ?? 0);
  return [16, 66496].some((flag) => (flags & flag) === flag);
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
      : wasNotDelivered(m.message_option)
        ? '🧑 You [Not delivered]'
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
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return words || text.trim();
}

export type ChatSendBlockReason = 'unread_seller_reply' | 'duplicate_message';

/**
 * Guard `chat_seller(..., dryRun: false)` against sending disconnected or duplicate messages:
 * - Blocks if the buyer already sent the exact same normalized message recently (unless `force: true`).
 * - Blocks if the chat has unread messages, or an unknown number of them (unless `force: true`).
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
        !wasNotDelivered(m.message_option) &&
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

  if (opts.unreadCount === undefined || opts.unreadCount > 0) {
    return {
      allowed: false,
      reason: 'unread_seller_reply',
      detail:
        opts.unreadCount === undefined
          ? 'Shopee did not say whether this chat has unread messages — review it first.'
          : `Seller has ${opts.unreadCount} unread message(s) in this chat — review them first so your reply connects naturally.`,
    };
  }

  return { allowed: true };
}

/** The seller chat on screen, once Shopee has confirmed whose it is and its history has loaded. */
export interface OpenChat {
  id: string;
  sellerName: string | undefined;
  sellerUserId: number | undefined;
  messages: WebchatMessage[];
  /** Undefined when Shopee reported no count. */
  unreadCount: number | undefined;
}

type ChatEvidence = Pick<WebchatCaptureState, 'redirection' | 'messagesByConv' | 'conversations'>;

/**
 * Read the open chat out of Shopee's own responses. Throws when they do not
 * show that it belongs to `shopId`, or when its history is missing: a message
 * must not reach another shop, and an unloaded history is not an empty one.
 */
export function confirmOpenChat(state: ChatEvidence, shopId: string): OpenChat {
  const { redirection } = state;
  if (!redirection?.id || String(redirection.to_shop_id) !== shopId) {
    throw new ToolError(
      `Shopee did not confirm that the open chat belongs to shop \`${shopId}\`, so nothing was read or sent. Retry in a moment.`,
    );
  }
  const messages =
    state.messagesByConv.get(redirection.id) ?? (redirection.faking ? [] : undefined);
  if (!messages) {
    throw new ToolError('The chat history did not load, so nothing was sent. Retry in a moment.');
  }
  const listed = state.conversations?.find((c) => c.id === redirection.id)?.unread_count ?? 0;
  return {
    id: redirection.id,
    sellerName: redirection.to_name,
    sellerUserId: redirection.to_id,
    messages,
    // Opening the chat marks it read, so a 0 in the list, which loads later, proves nothing.
    unreadCount:
      typeof redirection.unread_count === 'number'
        ? Math.max(redirection.unread_count, listed)
        : undefined,
  };
}

/** Conversations with exactly this seller name (or shop ID), else those whose name contains it. */
export function findConversations(
  conversations: WebchatConversation[],
  shopName: string,
): WebchatConversation[] {
  const needle = shopName.trim().toLowerCase();
  const nameOf = (c: WebchatConversation): string => (c.to_name ?? '').trim().toLowerCase();
  const exact = conversations.filter(
    (c) => nameOf(c) === needle || String(c.to_shop_id ?? '') === needle,
  );
  return exact.length > 0 ? exact : conversations.filter((c) => nameOf(c).includes(needle));
}

export type SendVerdict =
  { outcome: 'sent' } | { outcome: 'unconfirmed' } | { outcome: 'refused'; reason: string };

/**
 * What Shopee's answer to a send proves. A delivered message comes back as the
 * saved message, with its ID. A refusal is a 4xx, or a 200 whose body is an error.
 */
export function sendVerdict(status: number, body: unknown): SendVerdict {
  const { id, error, error_code, message, message_option } = (body ?? {}) as Record<
    string,
    unknown
  >;
  if (wasNotDelivered(message_option)) {
    return { outcome: 'refused', reason: "blocked by Shopee's message filter" };
  }
  const failure = error || error_code;
  if (failure || (status >= 400 && status < 500)) {
    return { outcome: 'refused', reason: String(failure || message || `HTTP ${status}`) };
  }
  return { outcome: status >= 200 && status < 300 && id ? 'sent' : 'unconfirmed' };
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

/** Whether the sidebar shows any of `names` yet. On a slow page its rows appear seconds after the list's response. */
function isConversationListDrawn(names: string[]): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  return Array.from(root?.querySelectorAll('div, span') ?? []).some(
    (el) => el.children.length === 0 && names.includes((el.textContent ?? '').trim()),
  );
}

/** Click the mini-chat sidebar entry named exactly `targetName`. Only the rows on screen exist in the page. */
function clickConversationRowInDom(targetName: string): boolean {
  const root = document.getElementById('shopee-mini-chat-embedded');
  if (!root) return false;
  const needle = targetName.trim();
  const nodes = Array.from(root.querySelectorAll('div, span'));
  for (const el of nodes) {
    if (el.children.length > 0) continue;
    if ((el.textContent ?? '').trim() === needle) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        (el as HTMLElement).click();
        return true;
      }
    }
  }
  return false;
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
            if (!j || typeof j !== 'object') return;
            state.redirection = j as WebchatRedirection;
            const { to_shop_id, unread_count } = state.redirection;
            if (unread_count) unshownReplies.set(String(to_shop_id), unread_count);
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
                // Older pages of the same chat arrive as separate responses.
                const known = state.messagesByConv.get(convId) ?? [];
                const added = (j as WebchatMessage[]).filter(
                  (m) => !known.some((k) => k.id === m.id),
                );
                state.messagesByConv.set(convId, [...known, ...added]);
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

/** The conversation a send request is for. */
function sentTo(request: Request): string | undefined {
  return /"conversation_id":\s*"?(\w+)/.exec(request.postData() ?? '')?.[1];
}

/**
 * Unread counts, by shop ID, of chats whose messages no reply has shown yet.
 * Opening a chat marks it read on Shopee, so without this a retry after a
 * failed or cancelled call would find nothing unread and send.
 */
const unshownReplies = new Map<string, number>();

/** Forget a chat's unread count once a reply has shown at least that many of its messages. */
function markShown(shopId: string, shown: number): void {
  if ((unshownReplies.get(shopId) ?? 0) <= shown) unshownReplies.delete(shopId);
}

/** Click the page's "Chat Sekarang" / "Chat" button and wait until `shopId`'s chat and its history are open. */
async function openSellerChatOnPage(
  page: Page,
  { state }: { state: WebchatCaptureState },
  shopId: string,
): Promise<OpenChat> {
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

  const opened = Date.now();
  await pollUntil(
    () =>
      state.messagesByConv.has(state.redirection?.id ?? '') ||
      (state.redirection?.faking === true && Date.now() - opened > NEW_CHAT_HISTORY_MS),
    { timeoutMs: 20000, intervalMs: 350 },
  );
  // Brief settle for `/mini/products/<id>` metadata lookup if any product cards are in thread.
  await page.waitForTimeout(500);
  const chat = confirmOpenChat(state, shopId);
  return { ...chat, unreadCount: unshownReplies.get(shopId) ?? chat.unreadCount };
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
          'chronological message history, decoded product/variant cards, and a context summary. ' +
          'Reading messages marks that chat as read, and opening a shop you never messaged starts an empty chat, as in the Shopee app.',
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
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (
        { shopId, shopName, url, productUrl, unreadOnly, includeMessages, limit },
        { signal },
      ) => {
        assertAccountToolsAllowed();

        const target =
          shopId || productUrl || url ? resolveChatTarget({ shopId, productUrl, url }) : undefined;
        const resolvedShopId = target?.shopId;
        const targetItemId = target?.kind === 'product' ? target.itemId : undefined;

        // Mode 1: Direct shop/product chat lookup via /shop/<shopId> -> click "Chat"
        if (resolvedShopId) {
          const thread = await shopeeCaptureAll(shopeeUrl(`/shop/${resolvedShopId}`), {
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

                const chat = await openSellerChatOnPage(page, collector, resolvedShopId);
                return formatMessageThread(
                  chat.sellerName || resolvedName,
                  resolvedShopId,
                  chat.messages,
                  limit,
                  chat.sellerUserId,
                  {
                    products: collector.state.productsById,
                    targetItemId,
                    unreadCount: chat.unreadCount,
                  },
                );
              } finally {
                await collector.detach();
              }
            },
          });
          if (!signal.aborted) markShown(resolvedShopId, limit);
          return thread;
        }

        // Mode 2: Open floating mini-chat drawer on Shopee home page
        const shown = new Map<string, number>();
        const reply = await shopeeCaptureAll(shopeeUrl('/'), {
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
              if (!loaded) {
                throw new ToolError('Your Shopee chat list did not load. Retry in a moment.');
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
                const targetLabel = conv.to_name ?? `Shop ${conv.to_shop_id ?? conv.id}`;
                const shopKey = String(conv.to_shop_id);
                if (conv.unread_count) unshownReplies.set(shopKey, conv.unread_count);
                const names = allMerged.map((c) => (c.to_name ?? '').trim()).filter(Boolean);
                await pollUntil(() => page.evaluate(isConversationListDrawn, names), {
                  timeoutMs: 15000,
                  intervalMs: 350,
                });
                const clicked = await page.evaluate(clickConversationRowInDom, targetLabel);
                if (clicked) {
                  await pollUntil(() => collector.state.messagesByConv.has(conv.id), {
                    timeoutMs: 15000,
                    intervalMs: 350,
                  });
                  await page.waitForTimeout(450);
                }
                const msgs = collector.state.messagesByConv.get(conv.id);
                if (!msgs) {
                  throw new ToolError(
                    `The messages with ${targetLabel} did not load. ` +
                      (conv.to_shop_id
                        ? `Call \`read_chats\` with \`shopId: "${conv.to_shop_id}"\` to open that chat directly.`
                        : 'Retry in a moment.'),
                  );
                }
                shown.set(shopKey, msgLimit);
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
                const matches = findConversations(allMerged, shopName);
                if (matches.length === 0) {
                  return (
                    `ℹ️ No recent conversation matching "${shopName}".\n\n` +
                    formatConversationList(filtered, {
                      limit,
                      totalUnread: collector.state.unreadTotal,
                    })
                  );
                }
                if (matches.length > 1) {
                  return formatConversationList(matches, {
                    limit,
                    filterNote: `several match "${shopName}", so pass \`shopId\` to open one`,
                  });
                }
                return await openSidebarThread(matches[0]);
              }

              if (includeMessages && filtered.length > 0) {
                const batchCount = Math.min(limit, 5, filtered.length);
                const sections: string[] = [
                  `💬 **Shopee Chat Threads** (expanded ${batchCount} of ${filtered.length}${unreadOnly ? ' unread' : ''} conversation${filtered.length === 1 ? '' : 's'})`,
                ];
                for (let i = 0; i < batchCount; i++) {
                  const thread = await openSidebarThread(filtered[i], Math.max(limit, 10)).catch(
                    (e: unknown) => {
                      if (e instanceof ToolError) return `⚠️ ${e.message}`;
                      throw e;
                    },
                  );
                  sections.push('---', thread);
                }
                return sections.join('\n\n');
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
        if (!signal.aborted) shown.forEach((count, shop) => markShown(shop, count));
        return reply;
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
          'Even when `dryRun: false`, it sends only once the chat history has loaded, and holds if there are unread seller messages or a duplicate question ' +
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
      async ({ message: rawMessage, dryRun, force, ...targetArgs }, { signal }) => {
        assertAccountToolsAllowed();
        // The browser stores line breaks as \n, and the draft is compared with what it stored.
        const message = rawMessage.replace(/\r\n?/g, '\n');
        const target = resolveChatTarget(targetArgs);
        const stateApi = target.kind === 'product' ? 'pdp/get_pc' : 'shop/get_shop_base_v2';

        // What became of a message that left the browser. An error on the page afterwards must not hide it.
        let outcome: string | ToolError | undefined;
        const reply = await shopeeCaptureAll(shopeeUrl(target.pagePath), {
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

              const chat = await openSellerChatOnPage(page, collector, target.shopId);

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

              const activeSeller = chat.sellerName || sellerName;

              const contextBlock = formatMessageThread(
                activeSeller,
                target.shopId,
                chat.messages,
                CONTEXT_MESSAGES,
                chat.sellerUserId,
                {
                  products: collector.state.productsById,
                  targetItemId: target.kind === 'product' ? target.itemId : undefined,
                  unreadCount: chat.unreadCount,
                },
              );

              // Safety hold on live sends (`dryRun: false`) if unread replies or duplicate question exist!
              if (!dryRun) {
                const guard = evaluateChatSendGuard({
                  message,
                  unreadCount: chat.unreadCount,
                  messages: chat.messages,
                  shopId: target.shopId,
                  sellerUserId: chat.sellerUserId,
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
                  unreadCount: chat.unreadCount,
                  messages: chat.messages,
                  shopId: target.shopId,
                  sellerUserId: chat.sellerUserId,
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

              if (signal.aborted) throw new ToolError('The call was cancelled. Nothing was sent.');
              // Someone can open another chat in the browser window, so check the message as it
              // leaves. Once ours is out, the others are theirs.
              let left: 'ours' | 'stray' | undefined;
              await page.route(SEND_REQUEST, (route) => {
                if (route.request().method() !== 'POST' || left === 'ours') return route.fallback();
                left ??= sentTo(route.request()) === chat.id ? 'ours' : 'stray';
                return left === 'ours'
                  ? route.fallback()
                  : route.fulfill({ status: 403, json: { message: 'wrong_conversation' } });
              });
              const sendResponse = page
                .waitForResponse(
                  (r: Response) =>
                    SEND_REQUEST.test(r.url()) &&
                    r.request().method() === 'POST' &&
                    (left === 'stray' || sentTo(r.request()) === chat.id),
                  { timeout: 15000 },
                )
                .catch(() => null);

              if (!(await page.evaluate(clickChatSendIcon))) {
                throw new ToolError(
                  'Could not click the Shopee chat Send button. Nothing was sent.',
                );
              }

              const response = await sendResponse;
              const body: unknown = await response?.json().catch(() => null);
              if (left === 'stray') {
                throw new ToolError(
                  'Another chat was open in the browser window, so the message was stopped. Nothing was sent.',
                );
              }
              const verdict = sendVerdict(response?.status() ?? 0, body);
              if (verdict.outcome === 'refused') {
                if ((body as { error?: unknown } | null)?.error === ANTIBOT_ERROR) {
                  await checkShopeeJson(body, 'webchat messages');
                }
                throw new ToolError(
                  `Shopee refused the message (${verdict.reason}). It was not sent.`,
                );
              }
              if (verdict.outcome === 'unconfirmed') {
                outcome = new ToolError(
                  'Shopee did not confirm the message, so it may or may not have been sent. ' +
                    'Check the chat with `read_chats` before you try again.',
                );
                throw outcome;
              }

              outcome = [
                `✅ **Message sent to ${activeSeller}** (Shop ID \`${target.shopId}\`)`,
                contextLine,
                `💬 Sent: "${message}"`,
                `🔗 ${link}`,
                '',
                '---',
                contextBlock,
              ].join('\n');
              return outcome;
            } finally {
              await page.unroute(SEND_REQUEST).catch(() => {});
              await collector.detach();
            }
          },
        }).catch((e: unknown) => {
          if (typeof outcome === 'string') return outcome;
          throw outcome ?? e;
        });
        if (!signal.aborted) markShown(target.shopId, CONTEXT_MESSAGES);
        return reply;
      },
    ),
  );
}
