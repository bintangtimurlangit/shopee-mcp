import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ShopeeAPIError, ShopeeAuthRequiredError } from '../api/client.js';
import { setLoggedIn } from '../account-mode.js';

/**
 * A failure to show the user as written: bad input, or an outcome such as
 * "nothing was added". Anything else thrown is reported as an unexpected error.
 */
export class ToolError extends Error {}

function errorText(err: unknown): string {
  if (err instanceof ShopeeAuthRequiredError) {
    // The session is gone: fall back to read-only mode until it's back.
    setLoggedIn(false);
    return (
      '🔒 Not signed in to Shopee.\n\n' +
      'Shopee blocks anonymous product requests. Run this once in the project folder:\n' +
      '`npm run login`\n\n' +
      'A Chromium window opens — log into your Shopee account, then come back and press Enter. ' +
      'The session is saved and reused; retry your request afterwards.'
    );
  }
  if (err instanceof ShopeeAPIError) return `❌ Shopee API Error: ${err.message}`;
  if (err instanceof ToolError) return `❌ ${err.message}`;
  if (err instanceof Error) return `❌ Error: ${err.message}`;
  return '❌ Unknown error occurred';
}

/**
 * Run a tool handler and wrap its text as an MCP result. A throw becomes an
 * `isError` result rather than a protocol error, so the model reads the reason.
 */
export async function withErrorHandling(fn: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: 'text', text: await fn() }] };
  } catch (err) {
    return { content: [{ type: 'text', text: errorText(err) }], isError: true };
  }
}

/** Truncate text to max chars. */
export function truncate(text: string, maxLen = 200): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen).trimEnd() + '…';
}
