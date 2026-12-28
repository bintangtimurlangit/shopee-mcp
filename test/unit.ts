/**
 * Offline unit tests for pure helpers — no browser, no login, no network.
 * Unlike test/smoke.ts (live), this is safe to run in CI on every push.
 *
 * Run with: npm run test:unit
 */
import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  flattenSearchItems,
  formatResultList,
  resultData,
  searchShape,
} from '../src/tools/search.js';
import { formatPrice, formatCount, formatDateTime } from '../src/utils/format.js';
import {
  priceText,
  specLines,
  shippingLines,
  sellerLines,
  voucherPrice,
  summarizeProduct,
  formatProduct,
  formatComparison,
  productShape,
} from '../src/tools/product.js';
import { tool } from '../src/tools/shared.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { buildSearchPath } from '../src/tools/search.js';
import { parseProductRef, parseProductUrl, requireProductIds } from '../src/tools/shared.js';
import { NotedError, ToolError, withErrorHandling } from '../src/utils/errors.js';
import { starBreakdown, formatReview } from '../src/tools/reviews.js';
import { formatDuration, formatShop, formatShopResult } from '../src/tools/shop.js';
import { collectFlashItems, flashStockText } from '../src/tools/flashsale.js';
import {
  formatCart,
  modelOptionLabels,
  pickModel,
  matchCartLine,
  findControl,
  formatAdded,
  lineUpdates,
  rowOf,
} from '../src/tools/cart.js';
import type { ControlQuery } from '../src/tools/cart.js';
import {
  humanizeLabel,
  collectOrders,
  formatOrder,
  formatOrderDetail,
  voucherBenefit,
  decodeNotificationText,
  formatNotification,
} from '../src/tools/account.js';
import { shopVouchersFrom, formatShopVouchers } from '../src/tools/actions.js';
import {
  resolveChatTarget,
  summarizeMessageContent,
  mergeConversations,
  formatConversationList,
  formatMessageThread,
  planChatTyping,
  isAutoReplyMessage,
  evaluateChatSendGuard,
  confirmOpenChat,
  findConversations,
  sendVerdict,
  registerChatTools,
} from '../src/tools/chat.js';
import {
  accountToolsSetting,
  registerAccountTool,
  setLoggedIn,
  refreshAccountMode,
} from '../src/account-mode.js';
import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildVariantRows, stockLookupLabels } from '../src/tools/variants.js';
import {
  shopeeCapture,
  endCooldownIfClear,
  checkShopeeJson,
  collectedJson,
  requireLogin,
  ShopeeAPIError,
  ShopeeAuthRequiredError,
  assertNotCoolingDown,
  resetCooldown,
  spaceWrites,
} from '../src/api/client.js';
import { parseLockTarget } from '../src/profile-lock.js';
import { nodeCheck, displayCheck, cacheCheck, formatReport } from '../src/doctor.js';
import { pruneBuilds, staleBuilds, cacheRoot } from '../src/browser-cache.js';
import { explainProfileInUse } from '../src/tools/status.js';
import {
  categoryPath,
  findCategory,
  formatCategories,
  formatCategoryListing,
  formatRecommendations,
  formatSuggestions,
  hintFor,
  pdpFeed,
  hintKeywords,
  recommendItems,
  trendingQueries,
} from '../src/tools/discover.js';
import type {
  CategoryTreeResponse,
  RecommendResponse,
  SearchHintResponse,
  TrendingResponse,
} from '../src/tools/discover.js';
import type { CollectedResponse } from '../src/browser/session.js';
import { readFileSync } from 'node:fs';
import {
  checkoutPreviewFrom,
  formatCheckoutPreview,
  lineKey,
  linesToPreview,
  restoreTicks,
  selectionUpdates,
  togglesFor,
} from '../src/tools/checkout.js';
import type { CartItem } from '../src/tools/cart.js';

// The anti-bot pause is module state; one test tripping it must not block the next.
afterEach(resetCooldown);
import { cached } from '../src/utils/cache.js';
import {
  regionFor,
  localeFrom,
  clickButton,
  exactly,
  pollUntil,
  waitForCollected,
} from '../src/browser/session.js';
import type { ButtonPattern } from '../src/browser/session.js';
import { idleTimer } from '../src/browser/idle.js';
import { envMs } from '../src/utils/env.js';
import type { Page } from 'playwright-core';
import type {
  SearchItem,
  ItemBasic,
  PdpModel,
  PdpItem,
  PdpResponse,
  Rating,
} from '../src/api/types.js';

function fakeItemBasic(overrides: Partial<ItemBasic> = {}): ItemBasic {
  return {
    itemid: 1,
    shopid: 1,
    name: 'Test Product',
    price: 1000000,
    price_min: 1000000,
    price_max: 1000000,
    price_before_discount: 0,
    currency: 'IDR',
    stock: 10,
    sold: 5,
    historical_sold: 5,
    item_rating: { rating_star: 4.5, rating_count: [] },
    shop_location: 'Jakarta',
    is_official_shop: false,
    ...overrides,
  };
}

/** A newer card-shaped result, as observed live on shopee.com.my. */
function fakeCard(overrides: Partial<SearchItem> = {}): SearchItem {
  return {
    itemid: 43174409162,
    shopid: 1432004273,
    item_basic: null as unknown as ItemBasic,
    item_data: {
      item_card_display_price: {
        price: 22555000,
        strikethrough_price: 47806000,
        original_price: 47806000,
        discount: 53,
      },
      item_card_display_sold_count: {
        historical_sold_count: 23758,
        monthly_sold_count: 19370,
        historical_sold_count_text: '20k+ sold',
      },
      item_rating: { rating_star: 4.97, rating_count: [] },
    },
    item_card_displayed_asset: {
      name: 'Ugreen Nexode Power Bank 20000mAh 130W',
      shop_location: 'Selangor',
    },
    ...overrides,
  };
}

// ─── flattenSearchItems: legacy item_basic shape (the #25 fix) ─────────────

test('flattenSearchItems: normalises plain cards with item_basic', () => {
  const b = fakeItemBasic({ itemid: 1, name: 'Legacy', shop_location: 'Jakarta' });
  const items: SearchItem[] = [{ itemid: 1, shopid: 1, item_basic: b }];
  const [r] = flattenSearchItems(items);
  assert.equal(r.name, 'Legacy');
  assert.equal(r.price, 1000000);
  assert.equal(r.currency, 'IDR');
  assert.equal(r.shopLocation, 'Jakarta');
  assert.equal(r.ratingStar, 4.5);
});

test('flattenSearchItems: flattens a recommendation/ads card with real_items', () => {
  // Reproduces the exact crash from #25: a card with no top-level item_basic,
  // whose real products are nested under real_items.
  const b1 = fakeItemBasic({ itemid: 1 });
  const b2 = fakeItemBasic({ itemid: 2 });
  const adsCard = {
    itemid: 0,
    shopid: 0,
    item_basic: null as unknown as ItemBasic,
    real_items: [{ item_basic: b1 }, { item_basic: b2 }],
  };
  assert.deepEqual(
    flattenSearchItems(adsCard ? [adsCard] : []).map((r) => r.itemid),
    [1, 2],
  );
});

test('flattenSearchItems: mixes plain and ads cards in order', () => {
  const plain = fakeItemBasic({ itemid: 1 });
  const nested = fakeItemBasic({ itemid: 2 });
  const items = [
    { itemid: 1, shopid: 1, item_basic: plain },
    {
      itemid: 0,
      shopid: 0,
      item_basic: null as unknown as ItemBasic,
      real_items: [{ item_basic: nested }],
    },
  ];
  assert.deepEqual(
    flattenSearchItems(items).map((r) => r.itemid),
    [1, 2],
  );
});

test('flattenSearchItems: drops a card with neither item_basic nor real_items', () => {
  const dead = { itemid: 0, shopid: 0, item_basic: null as unknown as ItemBasic };
  assert.deepEqual(flattenSearchItems([dead]), []);
});

test('flattenSearchItems: drops null item_basic entries nested in real_items', () => {
  const good = fakeItemBasic({ itemid: 1 });
  const card = {
    itemid: 0,
    shopid: 0,
    item_basic: null as unknown as ItemBasic,
    real_items: [{ item_basic: good }, { item_basic: null as unknown as ItemBasic }],
  };
  assert.deepEqual(
    flattenSearchItems([card]).map((r) => r.itemid),
    [1],
  );
});

test('flattenSearchItems: handles null/undefined items list', () => {
  assert.deepEqual(flattenSearchItems(null), []);
  assert.deepEqual(flattenSearchItems(undefined), []);
});

// ─── flattenSearchItems: newer card shape (shopee.com.my) ──────────────────

test('flattenSearchItems: reads a newer card with item_basic null', () => {
  const [r] = flattenSearchItems([fakeCard()]);
  assert.equal(r.name, 'Ugreen Nexode Power Bank 20000mAh 130W');
  assert.equal(r.itemid, 43174409162);
  assert.equal(r.shopid, 1432004273);
  assert.equal(r.price, 22555000);
  assert.equal(r.priceBeforeDiscount, 47806000);
  assert.equal(r.ratingStar, 4.97);
  assert.equal(r.shopLocation, 'Selangor');
});

test('flattenSearchItems: prefers Shopee pre-formatted sold text on newer cards', () => {
  const [r] = flattenSearchItems([fakeCard()]);
  assert.equal(r.soldText, '20k+ sold');
  assert.equal(r.sold, 23758);
});

test('flattenSearchItems: leaves currency undefined on newer cards', () => {
  // Newer cards carry no currency field; the caller falls back to the region's.
  const [r] = flattenSearchItems([fakeCard()]);
  assert.equal(r.currency, undefined);
});

test('flattenSearchItems: a newer card with real_items stays one product', () => {
  // real_items on a newer card describes the SAME product, not extra ones —
  // fanning it out would emit a duplicate per entry.
  const card = fakeCard({
    real_items: [
      { item_id: 24782704787, shop_id: 64923440, info: 'AB:711473|...' },
    ] as unknown as SearchItem['real_items'],
  });
  assert.equal(flattenSearchItems([card]).length, 1);
});

test('flattenSearchItems: virtual cards resolve identity from real_items', () => {
  // Some newer cards are "virtual item" placeholders: the top-level ids are a
  // synthetic selection model that pdp/get_pc rejects with 266900504. The real
  // purchasable listing is in real_items[0] — use that for links and lookups.
  const card = fakeCard({
    itemid: 43174409162,
    shopid: 1432004273,
    real_items: [
      { item_id: 24782704787, shop_id: 64923440, info: 'AB:711473|...' },
    ] as unknown as SearchItem['real_items'],
  });
  const [r] = flattenSearchItems([card]);
  assert.equal(r.itemid, 24782704787, 'should use the real item id');
  assert.equal(r.shopid, 64923440, 'should use the real shop id');
  // Display still comes from the card the user actually sees.
  assert.equal(r.name, 'Ugreen Nexode Power Bank 20000mAh 130W');
  assert.equal(r.price, 22555000);
});

test('flattenSearchItems: a newer card without real_items keeps its own ids', () => {
  const [r] = flattenSearchItems([fakeCard()]);
  assert.equal(r.itemid, 43174409162);
  assert.equal(r.shopid, 1432004273);
});

test('flattenSearchItems: drops a newer card missing a name or price', () => {
  const noName = fakeCard({ item_card_displayed_asset: { name: '', shop_location: 'Selangor' } });
  assert.deepEqual(flattenSearchItems([noName]), []);
  const noPrice = fakeCard({ item_data: { item_card_display_price: null } });
  assert.deepEqual(flattenSearchItems([noPrice]), []);
});

test('flattenSearchItems: handles a response mixing both shapes', () => {
  const legacy = { itemid: 1, shopid: 1, item_basic: fakeItemBasic({ itemid: 1 }) };
  const out = flattenSearchItems([legacy, fakeCard()]);
  assert.deepEqual(
    out.map((r) => r.itemid),
    [1, 43174409162],
  );
});

// ─── formatPrice ────────────────────────────────────────────────────────────

test('formatPrice: divides by 100000 and formats IDR with Rp prefix', () => {
  assert.equal(formatPrice(15000000000, 'IDR'), 'Rp150.000');
});

test('formatPrice: rounds fractional amounts', () => {
  assert.equal(formatPrice(15000050000, 'IDR'), 'Rp150.001');
});

test('formatPrice: renders MYR with RM and two decimals', () => {
  // RM225.55 — rounding to whole units here would silently drop sen.
  assert.equal(formatPrice(22555000, 'MYR'), 'RM225.55');
});

test('formatPrice: renders SGD with S$ and two decimals', () => {
  assert.equal(formatPrice(1999000, 'SGD'), 'S$19.99');
});

test('formatPrice: renders TWD with NT$ and no decimals', () => {
  assert.equal(formatPrice(50000000, 'TWD'), 'NT$500');
});

test('formatPrice: THB and PHP show decimals only when the amount has them', () => {
  assert.equal(formatPrice(129000000, 'THB'), '฿1,290');
  assert.equal(formatPrice(1250000, 'THB'), '฿12.5');
  assert.equal(formatPrice(129900000, 'PHP'), '₱1,299');
});

test('formatPrice: VND has no decimals, BRL always two with a decimal comma', () => {
  assert.equal(formatPrice(1500000000, 'VND'), '₫15.000');
  assert.equal(formatPrice(1990000, 'BRL'), 'R$19,90');
});

test('formatPrice: falls back to "CURRENCY amount" for an unmapped currency', () => {
  assert.equal(formatPrice(500000000, 'USD'), 'USD 5.000');
});

// ─── buildVariantRows ───────────────────────────────────────────────────────

/** Models as returned for the UGREEN Nexode listing (shop 331309804). */
function fakeModels(): PdpModel[] {
  return [
    {
      model_id: 139145426356,
      name: '200w 25 000mAh',
      price: 26900000,
      price_before_discount: 74750000,
      stock: null,
      has_stock: true,
      extinfo: { tier_index: [0], is_pre_order: false },
    },
    {
      model_id: 139145426358,
      name: '100w 12 000mAh',
      price: 18209000,
      price_before_discount: 42250000,
      stock: null,
      has_stock: false,
      extinfo: { tier_index: [2], is_pre_order: true },
    },
  ];
}

test('buildVariantRows: maps model id, name and prices', () => {
  const [a, b] = buildVariantRows(fakeModels());
  assert.equal(a.modelId, 139145426356);
  assert.equal(a.name, '200w 25 000mAh');
  assert.equal(a.price, 26900000);
  assert.equal(a.priceBeforeDiscount, 74750000);
  assert.equal(b.modelId, 139145426358);
});

test('buildVariantRows: falls back to has_stock when no counts were gathered', () => {
  // get_pc leaves numeric stock null, so availability is all we can report.
  const [a, b] = buildVariantRows(fakeModels());
  assert.equal(a.stock, undefined);
  assert.equal(a.inStock, true);
  assert.equal(b.inStock, false);
});

test('buildVariantRows: folds in exact counts keyed by variant name', () => {
  const stock = new Map([
    ['200w 25 000mAh', 229],
    ['100w 12 000mAh', 244],
  ]);
  const [a, b] = buildVariantRows(fakeModels(), stock);
  assert.equal(a.stock, 229);
  assert.equal(b.stock, 244);
});

test('buildVariantRows: a variant missing from the stock map keeps availability only', () => {
  // Clicking can fail for one option without invalidating the rest.
  const [a, b] = buildVariantRows(fakeModels(), new Map([['200w 25 000mAh', 229]]));
  assert.equal(a.stock, 229);
  assert.equal(b.stock, undefined);
  assert.equal(b.inStock, false);
});

test('buildVariantRows: zero stock is reported, not treated as missing', () => {
  const [a] = buildVariantRows(fakeModels(), new Map([['200w 25 000mAh', 0]]));
  assert.equal(a.stock, 0, '0 must survive — a sold-out count is real data');
});

test('buildVariantRows: carries the pre-order flag', () => {
  const [a, b] = buildVariantRows(fakeModels());
  assert.equal(a.isPreOrder, false);
  assert.equal(b.isPreOrder, true);
});

test('buildVariantRows: handles a listing with no models', () => {
  assert.deepEqual(buildVariantRows(null), []);
  assert.deepEqual(buildVariantRows(undefined), []);
  assert.deepEqual(buildVariantRows([]), []);
});

// ─── priceText (product detail) ─────────────────────────────────────────────

test('priceText: formats a single MYR price with the shared currency table', () => {
  // Regression: the product tool used to format every non-IDR price with
  // Indonesian rules, rendering RM163.03 as "MYR 163,03".
  assert.equal(
    priceText({ single_value: 16303000, range_min: -1, range_max: -1 }, 'MYR'),
    'RM163.03',
  );
});

test('priceText: formats an IDR price unchanged', () => {
  assert.equal(
    priceText({ single_value: 15000000000, range_min: -1, range_max: -1 }, 'IDR'),
    'Rp150.000',
  );
});

test('priceText: renders a range when min and max differ', () => {
  assert.equal(
    priceText({ single_value: 0, range_min: 1000000, range_max: 2500000 }, 'MYR'),
    'RM10.00 – RM25.00',
  );
});

test('priceText: treats a -1 range as a single price', () => {
  assert.equal(
    priceText({ single_value: 5000000, range_min: -1, range_max: -1 }, 'SGD'),
    'S$50.00',
  );
});

// ─── parseProductUrl ────────────────────────────────────────────────────────

test('parseProductUrl: parses /product/<shopid>/<itemid> form', () => {
  assert.deepEqual(parseProductUrl('https://shopee.co.id/product/78730497/47060432055'), {
    shopId: '78730497',
    itemId: '47060432055',
  });
});

test('parseProductUrl: parses "-i.<shopid>.<itemid>" slug form', () => {
  assert.deepEqual(
    parseProductUrl('https://shopee.co.id/Some-Product-Name-i.78730497.47060432055'),
    { shopId: '78730497', itemId: '47060432055' },
  );
});

test('parseProductUrl: returns null for an unrelated URL', () => {
  assert.equal(parseProductUrl('https://shopee.co.id/'), null);
});

// ─── cache ──────────────────────────────────────────────────────────────────

test('cached: answers a repeat within the TTL without running again', async () => {
  let runs = 0;
  const run = () => cached(['unit', 'repeat'], async () => `run ${++runs}`);
  assert.equal(await run(), 'run 1');
  assert.equal(await run(), 'run 1');
});

test('cached: different key parts do not share an answer', async () => {
  assert.equal(await cached(['unit', 'a', 1], async () => 'one'), 'one');
  assert.equal(await cached(['unit', 'a', 2], async () => 'two'), 'two');
});

test('cached: an expired answer is recomputed', async () => {
  let runs = 0;
  const run = () => cached(['unit', 'expired'], async () => `run ${++runs}`, -1);
  await run();
  assert.equal(await run(), 'run 2');
});

test('cached: a failure is not remembered', async () => {
  const key = ['unit', 'failure'];
  await assert.rejects(() => cached(key, () => Promise.reject(new Error('boom'))));
  assert.equal(await cached(key, async () => 'recovered'), 'recovered');
});

// ─── regionFor (locale/timezone by domain) ──────────────────────────────────

test('localeFrom: an invalid SHOPEE_LOCALE falls back, so counts still format', () => {
  assert.equal(localeFrom('en-MY', 'id-ID'), 'en-MY');
  assert.equal(localeFrom(undefined, 'id-ID'), 'id-ID');
  assert.equal(localeFrom('  ', 'id-ID'), 'id-ID');
  const stderr = mock.method(process.stderr, 'write', () => true);
  try {
    // "id_ID" is how many systems spell it; Intl rejects the underscore.
    assert.equal(localeFrom('id_ID', 'id-ID'), 'id-ID');
    assert.equal((1234).toLocaleString(localeFrom('not a locale', 'en-MY')), '1,234');
    assert.equal(stderr.mock.callCount(), 2, 'says why the setting was ignored');
  } finally {
    stderr.mock.restore();
  }
});

test('regionFor: .id domains get Indonesian locale/timezone/currency', () => {
  assert.deepEqual(regionFor('shopee.co.id'), {
    locale: 'id-ID',
    timezone: 'Asia/Jakarta',
    currency: 'IDR',
  });
});

test('regionFor: .my domains get Malaysian locale/timezone/currency', () => {
  assert.deepEqual(regionFor('shopee.com.my'), {
    locale: 'en-MY',
    timezone: 'Asia/Kuala_Lumpur',
    currency: 'MYR',
  });
});

test('regionFor: .sg domains get Singaporean locale/timezone/currency', () => {
  assert.deepEqual(regionFor('shopee.sg'), {
    locale: 'en-SG',
    timezone: 'Asia/Singapore',
    currency: 'SGD',
  });
});

test('regionFor: .tw domains get Taiwanese locale/timezone/currency', () => {
  assert.deepEqual(regionFor('shopee.tw'), {
    locale: 'zh-TW',
    timezone: 'Asia/Taipei',
    currency: 'TWD',
  });
});

test('regionFor: Thailand, Vietnam, the Philippines and Brazil', () => {
  assert.deepEqual(regionFor('shopee.co.th'), {
    locale: 'th-TH',
    timezone: 'Asia/Bangkok',
    currency: 'THB',
  });
  assert.deepEqual(regionFor('shopee.vn'), {
    locale: 'vi-VN',
    timezone: 'Asia/Ho_Chi_Minh',
    currency: 'VND',
  });
  assert.deepEqual(regionFor('shopee.ph'), {
    locale: 'en-PH',
    timezone: 'Asia/Manila',
    currency: 'PHP',
  });
  assert.deepEqual(regionFor('shopee.com.br'), {
    locale: 'pt-BR',
    timezone: 'America/Sao_Paulo',
    currency: 'BRL',
  });
});

test('regionFor: an unmapped domain falls back to the Indonesian defaults', () => {
  assert.deepEqual(regionFor('shopee.com.mx'), {
    locale: 'id-ID',
    timezone: 'Asia/Jakarta',
    currency: 'IDR',
  });
});

test('regionFor: matches on the TLD suffix, not a substring elsewhere', () => {
  // ".my" appears mid-string but the TLD is .tw — must not match Malaysia.
  assert.equal(regionFor('shopee.my-mirror.tw').currency, 'TWD');
});

// ─── shopeeCapture retry-on-timeout ─────────────────────────────────────────

const loggedIn = async () => true;
const loggedOut = async () => false;

test('shopeeCapture: recovers from a single timeout via retry, no auth error', async () => {
  let calls = 0;
  const flakyCapture = async () => {
    calls++;
    if (calls === 1) throw new Error('Timeout 30000ms exceeded');
    return { error: 0, items: [] };
  };
  const result = await shopeeCapture('https://x', 'search/search_items', {
    capture: flakyCapture,
    checkLogin: loggedIn,
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, { error: 0, items: [] });
});

test('shopeeCapture: reports auth-required only after a second consecutive timeout', async () => {
  let calls = 0;
  const alwaysTimesOut = async () => {
    calls++;
    throw new Error('Timeout 30000ms exceeded');
  };
  await assert.rejects(
    () =>
      shopeeCapture('https://x', 'search/search_items', {
        capture: alwaysTimesOut,
        checkLogin: loggedIn,
      }),
    ShopeeAuthRequiredError,
  );
  assert.equal(calls, 2);
});

test('shopeeCapture: signed out fails fast, without spending the capture budget', async () => {
  // The whole point: a logged-out user must get the login prompt immediately
  // rather than after a timeout (plus retry) that outlives the client's patience.
  let calls = 0;
  const capture = async () => {
    calls++;
    return { error: 0 };
  };
  await assert.rejects(
    () => shopeeCapture('https://x', 'search/search_items', { capture, checkLogin: loggedOut }),
    ShopeeAuthRequiredError,
  );
  assert.equal(calls, 0);
});

test('shopeeCapture: a session that lapses mid-request skips the retry', async () => {
  let calls = 0;
  const alwaysTimesOut = async () => {
    calls++;
    throw new Error('Timeout 60000ms exceeded');
  };
  // Logged in at the pre-flight check, signed out by the time it times out.
  let checks = 0;
  const lapses = async () => ++checks === 1;
  await assert.rejects(
    () =>
      shopeeCapture('https://x', 'search/search_items', {
        capture: alwaysTimesOut,
        checkLogin: lapses,
      }),
    ShopeeAuthRequiredError,
  );
  assert.equal(calls, 1, 'should not retry once the session is gone');
});

test('shopeeCapture: a Shopee error envelope is an API error, not retried', async () => {
  let calls = 0;
  const notFound = async () => {
    calls++;
    return { error: 266900002, error_msg: 'item not found' };
  };
  await assert.rejects(
    () => shopeeCapture('https://x', 'pdp/get_pc', { capture: notFound, checkLogin: loggedIn }),
    (e: Error) => e instanceof ShopeeAPIError && /266900002: item not found/.test(e.message),
  );
  assert.equal(calls, 1);
});

test('checkShopeeJson: the anti-bot code means "log in" only when signed out', async () => {
  await checkShopeeJson({ error: 0 }, 'x', loggedOut);
  await checkShopeeJson(null, 'x', loggedOut);
  await assert.rejects(
    () => checkShopeeJson({ error: 90309999 }, 'x', loggedOut),
    ShopeeAuthRequiredError,
  );
  // Signed in, the gate wants a captcha: a login prompt would send the user in a circle.
  await assert.rejects(
    () => checkShopeeJson({ error: 90309999 }, 'x', loggedIn),
    (e: Error) => !(e instanceof ShopeeAuthRequiredError) && /captcha/i.test(e.message),
  );
});

test('collectedJson: finds a collected response and applies the same error check', async () => {
  const got = [
    { url: 'https://x/api/v4/pdp/get_pc?a=1', postData: '', json: { data: 1 } },
    { url: 'https://x/api/v4/cart/get', postData: '', json: { error: 5, error_msg: 'nope' } },
  ];
  assert.deepEqual(await collectedJson(got, 'pdp/get_pc'), { data: 1 });
  assert.equal(await collectedJson(got, 'shop/get_shop_tab'), undefined);
  await assert.rejects(() => collectedJson(got, 'cart/get'), /Shopee API error 5: nope/);
});

test('collectedJson: picks by a test on the response, and can insist that one arrived', async () => {
  const got = [
    { url: 'https://x/api/v4/recommend?p=1', postData: '{"catid":1}', json: { n: 1 } },
    { url: 'https://x/api/v4/recommend?p=2', postData: '{"catid":2}', json: { n: 2 } },
    { url: 'https://x/api/v4/recommend?p=3', postData: '{"catid":3}', json: { error: 7 } },
  ];
  const forCat = (id: number) => (c: CollectedResponse) => c.postData.includes(`"catid":${id}`);
  assert.deepEqual(await collectedJson(got, forCat(2)), { n: 2 });
  await assert.rejects(
    () => collectedJson(got, forCat(3)),
    /Shopee API error 7 for \/api\/v4\/recommend/,
  );
  const missing = new ToolError('The feed did not load.');
  await assert.rejects(() => collectedJson(got, forCat(9), { orThrow: missing }), missing);
  assert.equal(await collectedJson(got, forCat(9)), undefined);
});

// ─── search filters ──────────────────────────────────────────────────────────

test('buildSearchPath: plain query maps sort and zero-based page', () => {
  const qs = new URLSearchParams(buildSearchPath('laptop', 2, 'price_low').split('?')[1]);
  assert.equal(qs.get('keyword'), 'laptop');
  assert.equal(qs.get('page'), '1');
  assert.equal(qs.get('sortBy'), 'price');
  assert.equal(qs.get('order'), 'asc');
  assert.equal(qs.get('minPrice'), null);
});

test('buildSearchPath: filters become the search page’s own params', () => {
  const path = buildSearchPath('keyboard', 1, 'relevance', {
    minPrice: 200000,
    maxPrice: 500000,
    minRating: 4,
    location: 'DKI Jakarta',
    officialMallOnly: true,
  });
  const qs = new URLSearchParams(path.split('?')[1]);
  assert.equal(qs.get('minPrice'), '200000');
  assert.equal(qs.get('maxPrice'), '500000');
  assert.equal(qs.get('ratingFilter'), '4');
  assert.equal(qs.get('locations'), 'DKI Jakarta');
  assert.equal(qs.get('officialMall'), 'true');
});

test('buildSearchPath: a shop target lists that shop’s catalogue, most popular first', () => {
  assert.equal(
    buildSearchPath({ shop: '123' }, 2, 'popular'),
    '/search?shop=123&page=1&sortBy=pop',
  );
});

test('buildSearchPath: officialMallOnly=false adds no param', () => {
  assert.ok(
    !buildSearchPath('x', 1, 'relevance', { officialMallOnly: false }).includes('officialMall'),
  );
});

// ─── product detail enrichment ───────────────────────────────────────────────

test('requireProductIds: prefers explicit ids, falls back to the URL', () => {
  const url = 'https://shopee.co.id/product/3/4';
  assert.deepEqual(requireProductIds({ shopId: '1', itemId: '2', url }), {
    shopId: '1',
    itemId: '2',
  });
  assert.deepEqual(requireProductIds({ itemId: '2', url }), { shopId: '3', itemId: '4' });
});

test('requireProductIds: rejects input that identifies no product', () => {
  assert.throws(() => requireProductIds({}), ToolError);
  assert.throws(() => requireProductIds({ shopId: '1' }), ToolError);
  assert.throws(() => requireProductIds({ url: 'https://shopee.co.id/flash_sale' }), ToolError);
});

test('withErrorHandling: text on success, an isError result on a throw', async () => {
  assert.deepEqual(await withErrorHandling(async () => 'ok'), {
    content: [{ type: 'text', text: 'ok' }],
  });
  assert.deepEqual(
    await withErrorHandling(() => Promise.reject(new ToolError('Nothing was added.'))),
    { content: [{ type: 'text', text: '❌ Nothing was added.' }], isError: true },
  );
  const crash = await withErrorHandling(() => Promise.reject(new Error('boom')));
  assert.equal(crash.isError, true);
  assert.deepEqual(crash.content, [{ type: 'text', text: '❌ Error: boom' }]);
});

test('specLines: keeps real specs, drops synthetic rows and "-" blanks', () => {
  const lines = specLines([
    { name: 'Discount stock', value: 'IN STOCK', id: null },
    { name: 'Brand', value: '-', id: 1 },
    { name: 'Material', value: 'Synthetic', id: 100134 },
  ]);
  assert.deepEqual(lines, ['  • Material: Synthetic']);
});

test('shippingLines: origin, fee range, free-shipping threshold and delivery estimate', () => {
  const lines = shippingLines(
    {
      free_shipping: {
        has_fss: true,
        min_spend: { single_value: 15000000000, range_min: -1, range_max: -1 },
      },
      shipping_fee_info: {
        ship_from_location: 'KAB. BANDUNG',
        price: { single_value: -1, range_min: 0, range_max: 1500000000 },
      },
      ungrouped_channel_infos: [
        { name: 'Reguler', channel_delivery_info: { edt_text: 'Guaranteed to get by 1 Oct' } },
      ],
    },
    'IDR',
  );
  assert.deepEqual(lines, [
    '  📍 Ships from: KAB. BANDUNG',
    '  💸 Shipping fee: Rp0 – Rp15.000',
    '  🚚 Free shipping on orders over Rp150.000',
    '  🕒 Reguler: Guaranteed to get by 1 Oct',
  ]);
});

test('shippingLines: nothing to say without a shipping block', () => {
  assert.deepEqual(shippingLines(undefined, 'IDR'), []);
});

test('sellerLines: badges, stats and a vacation warning', () => {
  const lines = sellerLines({
    shopid: 9,
    name: 'Doclo.id',
    rating_star: 4.71,
    response_rate: 79,
    follower_count: 2634,
    is_shopee_verified: true,
    vacation: true,
  });
  assert.equal(lines[0], '  🏪 Doclo.id [Verified] · Shop ID `9`');
  assert.equal(lines[1], '  ⭐ 4.7 | 💬 79% response | 👥 2.634 followers');
  assert.ok(lines[2].includes('vacation'));
});

// ─── reviews ─────────────────────────────────────────────────────────────────

test('starBreakdown: lists 5★ first from Shopee’s 1★..5★ array', () => {
  assert.equal(
    starBreakdown({ rating_total: 10, rating_count: [1, 2, 3, 4, 1000] }),
    '5★ 1.000 · 4★ 4 · 3★ 3 · 2★ 2 · 1★ 1',
  );
});

function fakeRating(overrides: Partial<Rating> = {}): Rating {
  return {
    rating_star: 4,
    comment: 'Bagus\nsekali',
    author_username: 'buyer1',
    anonymous: false,
    ctime: 1771988322,
    like_count: 3,
    images: ['a', 'b'],
    videos: [{}],
    product_items: [{ model_name: 'Red,M' }],
    ...overrides,
  };
}

test('formatReview: stars, author, date, variant, media and likes', () => {
  const [head, body] = formatReview(fakeRating(), 7).split('\n');
  assert.equal(head, '7. ★★★★☆ | buyer1 | 2026-02-25 | variant: Red,M | 📷 3 | 👍 3');
  assert.equal(body, '   Bagus sekali');
});

test('formatReview: hides the name of anonymous reviewers', () => {
  assert.ok(formatReview(fakeRating({ anonymous: true }), 1).includes('| Anonymous |'));
});

test('formatReview: includes the seller reply and marks empty comments', () => {
  const out = formatReview(
    fakeRating({ comment: '', ItemRatingReply: { comment: 'Terima kasih!' } }),
    1,
  );
  assert.ok(out.includes('(no written comment)'));
  assert.ok(out.includes('↳ Seller: Terima kasih!'));
});

// ─── shops ───────────────────────────────────────────────────────────────────

test('formatDuration: minutes, hours, days — without "60 min"', () => {
  assert.equal(formatDuration(20), '1 min');
  assert.equal(formatDuration(600), '10 min');
  assert.equal(formatDuration(3570), '1 h');
  assert.equal(formatDuration(3 * 86400), '3 days');
});

test('formatShop: badges, stats and profile link by username', () => {
  const now = 1790684086 * 1000 + 240 * 1000;
  const text = formatShop(
    {
      shopid: 1166009254,
      name: 'Royal Kludge Official Shop',
      account: { username: 'royalkludge_official' },
      is_official_shop: true,
      rating_star: 4.927,
      item_count: 128,
      follower_count: 9830,
      response_rate: 93,
      response_time: 3570,
      ctime: 1705363200,
      last_active_time: 1790684086,
    },
    now,
  );
  assert.ok(text.startsWith('🏪 **Royal Kludge Official Shop** [Shopee Mall]'));
  assert.ok(text.includes('⭐ Shop rating: 4.93'));
  assert.ok(text.includes('💬 Chat response: 93% (within ~1 h)'));
  assert.ok(text.includes('📅 Joined: 2024-01-16'));
  assert.ok(text.includes('🕒 Last active: 4 min ago'));
  assert.ok(text.includes('/royalkludge_official'));
  assert.ok(!text.includes('\n\n\n'), 'no doubled blank lines from omitted rows');
});

// ─── flash sale ──────────────────────────────────────────────────────────────

test('collectFlashItems: merges batches and drops duplicates and other calls', () => {
  const batch = (ids: number[]) => ({
    url: 'https://shopee.co.id/api/v4/flash_sale/flash_sale_batch_get_items',
    postData: '',
    json: {
      data: { items: ids.map((id) => ({ itemid: id, shopid: 1, name: `#${id}`, price: 1 })) },
    },
  });
  const items = collectFlashItems([
    batch([1, 2]),
    { url: 'https://shopee.co.id/api/v4/flash_sale/get_all_sessions', postData: '', json: {} },
    batch([2, 3]),
  ]);
  assert.deepEqual(
    items.map((i) => i.itemid),
    [1, 2, 3],
  );
});

test('flashStockText: claimed vs. allocated, and sold out', () => {
  const base = { itemid: 1, shopid: 1, name: 'x', price: 1 };
  assert.equal(flashStockText({ ...base, stock: 593, flash_sale_stock: 600 }), '📦 7/600 claimed');
  assert.equal(flashStockText({ ...base, stock: 0, flash_sale_stock: 600 }), '🔥 Sold out');
  assert.equal(flashStockText(base), '');
});

test('formatDateTime: renders in the given storefront timezone', () => {
  // 2026-09-29 11:00 UTC is 18:00 in Jakarta.
  // The month abbreviation ("Sep"/"Sept") varies with the runtime's ICU data.
  assert.match(formatDateTime(1790679600, true, 'Asia/Jakarta'), /^29 Sept? 2026, 18:00$/);
  assert.match(formatDateTime(1790679600, false, 'Asia/Jakarta'), /^29 Sept?,? 18:00$/);
  assert.match(formatDateTime(1790679600, false, 'America/Sao_Paulo'), /^29 Sept?,? 08:00$/);
});

test('counts follow the storefront locale, not a hardcoded Indonesian one', () => {
  assert.equal(formatCount(2634), '2.634');
  // LOCALE is fixed at import, so another region needs another process.
  const script =
    "import { sellerLines } from './src/tools/product.ts';" +
    "console.log(sellerLines({ shopid: 1, name: 'S', follower_count: 2634 }).join(' '));";
  const out = execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      env: { ...process.env, SHOPEE_DOMAIN: 'shopee.com.my' },
      encoding: 'utf8',
    },
  );
  assert.match(out, /2,634 followers/);
});

// ─── experimental cart ───────────────────────────────────────────────────────

test('formatCart: groups by shop and totals quantity × price', () => {
  const text = formatCart(
    [
      {
        shops: [{ shopid: 1, shopname: 'Toko A' }],
        items: [
          {
            itemid: 10,
            shopid: 1,
            modelid: 5,
            name: 'Kaos',
            model_name: 'Hitam',
            price: 5000000,
            quantity: 2,
          },
        ],
      },
      { shops: [{ shopid: 2, shopname: 'Empty' }], items: [] },
    ],
    'IDR',
  );
  assert.ok(text.startsWith('🛒 **Shopee Cart**: 2 items, Rp100 before vouchers & shipping'));
  assert.ok(text.includes('🏪 **Toko A**'));
  assert.ok(text.includes('• Kaos (Hitam)'));
  assert.ok(text.includes('2 × Rp50 | model_id: `5`'));
  assert.ok(!text.includes('Empty'));
});

test('formatCart: an empty cart says so', () => {
  assert.equal(formatCart([], 'IDR'), '🛒 Your Shopee cart is empty.');
});

test('modelOptionLabels: maps a model’s tier indexes to option labels', () => {
  const item = {
    item_id: 1,
    shop_id: 1,
    title: 't',
    tier_variations: [
      { name: 'Warna', options: ['Merah', 'Biru'] },
      { name: 'Ukuran', options: ['M', 'L'] },
    ],
  } as PdpItem;
  const model = {
    model_id: 9,
    name: 'Biru,L',
    price: 1,
    extinfo: { tier_index: [1, 1] },
  } as PdpModel;
  assert.deepEqual(modelOptionLabels(item, model), ['Biru', 'L']);
});

test('modelOptionLabels: null when the indexes don’t line up with the tiers', () => {
  const item = {
    item_id: 1,
    shop_id: 1,
    title: 't',
    tier_variations: [{ name: 'Warna', options: ['Merah'] }],
  } as PdpItem;
  const model = { model_id: 9, name: 'x', price: 1, extinfo: { tier_index: [3] } } as PdpModel;
  assert.equal(modelOptionLabels(item, model), null);
});

test('modelOptionLabels: a listing without variants needs no clicks', () => {
  const item = { item_id: 1, shop_id: 1, title: 't' } as PdpItem;
  assert.deepEqual(modelOptionLabels(item, { model_id: 1, name: '', price: 1 }), []);
});

test('modelOptionLabels: a single-option tier has no selector to click', () => {
  const item = {
    item_id: 1,
    shop_id: 1,
    title: 't',
    tier_variations: [
      { name: 'Model', options: ['EM16 Black'] },
      { name: 'Ukuran', options: ['M', 'L'] },
    ],
  } as PdpItem;
  const model = { model_id: 9, name: 'x', price: 1, extinfo: { tier_index: [0, 1] } } as PdpModel;
  assert.deepEqual(modelOptionLabels(item, model), ['L']);
  const single = { ...item, tier_variations: [{ name: 'Model', options: ['EM16 Black'] }] };
  const only = { model_id: 9, name: 'x', price: 1, extinfo: { tier_index: [0] } } as PdpModel;
  assert.deepEqual(modelOptionLabels(single, only), []);
});

test('pickModel: the only variant by default, the requested one by id', () => {
  const one = {
    item_id: 1,
    shop_id: 1,
    title: 't',
    models: [{ model_id: 7, name: 'A', price: 1 }],
  };
  assert.equal(pickModel(one as PdpItem)?.model_id, 7);
  assert.equal(pickModel({ ...one, models: [] } as PdpItem), undefined);
  const two = { ...one, models: [...one.models, { model_id: 8, name: 'B', price: 1 }] } as PdpItem;
  assert.equal(pickModel(two, '8')?.name, 'B');
});

test('pickModel: refuses an ambiguous, unknown or sold-out variant', () => {
  const item = {
    item_id: 1,
    shop_id: 1,
    title: 't',
    models: [
      { model_id: 7, name: 'A', price: 1 },
      { model_id: 8, name: 'B', price: 1, has_stock: false },
    ],
  } as PdpItem;
  assert.throws(() => pickModel(item), /has 2 variants/);
  assert.throws(() => pickModel(item, '9'), /not a variant/);
  assert.throws(() => pickModel(item, '8'), /out of stock/);
});

test('formatAdded: reports the add even when Shopee left the price block out', () => {
  // This runs after the item is in the cart; a throw here would invite a
  // retry that adds it a second time.
  const item = { title: 'Kabel USB-C', currency: 'IDR' } as PdpItem;
  const bare = formatAdded({ item } as PdpResponse['data'], undefined, 2, 'https://x/p', null);
  assert.ok(bare.startsWith('✅ Added to your Shopee cart.\n📦 Kabel USB-C\n🔢 Quantity: 2\n'));

  const model = { model_id: 8, name: '2m', price: 2500000000 } as PdpModel;
  const sent = formatAdded(
    { item } as PdpResponse['data'],
    model,
    1,
    'https://x/p',
    '{"modelid":9}',
  );
  assert.ok(sent.includes('📦 Kabel USB-C (2m)\n🔢 Quantity: 1 × Rp25.000'));
  assert.ok(sent.endsWith('⚠️ Shopee recorded model_id 9, not 8. Check your cart.'));
});

// clickButton's matcher runs in the page; here it runs against a stand-in DOM.
function fakeButton(text: string, attrs: Record<string, string> = {}, disabled = false) {
  return {
    textContent: text,
    disabled,
    clicks: 0,
    getAttribute: (name: string) => attrs[name] ?? null,
    click() {
      this.clicks++;
    },
  };
}
async function clickIn(buttons: ReturnType<typeof fakeButton>[], pattern: ButtonPattern) {
  const g = globalThis as { document?: unknown };
  g.document = { querySelectorAll: () => buttons };
  const page = { evaluate: (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) };
  try {
    return await clickButton(page as unknown as Page, pattern);
  } finally {
    delete g.document;
  }
}

test('clickButton: matches by text or aria-label, ignoring case', async () => {
  const byText = fakeButton('  Tambah ke Keranjang ');
  const byLabel = fakeButton('', { 'aria-label': 'Increase' });
  assert.equal(await clickIn([byText, byLabel], 'add to cart|tambah ke keranjang'), true);
  assert.equal(await clickIn([byText, byLabel], '^(increase|tambah)$'), true);
  assert.deepEqual([byText.clicks, byLabel.clicks], [1, 1]);
});

test('clickButton: an exact label does not match a longer or regex-like one', async () => {
  const large = fakeButton('L (Large)');
  const l = fakeButton('L');
  assert.equal(await clickIn([large, l], exactly('L')), true);
  assert.deepEqual([large.clicks, l.clicks], [0, 1]);
  assert.equal(await clickIn([l], exactly('L (Large)')), false);
  assert.equal(await clickIn([large], exactly('L (Large)')), true);
});

test('clickButton: an exact label keeps its case, since "M" and "m" can be two options', async () => {
  const upper = fakeButton('M');
  const lower = fakeButton('m');
  assert.equal(await clickIn([upper, lower], exactly('m')), true);
  assert.deepEqual([upper.clicks, lower.clicks], [0, 1]);
  assert.equal(await clickIn([upper], exactly('m')), false);
  assert.equal(await clickIn([upper], exactly('S', 'M')), true);
});

test('clickButton: leaves a disabled or missing button alone', async () => {
  const soldOut = fakeButton('Biru', { 'aria-disabled': 'true' });
  const disabled = fakeButton('Merah', {}, true);
  assert.equal(await clickIn([soldOut, disabled], exactly('Biru')), false);
  assert.equal(await clickIn([soldOut, disabled], exactly('Merah')), false);
  assert.equal(await clickIn([soldOut, disabled], exactly('Hijau')), false);
  assert.deepEqual([soldOut.clicks, disabled.clicks], [0, 0]);
});

// Issue #57: single-SKU listings on shopee.com.my carry a placeholder tier.
const placeholderItem = {
  item_id: 1,
  shop_id: 1,
  title: 't',
  tier_variations: [{ name: '', options: [''] }],
} as PdpItem;

test('modelOptionLabels: a placeholder tier with an empty option needs no clicks (#57)', () => {
  const model = { model_id: 9, name: '', price: 1, extinfo: { tier_index: [0] } } as PdpModel;
  assert.deepEqual(modelOptionLabels(placeholderItem, model), []);
});

test('modelOptionLabels: a placeholder tier beside a real one is skipped by position', () => {
  const item = {
    ...placeholderItem,
    tier_variations: [
      { name: '', options: [''] },
      { name: 'Ukuran', options: ['M', 'L'] },
    ],
  } as PdpItem;
  const model = { model_id: 9, name: 'L', price: 1, extinfo: { tier_index: [0, 1] } } as PdpModel;
  assert.deepEqual(modelOptionLabels(item, model), ['L']);
});

test('stockLookupLabels: only a single real axis has options worth clicking', () => {
  assert.deepEqual(stockLookupLabels(placeholderItem), []);
  assert.deepEqual(
    stockLookupLabels({
      ...placeholderItem,
      tier_variations: [{ name: 'Warna', options: ['Merah', 'Biru'] }],
    } as PdpItem),
    ['Merah', 'Biru'],
  );
  assert.deepEqual(
    stockLookupLabels({
      ...placeholderItem,
      tier_variations: [
        { name: 'Warna', options: ['Merah', 'Biru'] },
        { name: 'Ukuran', options: ['M', 'L'] },
      ],
    } as PdpItem),
    [],
  );
});

const wattages = {
  item_id: 1,
  shop_id: 1,
  title: 't',
  tier_variations: [
    { name: 'Model', options: ['【45W】 3 Ports', '【65W】 3 Ports', '【100W】 4 Ports'] },
  ],
} as PdpItem;

test('stockLookupLabels: match narrows the lookups, ignoring case', () => {
  assert.deepEqual(stockLookupLabels(wattages, '65w'), ['【65W】 3 Ports']);
  assert.equal(stockLookupLabels(wattages, '3 ports').length, 2);
  assert.equal(stockLookupLabels(wattages, '  ').length, 3);
});

test('stockLookupLabels: an unmatched filter looks up nothing rather than everything', () => {
  assert.deepEqual(stockLookupLabels(wattages, '200W'), []);
});

test('requireLogin: throws the login prompt error when signed out', async () => {
  await requireLogin(async () => true);
  await assert.rejects(() => requireLogin(async () => false), ShopeeAuthRequiredError);
});

// ─── account mode ────────────────────────────────────────────────────────────

test('accountToolsSetting: defaults to auto, "off"/"false"/"0" turn it off', () => {
  assert.equal(accountToolsSetting(undefined), 'auto');
  assert.equal(accountToolsSetting('auto'), 'auto');
  assert.equal(accountToolsSetting('OFF'), 'off');
  assert.equal(accountToolsSetting('false'), 'off');
  assert.equal(accountToolsSetting('0'), 'off');
});

test('account mode: tools start hidden, show on login, hide on logout', async () => {
  const tool = { enabled: true } as RegisteredTool;
  setLoggedIn(false);
  registerAccountTool(tool);
  assert.equal(tool.enabled, false, 'hidden until a login is confirmed');
  await refreshAccountMode(async () => true);
  assert.equal(tool.enabled, true);
  await refreshAccountMode(async () => {
    throw new Error('browser died');
  });
  assert.equal(tool.enabled, false, 'a failed check falls back to read-only');
});

// ─── account reads ───────────────────────────────────────────────────────────

test('humanizeLabel: turns Shopee translation keys into words', () => {
  assert.equal(humanizeLabel('label_order_completed'), 'Order completed');
  assert.equal(humanizeLabel('label_cancelled'), 'Cancelled');
  assert.equal(humanizeLabel(undefined), 'Unknown');
});

const fakeOrder = (id: number) => ({
  status: { list_view_status_label: { text: 'label_completed' } },
  info_card: {
    order_id: id,
    final_total: 58900000000,
    order_list_cards: [
      {
        shop_info: { shop_id: 1, shop_name: 'iconcomp' },
        product_info: {
          item_groups: [
            {
              items: [
                {
                  item_id: 5,
                  shop_id: 1,
                  name: 'NVME 256GB',
                  model_name: 'Hitam',
                  amount: 1,
                  order_price: 65000000000,
                },
              ],
            },
          ],
        },
      },
    ],
  },
});

test('collectOrders: reads both list shapes and de-duplicates across pages', () => {
  const orders = collectOrders([
    {
      url: 'x/get_all_order_and_checkout_list',
      postData: '',
      json: {
        new_data: {
          order_or_checkout_data: [
            { order_list_detail: fakeOrder(1) },
            { order_list_detail: fakeOrder(2) },
          ],
        },
      },
    },
    {
      url: 'x/get_order_list',
      postData: '',
      json: { data: { details_list: [fakeOrder(2), fakeOrder(3)] } },
    },
  ]);
  assert.deepEqual(
    orders.map((o) => o.info_card?.order_id),
    [1, 2, 3],
  );
});

test('formatOrder: status, shop, items and total', () => {
  const out = formatOrder(fakeOrder(7), 1);
  assert.ok(out.startsWith('1. **Order `7`** · Completed'));
  assert.ok(out.includes('🏪 iconcomp'));
  assert.ok(out.includes('• NVME 256GB (Hitam) × 1 · Rp650.000'));
  assert.ok(out.includes('💰 Total: Rp589.000'));
});

test('formatOrderDetail: timeline and tracking, never the address or phone', () => {
  const detail = {
    status: { status_label: { text: 'label_order_completed' } },
    pc_shipping: {
      fulfilment_carrier: { text: 'Anteraja Sameday' },
      forder_shipping_info_list: [
        {
          tracking_number: 'TRK1',
          tracking_info_list: [{ ctime: 1788430222, description: 'Delivered.' }],
        },
      ],
    },
    info_card: { final_total: 58900000000, currency: 'IDR', parcel_cards: [] },
    payment_method: { payment_channel_name: { text: 'QRIS' } },
    pc_processing_info: {
      order_sn: 'SN1',
      create_time: 1788399955,
      complete_time: 1788630439,
      is_rated: false,
    },
    address: {
      shipping_name: 'Secret Name',
      shipping_phone: '628000',
      shipping_address: 'Jalan Rahasia 1',
    },
  };
  const out = formatOrderDetail('9', detail as Parameters<typeof formatOrderDetail>[1]);
  assert.ok(out.includes('Order completed'));
  assert.ok(out.includes('Courier: Anteraja Sameday'));
  assert.ok(out.includes('Tracking no.: TRK1'));
  assert.ok(out.includes('💳 Payment: QRIS'));
  assert.ok(out.includes('Ordered:'));
  for (const secret of ['Secret Name', '628000', 'Jalan Rahasia']) {
    assert.ok(!out.includes(secret), `leaked ${secret}`);
  }
});

test('voucherBenefit: fixed, percentage with cap, and coin cashback', () => {
  assert.equal(voucherBenefit({ discount_value: 1000000000 }, 'IDR'), 'Rp10.000 off');
  assert.equal(
    voucherBenefit({ discount_percentage: 8, discount_cap: 100000000000 }, 'IDR'),
    '8% off (max Rp1.000.000)',
  );
  assert.equal(
    voucherBenefit({ reward_percentage: 10, reward_cap: 2500000 }, 'IDR'),
    '10% coins cashback (max 25 coins)',
  );
});

test('decodeNotificationText: hex UTF-8 with HTML stripped; plain text passes through', () => {
  const hex = Buffer.from('Toko <b>Blue</b> 👉', 'utf8').toString('hex');
  assert.equal(decodeNotificationText(hex), 'Toko Blue 👉');
  assert.equal(decodeNotificationText('Plain title'), 'Plain title');
  assert.equal(decodeNotificationText(undefined), '');
});

test('formatNotification: title, time, order link and body', () => {
  const out = formatNotification(
    {
      title: Buffer.from('Confirm Receipt').toString('hex'),
      content: Buffer.from('Rate your items').toString('hex'),
      createtime: 1790679600,
      id_info: { orderid: 243739605230995 },
    },
    2,
  );
  assert.ok(out.startsWith('2. **Confirm Receipt** ('));
  assert.ok(out.includes('order `243739605230995`'));
  assert.ok(out.endsWith('Rate your items'));
});

// ─── account actions ─────────────────────────────────────────────────────────

test('shopVouchersFrom / formatShopVouchers: lists vouchers and marks claimed ones', () => {
  const tab = {
    data: {
      decoration: [
        { shop_voucher: null },
        {
          shop_voucher: {
            voucher_list: [
              {
                promotionid: 1,
                voucher_code: 'A',
                discount_value: 5390000000,
                min_spend: 53900000000,
              },
              {
                promotionid: 2,
                voucher_code: 'B',
                discount_value: 100000000,
                is_claimed_before: true,
              },
            ],
          },
        },
      ],
    },
  };
  const vouchers = shopVouchersFrom(tab);
  assert.equal(vouchers.length, 2);
  const out = formatShopVouchers('9', vouchers);
  assert.ok(out.includes('**Rp53.900 off** | code `A`'));
  assert.ok(out.includes('min. spend Rp539.000'));
  assert.ok(out.split('\n').find((l) => l.includes('code `B`')) !== undefined);
  assert.ok(out.includes('✅ claimed'));
  assert.ok(formatShopVouchers('9', []).includes('no claimable vouchers'));
});

test('matchCartLine: by item, by item and variant, and never a guess between variants', () => {
  const lines = [
    { itemid: 1, shopid: 9, modelid: 10, name: 'A', price: 1, quantity: 1 },
    { itemid: 1, shopid: 9, modelid: 11, name: 'A', price: 1, quantity: 2 },
    { itemid: 2, shopid: 9, modelid: 20, name: 'B', price: 1, quantity: 1 },
  ];
  assert.equal(matchCartLine(lines, { itemId: '2' }).modelid, 20);
  assert.equal(matchCartLine(lines, { itemId: '1', modelId: '11' }).quantity, 2);
  assert.throws(() => matchCartLine(lines, { itemId: '1' }), /in your cart in 2 variants/);
  assert.throws(() => matchCartLine(lines, { itemId: '3' }), /Item 3 is not in your cart/);
  assert.throws(
    () => matchCartLine(lines, { shopId: '8', itemId: '2' }),
    /Item 8\/2 is not in your cart/,
  );
});

// ─── idle browser close ──────────────────────────────────────────────────────

test('envMs: a duration setting falls back unless it is a usable number', () => {
  assert.equal(envMs(undefined, 300000), 300000);
  assert.equal(envMs('', 300000), 300000);
  assert.equal(envMs('soon', 300000), 300000);
  assert.equal(envMs('-5', 300000), 300000);
  assert.equal(envMs('0', 300000), 0, '0 is a real setting: it turns the feature off');
  assert.equal(envMs(' 60000 ', 300000), 60000);
  // A stock budget under ~10s cannot even finish the page load.
  assert.equal(envMs('500', 50000, 10000), 50000);
  assert.equal(envMs('240000', 50000, 10000), 240000);
  // setTimeout fires at once for a longer delay.
  assert.equal(envMs('99999999999', 1), 2 ** 31 - 1);
});

test('idleTimer: fires once the last call has been settled for the idle period', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let idles = 0;
    const track = idleTimer(1000, () => idles++);

    let finishSlow!: () => void;
    const slow = track(() => new Promise<void>((resolve) => (finishSlow = resolve)));
    await track(async () => {});
    mock.timers.tick(5000);
    assert.equal(idles, 0, 'never while a call is still in flight');

    finishSlow();
    await slow;
    mock.timers.tick(999);
    await track(async () => {});
    mock.timers.tick(999);
    assert.equal(idles, 0, 'a new call restarts the countdown');
    mock.timers.tick(1);
    assert.equal(idles, 1);
  } finally {
    mock.timers.reset();
  }
});

test('idleTimer: a failed call still counts as finished, and 0 never fires', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let idles = 0;
    const track = idleTimer(1000, () => idles++);
    await assert.rejects(
      track(() => Promise.reject(new Error('boom'))),
      /boom/,
    );
    mock.timers.tick(1000);
    assert.equal(idles, 1);

    const never = idleTimer(0, () => idles++);
    await never(async () => {});
    mock.timers.tick(10 ** 9);
    assert.equal(idles, 1);
  } finally {
    mock.timers.reset();
  }
});

// ─── server lifecycle ────────────────────────────────────────────────────────

test('the server exits when the client closes its stdin', { timeout: 15000 }, async () => {
  // The interval stands in for the open browser, which is what keeps a real
  // server alive after its stdin ends.
  const keepAlive = 'data:text/javascript,setInterval(()=>{},1e9)';
  const server = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', keepAlive, 'src/index.ts'],
    {
      // No login check at startup, so this never launches the browser.
      env: { ...process.env, SHOPEE_ACCOUNT_TOOLS: 'off' },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const exited = once(server, 'exit');
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
    },
  };
  try {
    server.stdin.write(JSON.stringify(init) + '\n');
    await once(server.stdout, 'data');
    server.stdin.end();
    const [code] = (await exited) as [number | null];
    assert.equal(code, 0);
  } finally {
    server.kill('SIGKILL');
  }
});

test('quitting waits for the browser to finish closing', { timeout: 15000 }, async () => {
  // A stand-in browser whose close takes a moment, as Chromium's does while it
  // flushes cookies. stdin emits `end` and then `close`; the second event must
  // not cut the first one's close short.
  const browser = `
    export const launchPersistentContext = async () => {
      process.stderr.write('browser launched\\n');
      return {
        on() { return this; },
        cookies: async () => [],
        pages: () => [],
        close: () => new Promise((done) => setTimeout(() => {
          process.stderr.write('browser closed\\n');
          done();
        }, 300)),
      };
    };`;
  const hooks = `
    const stub = 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(browser)});
    export const resolve = (specifier, context, next) =>
      specifier === 'cloakbrowser' ? { url: stub, shortCircuit: true } : next(specifier, context);`;
  const useStub =
    'data:text/javascript,' +
    encodeURIComponent(
      `import { register } from 'node:module';
       register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hooks)}));`,
    );
  const server = spawn(process.execPath, ['--import', 'tsx', '--import', useStub, 'src/index.ts'], {
    // The login check at startup is what launches the browser here.
    env: { ...process.env, SHOPEE_ACCOUNT_TOOLS: 'auto', SHOPEE_BROWSER_IDLE_MS: '0' },
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = once(server, 'exit');
  try {
    while (!stderr.includes('browser launched')) await once(server.stderr, 'data');
    server.stdin.end();
    const [code] = (await exited) as [number | null];
    assert.equal(code, 0);
    assert.ok(stderr.includes('browser closed'), 'exited before the browser had closed');
  } finally {
    server.kill('SIGKILL');
  }
});

// ─── backing off ─────────────────────────────────────────────────────────────

test('an anti-bot rejection pauses every later call until the cooldown ends', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  try {
    let loads = 0;
    const opts = {
      capture: async () => (++loads === 1 ? { error: 90309999 } : { error: 0 }),
      checkLogin: loggedIn,
    };
    await assert.rejects(() => shopeeCapture('https://x', 'pdp', opts), /captcha/);

    await assert.rejects(
      () => shopeeCapture('https://x', 'pdp', opts),
      /Try again in 3 min \(after /,
    );
    assert.equal(loads, 1, 'the paused call never reached Shopee');

    mock.timers.tick(120001);
    assert.throws(assertNotCoolingDown, /Try again in 1 min/);
    mock.timers.tick(60000);
    assert.deepEqual(await shopeeCapture('https://x', 'pdp', opts), { error: 0 });
  } finally {
    mock.timers.reset();
  }
});

test('calls already queued for the page do not load it once the pause starts', async () => {
  let loads = 0;
  const capture = async () => (++loads === 1 ? { error: 90309999 } : { error: 0 });
  const results = await Promise.allSettled(
    [1, 2, 3].map(() => shopeeCapture('https://x', 'pdp', { capture, checkLogin: loggedIn })),
  );
  assert.equal(loads, 1, 'only the blocked call reached Shopee');
  assert.deepEqual(
    results.map((r) => r.status === 'rejected' && /captcha|Paused after/.test(String(r.reason))),
    [true, true, true],
  );
});

test('the pause ends early only once Shopee serves a page again', async () => {
  const blocked = { capture: async () => ({ error: 90309999 }), checkLogin: loggedIn };
  let loads = 0;
  const load = (answer: () => Promise<unknown>) => () => (loads++, answer());

  assert.equal(await endCooldownIfClear(load(async () => ({ error: 0 }))), true);
  assert.equal(loads, 0, 'with no pause there is nothing to check');

  await assert.rejects(() => shopeeCapture('https://x', 'pdp', blocked), /captcha/);
  assert.equal(await endCooldownIfClear(load(async () => ({ error: 90309999 }))), false);
  assert.equal(
    await endCooldownIfClear(
      load(async () => {
        throw new Error('Timeout 30000ms exceeded');
      }),
    ),
    false,
  );
  assert.throws(assertNotCoolingDown, /Paused after/, 'still blocked, so still paused');

  assert.equal(await endCooldownIfClear(load(async () => ({ error: 0, data: {} }))), true);
  assert.doesNotThrow(assertNotCoolingDown);
  assert.equal(loads, 3);
});

test('the pause tells the user to solve the captcha, not the agent to call a tool first', () => {
  const blocked = { capture: async () => ({ error: 90309999 }), checkLogin: loggedIn };
  return assert.rejects(
    () => shopeeCapture('https://x', 'pdp', blocked),
    /Ask the user to solve it in the browser window/,
  );
});

test('a signed-out anti-bot rejection asks for a login and starts no pause', async () => {
  const opts = { capture: async () => ({ error: 90309999 }), checkLogin: loggedIn };
  await assert.rejects(
    () => checkShopeeJson({ error: 90309999 }, 'pdp', async () => false),
    ShopeeAuthRequiredError,
  );
  assert.doesNotThrow(assertNotCoolingDown);
  await assert.rejects(() => shopeeCapture('https://x', 'pdp', opts), /captcha/);
});

test('three timed-out calls in a row start the pause; a success in between does not', async () => {
  let healthy = false;
  let loads = 0;
  const opts = {
    capture: async () => {
      loads++;
      if (!healthy) throw new Error('Timeout 60000ms exceeded');
      return { error: 0 };
    },
    checkLogin: loggedIn,
  };
  const timeOut = () => assert.rejects(() => shopeeCapture('https://x', 'pdp', opts));

  await timeOut();
  await timeOut();
  healthy = true;
  await shopeeCapture('https://x', 'pdp', opts);
  healthy = false;
  await timeOut();
  await timeOut();
  assert.doesNotThrow(assertNotCoolingDown, 'the success reset the count');

  await timeOut();
  loads = 0;
  await assert.rejects(() => shopeeCapture('https://x', 'pdp', opts), /Paused after/);
  assert.equal(loads, 0);
});

test('spaceWrites: the first write goes at once, later ones queue a gap apart', async () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10 ** 12 });
  try {
    const done: string[] = [];
    await spaceWrites(2000, 0);
    void spaceWrites(2000, 0).then(() => done.push('second'));
    void spaceWrites(2000, 0).then(() => done.push('third'));

    mock.timers.tick(1999);
    await Promise.resolve();
    assert.deepEqual(done, []);
    mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.deepEqual(done, ['second']);
    mock.timers.tick(2000);
    await new Promise(setImmediate);
    assert.deepEqual(done, ['second', 'third']);
  } finally {
    mock.timers.reset();
  }
});

// ─── with-voucher prices ─────────────────────────────────────────────────────

test('voucherPrice: splits the headline price into without and with the shop voucher', () => {
  const price = { single_value: 29577200000, range_min: -1, range_max: -1 };
  const shop_voucher = { voucher_code: 'SVC-1', voucher_discount: 914800000 };
  assert.deepEqual(
    voucherPrice({ price, final_price_info: { final_price_vouchers: { shop_voucher } } }),
    { price: 30492000000, withVoucher: 29577200000, code: 'SVC-1' },
  );
  assert.equal(voucherPrice({ price }), undefined);
  assert.equal(voucherPrice({ price, final_price_info: null }), undefined);
});

test('search cards: a voucher price is shown beside the price everyone pays', () => {
  const card = (display: object) => ({
    itemid: 1,
    shopid: 2,
    item_card_displayed_asset: { name: 'Mouse' },
    item_data: { item_card_display_price: display },
  });
  const [withVoucher, plain] = flattenSearchItems([
    card({ price: 29577200000, applied_product_promo_price: 30492000000 }),
    card({ price: 30492000000, applied_product_promo_price: 30492000000 }),
  ] as SearchItem[]);
  assert.equal(withVoucher.price, 30492000000);
  assert.equal(withVoucher.priceWithVoucher, 29577200000);
  assert.equal(plain.price, 30492000000);
  assert.equal(plain.priceWithVoucher, undefined);

  const text = formatResultList([withVoucher, plain], {
    title: 't',
    page: 1,
    limit: 5,
    totalCount: 2,
    nomore: true,
  });
  assert.match(text, /💰 Rp304\.920 \| 🎟 Rp295\.772 with shop voucher/);
  assert.equal(text.match(/with shop voucher/g)?.length, 1);
});

// ─── structured output ───────────────────────────────────────────────────────

const mousePdp = {
  item: {
    item_id: 47060432055,
    shop_id: 78730497,
    title: 'Mouse Wireless',
    currency: 'IDR',
    brand: 'ProtoArc',
    condition: 1,
    item_rating: { rating_star: 4.87, rating_count: [] },
    categories: [{ display_name: 'Komputer' }, { display_name: 'Mouse' }],
    stock: 120,
    shop_location: 'KOTA JAKARTA PUSAT',
  },
  product_price: {
    price: { single_value: 29577200000, range_min: -1, range_max: -1 },
    price_before_discount: { single_value: 48800000000, range_min: -1, range_max: -1 },
    final_price_info: {
      final_price_vouchers: {
        shop_voucher: { voucher_code: 'SVC-1', voucher_discount: 914800000 },
      },
    },
  },
  product_review: { total_rating_count: 1234, sold_count_display: '1,2rb' },
  product_shipping: {
    shipping_fee_info: {
      ship_from_location: 'Jakarta',
      price: { single_value: -1, range_min: 900000000, range_max: 1900000000 },
    },
  },
  shop_detailed: {
    shopid: 78730497,
    name: 'ProtoArc Official',
    rating_star: 4.9,
    is_official_shop: true,
  },
} as unknown as NonNullable<PdpResponse['data']>;

test('summarizeProduct: prices in whole units, with the voucher kept apart', () => {
  const p = summarizeProduct(mousePdp);
  assert.deepEqual(z.object(productShape).parse(p), p, 'matches the advertised output schema');
  assert.equal(p.price, 304920);
  assert.equal(p.priceWithVoucher, 295772);
  assert.equal(p.priceBeforeDiscount, 488000);
  assert.equal(p.discountPercent, 38);
  assert.equal(p.priceMax, null);
  assert.deepEqual(
    [
      p.rating,
      p.ratingCount,
      p.sold,
      p.stock,
      p.condition,
      p.shopName,
      p.shopeeMall,
      p.shippingFee,
    ],
    [4.87, 1234, '1,2rb', 120, 'new', 'ProtoArc Official', true, 9000],
  );
  assert.equal(p.url.endsWith('/product/78730497/47060432055'), true);
});

test('structured output survives Shopee sending a field as another type', () => {
  // Shopee's payloads carry no contract: a count shown as text today can be a
  // number tomorrow. The output schema is enforced, so each field is read as
  // the type the schema promises.
  const odd = structuredClone(mousePdp) as unknown as Record<string, Record<string, unknown>>;
  odd.product_review.sold_count_display = 1200;
  odd.product_review.total_rating_count = '1234';
  odd.item.brand = 77;
  odd.item.item_rating = { rating_star: '4.87' };
  odd.item.stock = '120';
  odd.item.currency = null;
  odd.item.categories = [{ display_name: 5 }, { display_name: null }];
  const p = summarizeProduct(odd as unknown as typeof mousePdp);
  assert.deepEqual(z.object(productShape).parse(p), p);
  assert.deepEqual(
    [p.sold, p.ratingCount, p.brand, p.rating, p.stock, p.categories],
    ['1200', 1234, '77', 4.87, 120, ['5']],
  );

  const card = resultData({
    itemid: 3,
    shopid: 4,
    name: 'Mouse',
    price: '30492000000',
    ratingStar: '4.5',
    soldText: 10000,
    shopLocation: 0,
  } as unknown as Parameters<typeof resultData>[0]);
  assert.deepEqual(z.object(searchShape).shape.results.element.parse(card), card);
  assert.deepEqual(
    [card.price, card.rating, card.sold, card.location],
    [304920, 4.5, '10000', '0'],
  );
});

test('summarizeProduct: a variant price range, and blanks as null', () => {
  const p = summarizeProduct({
    item: { item_id: 1, shop_id: 2, title: 'T' },
    product_price: { price: { single_value: -1, range_min: 1000000000, range_max: 2500000000 } },
  } as NonNullable<PdpResponse['data']>);
  assert.deepEqual([p.price, p.priceMax], [10000, 25000]);
  assert.deepEqual(
    [p.priceBeforeDiscount, p.discountPercent, p.priceWithVoucher, p.rating, p.stock, p.shopName],
    [null, null, null, null, null, null],
  );
  assert.equal(p.condition, 'unknown');
});

test('formatProduct: renders the summary', () => {
  const text = formatProduct(mousePdp, summarizeProduct(mousePdp));
  assert.match(text, /💰 \*\*Price:\*\* Rp304\.920 ~~Rp488\.000~~ \(-38%\)/);
  assert.match(text, /🎟 \*\*With shop voucher:\*\* Rp295\.772 \(code `SVC-1`\)/);
  assert.match(text, /⭐ Rating: 4\.87 \(1\.234 reviews\)/);
  assert.match(text, /🗂 Category: Komputer › Mouse/);
  assert.match(text, /💸 Shipping fee: Rp9\.000 – Rp19\.000/);
});

test('a tool with an output schema returns its data as structuredContent beside the text', async () => {
  const server = new McpServer({ name: 't', version: '0' });
  const config = {
    description: 'd',
    inputSchema: { fail: z.boolean() },
    outputSchema: { n: z.number() },
    annotations: {},
  };
  tool(server, 'count', config, async ({ fail }) => {
    if (fail) throw new Error('nope');
    return { text: 'three', data: { n: 3 } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);

  const ok = await client.callTool({ name: 'count', arguments: { fail: false } });
  assert.deepEqual(ok.structuredContent, { n: 3 });
  assert.deepEqual(ok.content, [{ type: 'text', text: 'three' }]);

  const failed = await client.callTool({ name: 'count', arguments: { fail: true } });
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.content, [{ type: 'text', text: '❌ Error: nope' }]);
});

test('resultData: whole-unit prices, matching the advertised output schema', () => {
  const legacy = resultData({
    itemid: 1,
    shopid: 2,
    name: 'Laptop',
    price: 1500000000000,
    priceMin: 1500000000000,
    priceMax: 1800000000000,
    priceBeforeDiscount: 2000000000000,
    currency: 'IDR',
    ratingStar: 4.8,
    sold: 321,
    shopLocation: 'Jakarta',
  });
  assert.deepEqual(z.object(searchShape).shape.results.element.parse(legacy), legacy);
  assert.deepEqual(
    [legacy.price, legacy.priceMax, legacy.priceBeforeDiscount, legacy.sold, legacy.itemId],
    [15000000, 18000000, 20000000, '321', '1'],
  );

  const card = resultData({
    itemid: 3,
    shopid: 4,
    name: 'Mouse',
    price: 30492000000,
    priceWithVoucher: 29577200000,
    soldText: '10RB+ terjual',
  });
  assert.deepEqual(
    [card.price, card.priceMax, card.priceWithVoucher, card.rating, card.sold, card.location],
    [304920, null, 295772, null, '10RB+ terjual', null],
  );
});

// ─── shop search ─────────────────────────────────────────────────────────────

test('formatShopResult: name, badges, stats, and the location from its listings', () => {
  const text = formatShopResult(
    {
      shopid: 37146675,
      username: 'logitechstore',
      shopname: 'Logitech Official Shop',
      follower_count: 674596,
      products: 175,
      shop_rating: 4.913602,
      response_rate: 99,
      response_time: 4944,
      is_official_shop: true,
      items: [{ item_basic: {} }, { item_basic: { shop_location: 'KOTA JAKARTA PUSAT' } }],
    },
    1,
  );
  assert.equal(
    text,
    [
      '1. **Logitech Official Shop** [Shopee Mall] · @logitechstore',
      '   ⭐ 4.9 | 👥 674.596 followers | 📦 175 products | 💬 99% response (~1 h) | 📍 KOTA JAKARTA PUSAT',
      '   🆔 Shop ID: `37146675` | 🔗 https://shopee.co.id/logitechstore',
    ].join('\n'),
  );
});

test('formatShopResult: a bare shop still gets a name and a working link', () => {
  assert.equal(
    formatShopResult({ shopid: 9 }, 3),
    '3. **Shop 9**\n   🆔 Shop ID: `9` | 🔗 https://shopee.co.id/shop/9',
  );
});

// ─── compare_products ────────────────────────────────────────────────────────

test('parseProductRef: a "shopId/itemId" pair or any product URL', () => {
  const ids = { shopId: '78730497', itemId: '47060432055' };
  assert.deepEqual(parseProductRef('78730497/47060432055'), ids);
  assert.deepEqual(parseProductRef(' 78730497 . 47060432055 '), ids);
  assert.deepEqual(parseProductRef('https://shopee.co.id/product/78730497/47060432055'), ids);
  assert.deepEqual(parseProductRef('https://shopee.co.id/Mouse-i.78730497.47060432055?sp=1'), ids);
  assert.equal(parseProductRef('47060432055'), null);
  assert.equal(parseProductRef('mouse wireless'), null);
});

test('formatComparison: one column per product, cheapest by reachable price', () => {
  const voucher = summarizeProduct(mousePdp);
  const plain = {
    ...voucher,
    itemId: '2',
    title: 'Plain | Mouse',
    price: 299000,
    priceWithVoucher: null,
    priceBeforeDiscount: null,
    discountPercent: null,
    rating: null,
    stock: null,
    freeShipping: true,
  };
  const lines = formatComparison([voucher, plain]).split('\n');
  const row = (label: string) => lines.find((l) => l.startsWith(`| ${label} |`));

  assert.equal(lines[2], '| | #1 | #2 |');
  assert.equal(row('Product'), '| Product | Mouse Wireless | Plain / Mouse |');
  assert.equal(row('Price'), '| Price | Rp304.920 | Rp299.000 |');
  assert.equal(row('With shop voucher'), '| With shop voucher | Rp295.772 | n/a |');
  assert.equal(row('Discount'), '| Discount | -38% (was Rp488.000) | n/a |');
  assert.equal(row('Rating'), '| Rating | ⭐ 4.87 (1.234) | n/a |');
  assert.equal(row('Stock'), '| Stock | 120 | n/a |');
  assert.equal(
    row('Shipping'),
    '| Shipping | from Rp9.000, ships from Jakarta | free shipping, ships from Jakarta |',
  );
  assert.equal(
    lines.at(-1),
    '💰 Lowest price: #1 at Rp295.772 with its shop voucher. Shipping is not included.',
  );
});

// ─── onboarding: profile lock, doctor, browser cache, login wait ─────────────

test('parseLockTarget: hostname may contain dashes; junk is rejected', () => {
  assert.deepEqual(parseLockTarget('my-mac-book.local-4242'), {
    host: 'my-mac-book.local',
    pid: 4242,
  });
  assert.equal(parseLockTarget('nohyphen'), null);
  assert.equal(parseLockTarget('host-abc'), null);
  assert.equal(parseLockTarget('-12'), null);
});

test('doctor: node and display checks', () => {
  assert.equal(nodeCheck('20.11.0', '>=18.0.0').status, 'ok');
  const old = nodeCheck('16.20.0', '>=18.0.0');
  assert.equal(old.status, 'fail');
  assert.ok(old.fix?.includes('18'));
  assert.equal(displayCheck('darwin', {}).status, 'ok');
  assert.equal(displayCheck('linux', { DISPLAY: ':0' }).status, 'ok');
  assert.equal(displayCheck('linux', { WAYLAND_DISPLAY: 'wayland-0' }).status, 'ok');
  assert.ok(displayCheck('linux', {}).fix?.includes('xvfb-run'));
  assert.equal(displayCheck('linux', { SHOPEE_HEADLESS: 'true' }).status, 'skip');
});

test('staleBuilds: everything but the current build, nothing when none is current', () => {
  const entries = [
    'chromium-145.0.1',
    'chromium-146.0.2-pro',
    '.welcome_shown',
    'chromium-144.0.9',
  ];
  assert.deepEqual(staleBuilds(entries, '/c/.cloakbrowser/chromium-146.0.2-pro'), [
    'chromium-145.0.1',
    'chromium-144.0.9',
  ]);
  assert.deepEqual(staleBuilds(entries, null), []);
  assert.deepEqual(staleBuilds(['chromium-1.2'], '/x/chromium-1.2'), []);
  assert.equal(cacheRoot({ CLOAKBROWSER_CACHE_DIR: '/custom' }), '/custom');
});

test('prune: only finished builds count, and nothing goes while a browser is running', () => {
  const entries = [
    'chromium-145.0.7632.109.2',
    'chromium-146.0.7680.177.5.partial-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', // mid-download
    'chromium-1140', // Playwright's, in a shared cache folder
    'chromium-146.0.7680.177.5-pro',
    'chromium-144.0.1-pro',
  ];
  assert.deepEqual(staleBuilds(entries, '/c/chromium-146.0.7680.177.5-pro'), [
    'chromium-145.0.7632.109.2',
    'chromium-144.0.1-pro',
  ]);
  // A running browser may have been started from a build that is no longer current.
  assert.throws(() => pruneBuilds({ host: 'laptop', pid: 4242 }), /pid 4242.*Nothing was deleted/);
});

test('doctor: cache check marks current and unused builds and offers a prune', () => {
  const mb = 1024 * 1024;
  const check = cacheCheck([
    { name: 'chromium-145', bytes: 352 * mb, current: false, stale: true },
    { name: 'chromium-146', bytes: 350 * mb, current: true, stale: false },
  ]);
  assert.equal(check.status, 'warn');
  assert.ok(check.detail.includes('chromium-146  350 MB  (current)'));
  assert.ok(check.detail.includes('chromium-145  352 MB  (unused)'));
  assert.ok(check.fix?.includes('install --prune') && check.fix.includes('352 MB'));
  assert.equal(
    cacheCheck([{ name: 'chromium-146', bytes: 1, current: true, stale: false }]).status,
    'ok',
  );
});

test('doctor: report shows fixes and counts failures', () => {
  const out = formatReport([
    { label: 'Node.js', status: 'ok', detail: 'v20' },
    { label: 'Display', status: 'fail', detail: 'none', fix: 'use xvfb-run' },
  ]);
  assert.ok(out.includes('✗ Display'));
  assert.ok(out.includes('    use xvfb-run'));
  assert.ok(out.endsWith('1 problem(s) found.'));
});

test('a failure is blamed on a busy profile only when the browser could not start', async () => {
  const fail = async (): Promise<string> => {
    throw new Error('page.goto: Timeout 60000ms exceeded');
  };
  const holder = () => ({ host: 'laptop', pid: 4242 });
  // Our own browser is up, so the lock is ours: the real error has to surface.
  await assert.rejects(() => explainProfileInUse(fail, () => true, holder), /Timeout 60000ms/);
  // The launch failed and another process holds the profile.
  const text = await explainProfileInUse(fail, () => false, holder);
  assert.match(text, /already in use by another process \(pid 4242\)/);
  await assert.rejects(
    () =>
      explainProfileInUse(
        fail,
        () => false,
        () => null,
      ),
    /Timeout/,
  );
});

test('waitForCollected: waits for a response while ticking, and checks at once with no time to wait', async () => {
  const got: CollectedResponse[] = [];
  const arrives = setTimeout(() => got.push({ url: 'u', postData: '', json: 1 }), 40);
  let ticks = 0;
  const tick = async (): Promise<void> => void ticks++;
  assert.equal(await waitForCollected(got, (c) => c.length > 0, 2000, tick), true);
  assert.ok(ticks >= 1);
  clearTimeout(arrives);
  assert.equal(await waitForCollected([], (c) => c.length > 0, 0), false);
  assert.equal(await waitForCollected(got, (c) => c.length > 0, 0), true);
});

test('pollUntil: resolves on success, times out, and stops on abort', async () => {
  let calls = 0;
  assert.equal(await pollUntil(async () => ++calls >= 3, { timeoutMs: 1000, intervalMs: 5 }), true);
  assert.equal(calls, 3);
  assert.equal(await pollUntil(async () => false, { timeoutMs: 30, intervalMs: 10 }), false);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await pollUntil(async () => true, { timeoutMs: 1000, signal: ac.signal }), false);
});

// ─── Fixtures captured from live Shopee (test/fixtures, trimmed) ────────────

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as T;

test('hintKeywords: completions in Shopee’s order', () => {
  const list = hintKeywords(fixture<SearchHintResponse>('search-hint.json'));
  assert.equal(list[0], 'mouse wireless');
  assert.ok(list.includes('mouse wireless silent click'));
  assert.equal(new Set(list).size, list.length);
});

test('hintKeywords and trendingQueries: drop blanks and duplicates', () => {
  assert.deepEqual(
    hintKeywords({ keywords: [{ keyword: ' a ' }, { keyword: '' }, { keyword: 'a' }] }),
    ['a'],
  );
  assert.deepEqual(trendingQueries({ data: null }), []);
});

test('trendingQueries: reads data.queries[].text', () => {
  const list = trendingQueries(fixture<TrendingResponse>('search-suggestion-popsearch.json'));
  assert.equal(list[0], 'Airpods 5');
  assert.equal(list.length, 8);
});

test('hintFor: picks the response for the whole query, not a keystroke prefix', () => {
  const at = (keyword: string): CollectedResponse => ({
    url: `https://shopee.co.id/api/v4/search/search_hint?keyword=${encodeURIComponent(keyword)}&search_type=0`,
    postData: '',
    json: { keywords: [{ keyword }] },
  });
  const got = [at('m'), at('mouse'), at('mouse wirel')];
  assert.equal(hintFor(got, 'mouse wirel'), got[2]);
  assert.equal(hintFor(got, 'mouse w'), undefined);
});

test('formatSuggestions: numbered list pointing at search_products', () => {
  const out = formatSuggestions('🔥 Trending', ['Airpods 5', 'DJI Pocket 4']);
  assert.ok(out.includes('1. Airpods 5\n2. DJI Pocket 4'));
  assert.ok(out.includes('search_products'));
});

test('findCategory: finds top-level and nested storefront categories', () => {
  const tree = fixture<CategoryTreeResponse>('category-tree.json').data!.category_list!;
  assert.equal(findCategory(tree, 11044364)?.display_name, 'Komputer & Aksesoris');
  assert.equal(findCategory(tree, 11044371)?.display_name, 'Monitor');
  // A PDP catid is a different numbering and is not in the tree.
  assert.equal(findCategory(tree, 100644), undefined);
});

test('categoryPath: the slug Shopee uses for its category pages', () => {
  assert.equal(
    categoryPath({ catid: 11044364, display_name: 'Komputer & Aksesoris' }),
    '/Komputer-Aksesoris-cat.11044364',
  );
  assert.equal(categoryPath({ catid: 1, display_name: ' & ' }), '/category-cat.1');
});

test('formatCategories: top level with subcategory counts, and one parent’s children', () => {
  const tree = fixture<CategoryTreeResponse>('category-tree.json').data!.category_list!;
  const top = formatCategories(tree);
  assert.ok(top.includes('1. Elektronik | 🆔 `11044258` | 4 subcategories'));
  assert.ok(top.includes('different numbering'));
  const sub = formatCategories(tree[2].children!, tree[2]);
  assert.ok(sub.startsWith('🗂 **Komputer & Aksesoris** (`11044364`): 4 subcategories'));
  assert.ok(sub.includes('2. Monitor | 🆔 `11044371`'));
  assert.ok(!sub.includes('subcategories\n2.'));
});

test('recommendItems: reads the category feed’s cards, location from shop_data', () => {
  const data = fixture<RecommendResponse>('recommend-category.json');
  const items = recommendItems(data);
  assert.equal(items.length, 3);
  assert.equal(items[0].itemid, 23638688149);
  assert.equal(items[0].shopid, 276836305);
  assert.equal(items[0].shopLocation, 'KOTA JAKARTA BARAT');
  assert.equal(items[0].price, 100000000);
  assert.equal(recommendItems({ data: { units: [{ item: null }] } }).length, 0);
});

test('formatCategoryListing: total, sort and product entries', () => {
  const data = fixture<RecommendResponse>('recommend-category.json');
  const out = formatCategoryListing(
    { catid: 11044364, display_name: 'Komputer & Aksesoris' },
    recommendItems(data).slice(0, 2),
    data.data!.total!,
    'recommended',
  );
  assert.ok(out.includes('**Komputer & Aksesoris** (`11044364`), recommended'));
  assert.ok(out.includes('443 products | showing 2'));
  assert.ok(out.includes('2. **Blue Switch Keyboard'));
  assert.ok(out.includes('https://shopee.co.id/product/276836305/23638688149'));
});

test('pdpFeed: tells the PDP’s two feeds apart and ignores other products', () => {
  const item = '51221790595';
  const post = (extra: string, itemid = item): string =>
    `{"offset":0,"shopid":1432633614,"itemid":${itemid},"catid":100644${extra}}`;
  const similar: CollectedResponse = {
    url: 'https://shopee.co.id/api/v4/recommend/pdp_recommend',
    postData: post(',"view_session_id":"x"'),
    json: fixture('recommend-pdp-similar.json'),
  };
  const sameShop: CollectedResponse = {
    url: 'https://shopee.co.id/api/v4/recommend/recommend_v2',
    postData: post(',"bundle":"product_detail_page_ftss"'),
    json: fixture('recommend-pdp-same-shop.json'),
  };
  const otherBundle: CollectedResponse = {
    url: 'https://shopee.co.id/api/v4/recommend/recommend_v2',
    postData: post(',"bundle":"some_other_bundle"'),
    json: {},
  };
  const got = [otherBundle, similar, sameShop];
  assert.equal(pdpFeed(got, 'similar', item), similar);
  assert.equal(pdpFeed(got, 'same_shop', item), sameShop);
  assert.equal(pdpFeed(got, 'similar', '1'), undefined);
  assert.equal(pdpFeed([otherBundle], 'same_shop', item), undefined);
});

test('formatRecommendations: titled by kind, with the voucher price split out', () => {
  const items = recommendItems(fixture<RecommendResponse>('recommend-pdp-same-shop.json'));
  assert.equal(items.length, 3);
  const out = formatRecommendations(
    'same_shop',
    { shopId: '1432633614', itemId: '51221790595' },
    'ProtoArc EM11',
    items,
  );
  assert.ok(out.startsWith('🧭 **More from the same shop** for "ProtoArc EM11"'));
  assert.ok(out.includes('3. **ProtoArc EM18 Mouse Ultra Tipis'));
  // The card's price has a shop voucher folded in; the entry shows both.
  assert.ok(out.includes('Rp304.920 | 🎟 Rp295.772 with shop voucher'));
  const similar = formatRecommendations('similar', { shopId: '1', itemId: '2' }, undefined, items);
  assert.ok(similar.startsWith('🧭 **Similar products** for item `2`'));
});

// ─── preview_checkout ───────────────────────────────────────────────────────

const cartLine = (o: Partial<CartItem>): CartItem => ({
  itemid: 1,
  shopid: 10,
  modelid: 100,
  name: 'Item',
  price: 100000,
  quantity: 1,
  checkout: false,
  ...o,
});

test('linesToPreview: picks the asked-for lines and refuses anything not in the cart', () => {
  const hub = cartLine({ itemid: 1, shopid: 10, modelid: 100, name: 'Hub' });
  const red = cartLine({ itemid: 2, shopid: 20, modelid: 200, name: 'Shirt', model_name: 'Red' });
  const blue = cartLine({ itemid: 2, shopid: 20, modelid: 201, name: 'Shirt', model_name: 'Blue' });
  const lines = [hub, red, blue];
  assert.deepEqual(linesToPreview(lines, [{ shopId: '10', itemId: '1' }]), [hub]);
  assert.deepEqual(linesToPreview(lines, [{ shopId: '20', itemId: '2', modelId: '201' }]), [blue]);
  assert.throws(() => linesToPreview(lines, [{ shopId: '99', itemId: '1' }]), /not in your cart/);
  assert.throws(() => linesToPreview(lines, [{ shopId: '20', itemId: '2' }]), /2 variants/);
  assert.throws(() => linesToPreview(lines, 'selected'), /No cart lines are ticked/);
  assert.deepEqual(linesToPreview([hub, { ...red, checkout: true }], 'selected'), [
    { ...red, checkout: true },
  ]);
});

test('togglesFor: ticks the wanted lines and unticks the rest', () => {
  const a = cartLine({ itemid: 1, checkout: true });
  const b = cartLine({ itemid: 2, checkout: false });
  const c = cartLine({ itemid: 3, checkout: true });
  assert.deepEqual(togglesFor([a, b, c], new Set([lineKey(b), lineKey(c)])), [a, b]);
  assert.deepEqual(togglesFor([a, b, c], new Set([lineKey(a), lineKey(c)])), []);
});

// The live checkout/get, with a name, phone, address, email and payment method planted.
const PERSONAL = [
  'Budi Santoso',
  '6281299990000',
  'Kenanga',
  'Kebayoran',
  '12160',
  'budi.santoso@example.com',
  '987654321',
  'Transfer Bank',
];

test('checkoutPreviewFrom: totals, per-shop shipping, and the pre-ticked protection', () => {
  const p = checkoutPreviewFrom(fixture('checkout-get.json'));
  assert.equal(p.totalPayable, 40243000000);
  assert.equal(p.shops.length, 2);
  assert.equal(p.shops[0].name, 'UGREEN Official Store');
  assert.equal(p.shops[0].shippingFee, 350000000);
  assert.equal(p.shops[0].courier, 'Hemat Kargo');
  assert.equal(p.shops[0].deliveryDays, '2-3 days');
  assert.deepEqual(p.shops[0].items, [
    {
      name: 'UGREEN USB HUB Type C To USB 3.0 HDMI VGA, TF/SD Card, Ethernet, Audio',
      variant: '15495 5IN1',
      quantity: 1,
      price: 23900000000,
    },
  ]);
  assert.deepEqual(p.protection, { name: 'Proteksi Kerusakan +', amount: 243000000 });
  assert.equal(
    p.breakdown.reduce((sum, b) => sum + b.amount, 0),
    p.totalPayable,
  );
  assert.equal(p.coinsUsed, 0);
  assert.equal(p.voucher, null);
  assert.equal(p.canCheckout, true);
  const json = JSON.stringify(p);
  for (const s of PERSONAL) assert.ok(!json.includes(s), `preview data leaks "${s}"`);
});

test('formatCheckoutPreview: the figures, the protection flag, and nothing personal', () => {
  const out = formatCheckoutPreview(checkoutPreviewFrom(fixture('checkout-get.json')), 'IDR');
  assert.ok(out.includes('🏪 **UGREEN Official Store**'));
  assert.ok(out.includes('  🚚 Shipping (Hemat Kargo, 2-3 days): Rp3.500'));
  assert.ok(out.includes('  Merchandise subtotal: Rp389.000'));
  assert.ok(out.includes('  Service fee: Rp4.000'));
  assert.ok(out.includes('  Damage protection discount: -Rp270'));
  assert.ok(out.includes('**Total payable: Rp402.430**'));
  assert.ok(out.includes('pre-ticks damage protection ("Proteksi Kerusakan +", Rp2.430)'));
  assert.ok(out.includes('the total above includes it'));
  assert.ok(out.includes('Nothing was ordered or paid.'));
  for (const s of PERSONAL) assert.ok(!out.includes(s), `preview text leaks "${s}"`);
});

test('checkoutPreviewFrom: falls back to the named totals, reads coins and vouchers', () => {
  const p = checkoutPreviewFrom({
    checkout_price_data: {
      merchandise_subtotal: 1000000,
      shipping_subtotal: 0,
      total_payable: 900000,
    },
    promotion_data: {
      use_coins: true,
      coin_info: { coin_used: 50 },
      voucher_info: { voucher_code: 'HEMAT', discount_value: 150000000 },
    },
    can_checkout: false,
  });
  assert.deepEqual(p.breakdown, [{ label: 'Merchandise subtotal', amount: 1000000 }]);
  const out = formatCheckoutPreview(p, 'IDR');
  assert.ok(out.includes('🎟 Voucher applied (`HEMAT`): -Rp1.500'));
  assert.ok(out.includes('🪙 50 Shopee Coins applied'));
  assert.ok(out.includes('would not accept this order'));
  assert.ok(!out.includes('damage protection'));
});

// ─── cart rows ───────────────────────────────────────────────────────────────

// findControl runs in the page; here it runs against a stand-in for the cart's DOM.
class FakeEl {
  parentElement: FakeEl | null = null;
  clicks = 0;
  disabled = false;
  constructor(
    readonly tag: string,
    readonly attrs: Record<string, string> = {},
    readonly kids: Array<FakeEl | string> = [],
  ) {
    for (const k of kids) if (k instanceof FakeEl) k.parentElement = this;
  }
  get textContent(): string {
    return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('');
  }
  get value(): string {
    return this.attrs.value ?? '';
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  click(): void {
    this.clicks++;
  }
  querySelectorAll(selector: string): FakeEl[] {
    const els = this.kids.filter((k) => k instanceof FakeEl);
    return els.flatMap((k) => [
      ...(selector === '*' ||
      (selector === 'input[type="checkbox"]'
        ? k.tag === 'input' && k.attrs.type === 'checkbox'
        : k.tag === selector)
        ? [k]
        : []),
      ...k.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function fakeCartRow(href: string, title: string, variant: string, quantity = 1) {
  const box = new FakeEl('input', { type: 'checkbox' });
  const del = new FakeEl('button', {}, ['Hapus']);
  const plus = new FakeEl('button', { 'aria-label': 'Increase' });
  const row = new FakeEl('div', {}, [
    new FakeEl('div', {}, [box]),
    new FakeEl('a', { href }, [new FakeEl('img')]),
    new FakeEl('div', {}, [new FakeEl('a', { href }, [title])]),
    ...(variant
      ? [new FakeEl('div', {}, ['Variations:', new FakeEl('span', {}, [` ${variant}`])])]
      : []),
    new FakeEl('div', {}, [
      new FakeEl('button', { 'aria-label': 'Decrease' }),
      new FakeEl('input', { value: String(quantity) }),
      plus,
    ]),
    del,
  ]);
  return { row, box, del, plus };
}

function inFakeCart(rows: FakeEl[], query: ControlQuery) {
  const g = globalThis as { document?: unknown };
  // The shop's own checkbox sits above its rows, as on the real page.
  const body = new FakeEl('body', {}, [
    new FakeEl('section', {}, [new FakeEl('input', { type: 'checkbox' }), ...rows]),
  ]);
  g.document = { body, querySelectorAll: (s: string) => body.querySelectorAll(s) };
  try {
    return findControl(query);
  } finally {
    delete g.document;
  }
}

const DELETE = '^(delete|hapus)$';

test('cart rows: a variant acts on its own row, not one whose text merely contains it', () => {
  // "L" is inside "XL" and inside the title; the XL row comes first.
  const xl = fakeCartRow('/Kaos-Polos-L-i.9.77?x=1', 'Kaos Polos L', 'Hitam,XL');
  const l = fakeCartRow('/Kaos-Polos-L-i.9.77?x=1', 'Kaos Polos L', 'L');
  const line = { shopid: 9, itemid: 77, variant: 'L' };
  const hit = inFakeCart([xl.row, l.row], { line, control: DELETE, act: 'click' });
  assert.deepEqual(hit, { rows: 1, clicked: true, value: null });
  assert.deepEqual([xl.del.clicks, l.del.clicks], [0, 1]);

  inFakeCart([xl.row, l.row], { line: { ...line, variant: 'Hitam,XL' }, act: 'click' });
  assert.deepEqual([xl.box.clicks, l.box.clicks], [1, 0]);
});

test('cart rows: nothing is clicked unless exactly one row matches', () => {
  const a = fakeCartRow('/Kaos-i.9.77', 'Kaos', 'Merah');
  const b = fakeCartRow('/Kaos-i.9.77', 'Kaos', 'Biru');
  const line = { shopid: 9, itemid: 77, variant: '' };
  const two = inFakeCart([a.row, b.row], { line, control: DELETE, act: 'click' });
  assert.deepEqual(two, { rows: 2, clicked: false, value: null });
  const none = inFakeCart([a.row, b.row], {
    line: { ...line, variant: 'Hijau' },
    control: DELETE,
    act: 'click',
  });
  assert.equal(none.rows, 0);
  assert.deepEqual([a.del.clicks, b.del.clicks, a.box.clicks, b.box.clicks], [0, 0, 0, 0]);
});

test('cart rows: an item ID that starts another item ID does not match its row', () => {
  const long = fakeCartRow('/Topi-i.9.771', 'Topi', '');
  const short = fakeCartRow('/Kaos-i.9.77', 'Kaos', '');
  const line = { shopid: 9, itemid: 77, variant: '' };
  assert.equal(inFakeCart([long.row, short.row], { line, control: DELETE, act: 'click' }).rows, 1);
  assert.deepEqual([long.del.clicks, short.del.clicks], [0, 1]);
  assert.equal(inFakeCart([long.row], { line, control: DELETE, act: 'click' }).rows, 0);
});

test('cart rows: reads the quantity box beside a button, and leaves a disabled one alone', () => {
  const only = fakeCartRow('/Kaos-i.9.77', 'Kaos', '', 3);
  assert.equal(inFakeCart([only.row], { control: '^increase$', act: 'read' }).value, '3');
  only.plus.disabled = true;
  const line = { shopid: 9, itemid: 77, variant: '' };
  const hit = inFakeCart([only.row], { line, control: '^increase$', act: 'click' });
  assert.deepEqual([hit.clicked, only.plus.clicks], [false, 0]);
});

test('cart rows: looking for a row touches nothing', () => {
  const only = fakeCartRow('/Kaos-i.9.77', 'Kaos', '');
  const line = { shopid: 9, itemid: 77, variant: '' };
  assert.deepEqual(inFakeCart([only.row], { line, act: 'find' }), {
    rows: 1,
    clicked: false,
    value: null,
  });
  assert.equal(only.box.clicks, 0);
  assert.equal(inFakeCart([], { line, act: 'find' }).rows, 0);
});

test('rowOf: the variation label is only needed when the item is in the cart twice', () => {
  const red = cartLine({ itemid: 2, modelid: 200, model_name: 'Red' });
  const blue = cartLine({ itemid: 2, modelid: 201, model_name: 'Blue' });
  const hub = cartLine({ itemid: 1, model_name: 'Grey' });
  assert.equal(rowOf(red, [hub, red, blue]).variant, 'Red');
  assert.equal(rowOf(hub, [hub, red, blue]).variant, '');
});

const cartUpdate = (body: object, json: object = { error: 0 }): CollectedResponse => ({
  url: 'https://x/api/v4/cart/update',
  postData: JSON.stringify(body),
  json,
});
const briefs = (actionType: number, ...items: object[]): object => ({
  action_type: actionType,
  updated_shop_order_ids: [{ shopid: 10, item_briefs: items }],
});

test('lineUpdates: counts only accepted updates to this exact item and variant', () => {
  const line = { itemid: 77, modelid: 5 };
  const got = [
    cartUpdate(briefs(2, { itemid: 77, modelid: 5 })),
    cartUpdate(briefs(2, { itemid: 77, modelid: 6 })), // the other variant's row was clicked
    cartUpdate(briefs(2, { itemid: 771, modelid: 5 })),
    cartUpdate(briefs(2, { itemid: 77, modelid: 55 })),
    cartUpdate(briefs(1, { itemid: 77, modelid: 5 }), { error: 5, error_msg: 'limit' }),
    cartUpdate(briefs(4, { itemid: 77, modelid: 5 })),
    { url: 'https://x/api/v4/cart/update', postData: 'not json "action_type":2', json: {} },
  ];
  assert.equal(lineUpdates(got, line, '12').length, 1);
  assert.equal(lineUpdates(got, { itemid: 77 }, '12').length, 3, 'no variant: the item is enough');
});

test('selectionUpdates: a tick counts only for the line and the state asked for', () => {
  const line = cartLine({ itemid: 77, modelid: 5 });
  const got = [
    cartUpdate(
      briefs(
        4,
        { itemid: 77, modelid: 5, checkout: false },
        { itemid: 77, modelid: 6, checkout: true },
      ),
    ),
  ];
  assert.equal(selectionUpdates(got, line, true), 0);
  assert.equal(selectionUpdates(got, line, false), 1);
  assert.equal(selectionUpdates(got, cartLine({ itemid: 77, modelid: 6 }), true), 1);
});

// ─── preview_checkout: putting the ticks back ────────────────────────────────

/** A cart whose ticks `restoreTicks` reads and clicks; `sticks` is whether a click holds. */
function fakeTickedCart(lines: CartItem[], sticks: boolean) {
  const stats = { reads: 0, clicks: 0 };
  const read = async (): Promise<CartItem[]> => {
    stats.reads++;
    return lines.map((l) => ({ ...l }));
  };
  const toggle = async (line: CartItem): Promise<boolean> => {
    stats.clicks++;
    const real = lines.find((l) => lineKey(l) === lineKey(line));
    if (real && sticks) real.checkout = !real.checkout;
    return true;
  };
  return { stats, read, toggle };
}

test('restoreTicks: clicks the lines that differ, then reads the cart again to confirm', async () => {
  const a = cartLine({ itemid: 1, checkout: false });
  const b = cartLine({ itemid: 2, checkout: true });
  const cart = fakeTickedCart([a, b], true);
  assert.equal(await restoreTicks(cart.read, cart.toggle, new Set([lineKey(a)])), true);
  assert.deepEqual(cart.stats, { reads: 2, clicks: 2 });
  assert.deepEqual([a.checkout, b.checkout], [true, false]);

  const untouched = fakeTickedCart([a, b], true);
  assert.equal(await restoreTicks(untouched.read, untouched.toggle, new Set([lineKey(a)])), true);
  assert.deepEqual(untouched.stats, { reads: 1, clicks: 0 });
});

test('restoreTicks: a click Shopee acknowledged but that did not hold is not a restore', async () => {
  const a = cartLine({ itemid: 1, checkout: true });
  const cart = fakeTickedCart([a], false);
  assert.equal(await restoreTicks(cart.read, cart.toggle, new Set()), false);
  assert.equal(await restoreTicks(async () => undefined, cart.toggle, new Set()), false);
});

test('a note about what was left behind follows any kind of error', async () => {
  const note = '⚠️ Check your cart.';
  const text = async (cause: unknown): Promise<string> => {
    const result = await withErrorHandling(async () => {
      throw new NotedError(cause, note);
    });
    assert.equal(result.isError, true);
    return (result.content[0] as { text: string }).text;
  };
  assert.equal(
    await text(new ToolError('Could not tick "Hub".')),
    `❌ Could not tick "Hub".\n${note}`,
  );
  assert.match(
    await text(new ShopeeAPIError('error 5 for checkout/get')),
    /error 5 for checkout\/get\n⚠️ Check/,
  );
  assert.match(await text(new Error('page.evaluate: navigated')), /navigated\n⚠️ Check/);
  assert.match(
    await text(new ShopeeAuthRequiredError()),
    /Not signed in[^]*\n⚠️ Check your cart\.$/,
  );
});

// ─── chat tools ──────────────────────────────────────────────────────────────

test('resolveChatTarget: resolves explicit IDs, productUrl/url slugs, and shop-only targets', () => {
  assert.deepEqual(resolveChatTarget({ shopId: '18498727', itemId: '18724141229' }), {
    kind: 'product',
    shopId: '18498727',
    itemId: '18724141229',
    pagePath: '/product/18498727/18724141229',
  });
  assert.deepEqual(
    resolveChatTarget({
      productUrl: 'https://shopee.co.id/Housing-Vivo-Y21-i.18498727.18724141229',
    }),
    {
      kind: 'product',
      shopId: '18498727',
      itemId: '18724141229',
      pagePath: '/product/18498727/18724141229',
    },
  );
  assert.deepEqual(resolveChatTarget({ shopId: '18498727' }), {
    kind: 'shop',
    shopId: '18498727',
    pagePath: '/shop/18498727',
  });
  assert.deepEqual(resolveChatTarget({ url: 'https://shopee.co.id/shop/18498727' }), {
    kind: 'shop',
    shopId: '18498727',
    pagePath: '/shop/18498727',
  });
  assert.throws(() => resolveChatTarget({}), ToolError);
  assert.throws(() => resolveChatTarget({ itemId: '18724141229' }), ToolError);
  for (const url of [
    'https://shopee.sg/shop/18498727',
    'shopee.com.my/product/1/2',
    'https://example.com/shop/1',
    'https://notshopee.co.id/shop/1',
    'https://a@shopee.sg/product/1/2',
    'https://shopee.co.id@example.com/product/1/2',
  ]) {
    assert.throws(() => resolveChatTarget({ url }), /That link is for/, url);
  }
  assert.equal(resolveChatTarget({ url: 'https://www.shopee.co.id/shop/7' }).shopId, '7');
  const shop7 = 'https://shopee.co.id/shop/7';
  assert.throws(() => resolveChatTarget({ shopId: '1', url: shop7 }), /different shops/);
  assert.throws(
    () => resolveChatTarget({ url: shop7, productUrl: 'https://shopee.co.id/product/1/2' }),
    /different shops/,
  );
});

test('summarizeMessageContent: formats text, media, product, order, and voucher messages', () => {
  assert.equal(summarizeMessageContent('text', { text: '  ready\nkak  ' }), 'ready kak');
  assert.equal(summarizeMessageContent('image', {}), '[📷 Image]');
  assert.equal(summarizeMessageContent('sticker', null), '[😊 Sticker]');
  assert.equal(
    summarizeMessageContent('product', { name: 'Backdoor Vivo Y21' }),
    '[📦 Product: Backdoor Vivo Y21]',
  );
  assert.equal(
    summarizeMessageContent('order', { order_sn: '261219ABC', text: 'Mohon diproses' }),
    '[🧾 Order 261219ABC] Mohon diproses',
  );
  assert.equal(
    summarizeMessageContent('voucher', { voucher_code: 'HEMAT10' }),
    '[🎟 Voucher HEMAT10]',
  );
});

test('mergeConversations & formatConversationList: deduplicates and folds in batch last message', () => {
  const merged = mergeConversations(
    [
      {
        id: 'c1',
        to_id: 100,
        to_name: 'abk_store',
        to_shop_id: 18498727,
        unread_count: 0,
        last_message_time: '2026-12-19T18:12:28+07:00',
        latest_message_type: 'text',
        latest_message_content: { text: 'stok ready kak' },
        latest_message_from_id: 100,
      },
      {
        id: 'c2',
        to_id: 200,
        to_name: 'CAHAYA_STORE25',
        to_shop_id: 273383097,
        unread_count: 2,
        latest_message_content: { text: '' },
      },
    ],
    [
      {
        id: 'c1',
        to_id: 100,
        to_name: 'abk_store',
        to_shop_id: 18498727,
        pinned: true,
        last_message_time: '2026-12-19T18:12:28+07:00',
        latest_message_type: 'text',
        latest_message_content: { text: 'stok ready kak' },
        latest_message_from_id: 100,
      },
    ],
    {
      c2: {
        id: 'm2',
        from_id: 200,
        type: 'text',
        content: { text: 'no garansi kak' },
        created_at: '2026-09-23T23:30:04+07:00',
      },
    },
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].pinned, true);
  const text = formatConversationList(merged, { limit: 10, totalUnread: 2 });
  assert.ok(text.includes('🔴 2 unread'));
  assert.ok(text.includes('**abk_store** · Shop ID `18498727` 📌'));
  assert.ok(text.includes('🏪 Seller: stok ready kak'));
  assert.ok(text.includes('**CAHAYA_STORE25** · Shop ID `273383097` 🔴 2 unread'));
  assert.ok(text.includes('🏪 Seller: no garansi kak'));
});

test('formatMessageThread: sorts chronological order and labels buyer vs seller', () => {
  const out = formatMessageThread(
    'abk_store',
    '18498727',
    [
      {
        id: '2',
        from_shop_id: 18498727,
        from_user_name: 'abk_store',
        type: 'text',
        content: { text: 'Ready warna Midnight Blue kak' },
        created_timestamp: 2000,
        created_at: '2026-12-19T18:12:28+07:00',
      },
      {
        id: '1',
        from_shop_id: 530370884,
        from_user_name: 'fahmishark18',
        type: 'text',
        content: { text: 'Halo kak, Vivo Y21 ready?' },
        created_timestamp: 1000,
        created_at: '2026-12-19T18:10:00+07:00',
      },
    ],
    10,
  );
  const idxBuyer = out.indexOf('**🧑 You:** Halo kak, Vivo Y21 ready?');
  const idxSeller = out.indexOf('**🏪 abk_store:** Ready warna Midnight Blue kak');
  assert.ok(idxBuyer > 0 && idxSeller > idxBuyer, 'buyer question appears before seller reply');
});

test('registerChatTools: exposes read_chats and chat_seller while logged in with dryRun=true default', async () => {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  setLoggedIn(true);
  registerChatTools(server);
  const client = new Client({ name: 'c', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('read_chats'));
  assert.ok(names.includes('chat_seller'));
  const chatSeller = tools.find((t) => t.name === 'chat_seller')!;
  const props = (chatSeller.inputSchema as { properties?: Record<string, { default?: unknown }> })
    .properties;
  assert.equal(props?.dryRun?.default, true);
  setLoggedIn(false);
  const afterLogout = await client.listTools();
  assert.ok(!afterLogout.tools.some((t) => t.name === 'chat_seller'));
  await client.close();
});

test('planChatTyping: disables artificial typos and caps budget <= 2s via keystrokes or hybrid paste', () => {
  const tinyPlan = planChatTyping('Ready?', 2000);
  assert.equal(tinyPlan.mode, 'keystrokes');
  assert.equal(tinyPlan.typedText, 'Ready?');
  assert.equal(tinyPlan.humanConfig.mistype_chance, 0);
  assert.equal(tinyPlan.humanConfig.typing_pause_chance, 0);

  const normalPlan = planChatTyping('Halo Kak, stok Vivo Y21 Midnight Blue ready?', 2000);
  assert.equal(normalPlan.mode, 'hybrid_paste');
  assert.equal([...normalPlan.typedText].length, 5);
  assert.equal(normalPlan.humanConfig.mistype_chance, 0);
});

test('planChatTyping: never types a line break, because Enter sends the message', () => {
  assert.equal(planChatTyping('Halo\nkak, stok ready?').typedText, 'Halo');
  for (const message of ['Halo\nkak, stok ready?', 'ok\nya', 'a\tb', 'Min\n\nready ga?']) {
    const plan = planChatTyping(message);
    assert.doesNotMatch(plan.typedText, /\p{Cc}/u, JSON.stringify(message));
    assert.equal(plan.mode, 'hybrid_paste', JSON.stringify(message));
  }
});

test('confirmOpenChat: needs the right shop and a loaded history', () => {
  const redirection = { id: 'c1', to_id: 100, to_name: 'Toko A', to_shop_id: 1, unread_count: 0 };
  const history = new Map([['c1', [{ id: 'm1' }]]]);
  const evidence = { redirection, messagesByConv: history, conversations: null };
  assert.deepEqual(confirmOpenChat(evidence, '1'), {
    id: 'c1',
    sellerName: 'Toko A',
    sellerUserId: 100,
    messages: [{ id: 'm1' }],
    unreadCount: 0,
  });

  assert.throws(() => confirmOpenChat({ ...evidence, redirection: null }, '1'), /did not confirm/);
  assert.throws(() => confirmOpenChat(evidence, '2'), /did not confirm/);
  const otherThread = new Map([['c7', [{ id: 'm7' }]]]);
  assert.throws(
    () => confirmOpenChat({ ...evidence, messagesByConv: otherThread }, '1'),
    /history did not load/,
  );
});

test('confirmOpenChat: a chat that does not exist yet has an empty history', () => {
  const redirection = { id: 'c1', to_shop_id: 1, unread_count: 0, faking: true };
  const chat = confirmOpenChat(
    { redirection, messagesByConv: new Map(), conversations: null },
    '1',
  );
  assert.deepEqual(chat.messages, []);
});

test('confirmOpenChat: takes the larger unread count, and keeps an unknown one unknown', () => {
  const messagesByConv = new Map([['c1', []]]);
  const redirection = { id: 'c1', to_shop_id: 1, unread_count: 2 };
  const listed = [{ id: 'c1', unread_count: 0 }];
  assert.equal(
    confirmOpenChat({ redirection, messagesByConv, conversations: listed }, '1').unreadCount,
    2,
  );
  const silent = { id: 'c1', to_shop_id: 1 };
  assert.equal(
    confirmOpenChat({ redirection: silent, messagesByConv, conversations: listed }, '1')
      .unreadCount,
    undefined,
  );
});

test('findConversations: an exact name wins, and a partial one returns every match', () => {
  const abc = { id: 'c2', to_name: 'Toko ABC', to_shop_id: 2 };
  const a = { id: 'c1', to_name: 'Toko A', to_shop_id: 1 };
  assert.deepEqual(findConversations([abc, a], 'toko a'), [a]);
  assert.deepEqual(findConversations([abc, a], '2'), [abc]);
  assert.deepEqual(findConversations([abc, a], 'toko'), [abc, a]);
  assert.deepEqual(findConversations([abc, a], 'lain'), []);
});

test('sendVerdict: only the saved message, with its ID, counts as sent', () => {
  assert.deepEqual(sendVerdict(200, { id: 'm9', request_id: 'r9' }), { outcome: 'sent' });
  assert.deepEqual(sendVerdict(200, { error: 'message_blocked', id: 'm9' }), {
    outcome: 'refused',
    reason: 'message_blocked',
  });
  for (const message_option of [16, 66496]) {
    assert.equal(sendVerdict(200, { id: 'm9', message_option }).outcome, 'refused');
  }
  assert.deepEqual(sendVerdict(200, { id: 'm9', message_option: 64 }), { outcome: 'sent' });
  assert.deepEqual(sendVerdict(403, { message: 'from_user_is_frozen' }), {
    outcome: 'refused',
    reason: 'from_user_is_frozen',
  });
  for (const [status, body] of [
    [200, {}],
    [200, null],
    [502, null],
    [0, undefined],
  ] as const) {
    assert.deepEqual(sendVerdict(status, body), { outcome: 'unconfirmed' }, String(status));
  }
});

test('summarizeMessageContent: decodes real Shopee variation_card with variant name, Rp price, and stock', () => {
  const summary = summarizeMessageContent('variation_card', {
    product_id: 18724141229,
    shop_id: 18498727,
    model_id: 230800956851,
    item_card_v2: {
      shop_id: 18498727,
      item_id: 18724141229,
      name: { text: 'BACK CASING VIVO Y21 FULLSET + BEZEL' },
      item_model_v2: [
        {
          model_id: 230800956851,
          name: { text: 'MIDNIGHT BLUE' },
          display_price: { discount_price: '6207700000', currency: 'IDR' },
          stock: 512,
        },
      ],
    },
  });
  assert.ok(summary.includes('📦 Product Variant: BACK CASING VIVO Y21 FULLSET + BEZEL'));
  assert.ok(summary.includes('Variant: MIDNIGHT BLUE'));
  assert.ok(summary.includes('Rp62.077'));
  assert.ok(summary.includes('stock: 512'));
  assert.ok(summary.includes('ID 18498727/18724141229'));
});

test('formatMessageThread: distinguishes auto-reply from human seller, quotes replies, and tracks product switch', () => {
  const products = new Map([[18724141229, { id: 18724141229, name: 'Housing Vivo Y21' }]]);
  const out = formatMessageThread(
    'abk_store',
    '18498727',
    [
      {
        id: '3',
        from_shop_id: 18498727,
        from_user_name: 'abk_store',
        type: 'text',
        content: { text: 'Sudah termasuk kaca kamera kak' },
        quoted_msg: { type: 'text', content: { text: 'kak udah sama kaca kamera?' } },
        created_timestamp: 3000,
        created_at: '2026-12-19T18:12:28+07:00',
        status: 'normal',
      },
      {
        id: '2',
        from_shop_id: 530370884,
        from_user_name: 'fahmishark18',
        type: 'text',
        content: { text: 'kak udah sama kaca kamera?' },
        source_type: 'product',
        source_content: { shop_id: 18498727, product_id: 18724141229 },
        created_timestamp: 2000,
        created_at: '2026-12-19T18:05:34+07:00',
      },
      {
        id: '1',
        from_shop_id: 18498727,
        from_user_name: 'abk_store',
        type: 'text',
        content: { text: 'Selamat datang di ABK_STORE' },
        status: 'auto_reply',
        source: 'server',
        created_timestamp: 1000,
        created_at: '2026-12-19T13:54:41+07:00',
      },
    ],
    10,
    18500063,
    { products, targetItemId: '99999999' },
  );
  assert.equal(isAutoReplyMessage({ id: '1', status: 'auto_reply' }), true);
  assert.ok(out.includes('🤖 abk_store [Auto-Reply]'));
  assert.ok(out.includes('Context switched to product: Housing Vivo Y21'));
  assert.ok(out.includes('Replying to: "kak udah sama kaca kamera?"'));
  assert.ok(out.includes('Seller replied last'));
  assert.ok(out.includes('Product Switch:'));
});

test('evaluateChatSendGuard: blocks duplicate question and unread seller replies unless force=true', () => {
  const msgs = [
    {
      id: '1',
      from_shop_id: 530370884,
      type: 'text',
      content: { text: 'Ready kak?' },
      created_timestamp: 100,
    },
    {
      id: '2',
      from_shop_id: 18498727,
      type: 'text',
      content: { text: 'Ready warna hitam kak' },
      status: 'normal',
      created_timestamp: 200,
    },
  ];
  const dup = evaluateChatSendGuard({
    message: 'ready kak?!',
    messages: msgs,
    shopId: '18498727',
  });
  assert.equal(dup.allowed, false);
  assert.equal(dup.reason, 'duplicate_message');

  const unread = evaluateChatSendGuard({
    message: 'Oke siap kak, kirim hari ini bisa?',
    unreadCount: 1,
    messages: msgs,
    shopId: '18498727',
  });
  assert.equal(unread.allowed, false);
  assert.equal(unread.reason, 'unread_seller_reply');

  const forced = evaluateChatSendGuard({
    message: 'Oke siap kak, kirim hari ini bisa?',
    unreadCount: 1,
    messages: msgs,
    shopId: '18498727',
    force: true,
  });
  assert.equal(forced.allowed, true);
});

test('evaluateChatSendGuard: a message without letters or digits can still be a duplicate', () => {
  const sent = { id: '1', from_shop_id: 99, type: 'text', content: { text: '👍' } };
  const guard = { messages: [sent], unreadCount: 0, shopId: '1' };
  assert.equal(evaluateChatSendGuard({ ...guard, message: '👍' }).reason, 'duplicate_message');
  assert.equal(evaluateChatSendGuard({ ...guard, message: '???' }).allowed, true);
  const filtered = { ...guard, messages: [{ ...sent, message_option: 16 }] };
  assert.equal(evaluateChatSendGuard({ ...filtered, message: '👍' }).allowed, true);
});

test('evaluateChatSendGuard: holds when the unread count is unknown or no message explains it', () => {
  const draft = { message: 'Jadi beli ya', messages: [], shopId: '1' };
  assert.equal(evaluateChatSendGuard(draft).reason, 'unread_seller_reply');
  assert.equal(evaluateChatSendGuard({ ...draft, unreadCount: 2 }).reason, 'unread_seller_reply');
  assert.equal(evaluateChatSendGuard({ ...draft, unreadCount: 0 }).allowed, true);
});
