import { LOCALE, TIMEZONE } from '../browser/session.js';

// Shopee reports prices as the real amount × 100000, with no currency symbol
// and no indication of how many decimals a currency actually uses. Both the
// search and product tools render prices, so the table lives here rather than
// being duplicated (they drifted once already: the product tool kept formatting
// Malaysian prices with Indonesian rules, printing "MYR 163,03" for RM163.03).

interface CurrencyFormat {
  symbol: string;
  locale: string;
  decimals: number;
  /** Fewer decimals allowed when the amount is whole (฿199, not ฿199.00). */
  minDecimals?: number;
}

const CURRENCY_FORMATS: Record<string, CurrencyFormat> = {
  IDR: { symbol: 'Rp', locale: 'id-ID', decimals: 0 },
  MYR: { symbol: 'RM', locale: 'en-MY', decimals: 2 },
  SGD: { symbol: 'S$', locale: 'en-SG', decimals: 2 },
  TWD: { symbol: 'NT$', locale: 'zh-TW', decimals: 0 },
  THB: { symbol: '฿', locale: 'th-TH', decimals: 2, minDecimals: 0 },
  VND: { symbol: '₫', locale: 'vi-VN', decimals: 0 },
  PHP: { symbol: '₱', locale: 'en-PH', decimals: 2, minDecimals: 0 },
  BRL: { symbol: 'R$', locale: 'pt-BR', decimals: 2 },
};

// Shopee's payloads are typed by observation, not by contract. Structured
// output is validated against a schema, so a field that arrives as another
// type (a count as a number where it used to be text) would fail the whole
// call. These read a field as the type the schema promises.

/** A Shopee field as text; null when it is absent or blank. */
export const asText = (v: unknown): string | null =>
  v === null || v === undefined || String(v).trim() === '' || typeof v === 'object'
    ? null
    : String(v);

/** A Shopee field as a number; null when it is absent or not numeric. */
export function asNumber(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** A raw Shopee price in whole currency units; null where Shopee sends -1 or nothing. */
export function amount(raw: unknown): number | null {
  const n = asNumber(raw);
  return n !== null && n >= 0 ? n / 100000 : null;
}

/** Render a raw Shopee price (real amount × 100000) for display. */
export function formatPrice(raw: number, currency: string): string {
  const amount = raw / 100000;
  const fmt = CURRENCY_FORMATS[currency];
  // Unknown currency: show the code rather than guess at a symbol or precision.
  if (!fmt) return `${currency} ${formatCount(amount)}`;
  return `${fmt.symbol}${amount.toLocaleString(fmt.locale, {
    minimumFractionDigits: fmt.minDecimals ?? fmt.decimals,
    maximumFractionDigits: fmt.decimals,
  })}`;
}

/** A price, or "min – max" when the listing spans a range (-1 marks "no range"). */
export function formatPriceRange(
  price: number,
  min: number,
  max: number,
  currency: string,
): string {
  return min >= 0 && max >= 0 && min !== max
    ? `${formatPrice(min, currency)} – ${formatPrice(max, currency)}`
    : formatPrice(price, currency);
}

/** A plain count (sold, stock, followers) grouped the way the storefront's locale does. */
export function formatCount(n: number): string {
  return n.toLocaleString(LOCALE);
}

/** "29 Sep 2026, 18:00" in the storefront's timezone; `withYear: false` drops the year. */
export function formatDateTime(
  unixSeconds: number,
  withYear = true,
  timeZone: string = TIMEZONE,
): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: withYear ? 'numeric' : undefined,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(unixSeconds * 1000));
}

/** Truncate text to max chars. */
export function truncate(text: string, maxLen = 200): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen).trimEnd() + '…';
}
