import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ShopeeAPIError, ShopeeAuthRequiredError } from '../api/client.js';
import { setLoggedIn } from '../account-mode.js';

/**
 * A failure to show the user as written: bad input, or an outcome such as
 * "nothing was added". Anything else thrown is reported as an unexpected error.
 */
export class ToolError extends Error {}

/** Reported as `cause` would be on its own, followed by `note`. */
export class NotedError extends Error {
  constructor(
    override readonly cause: unknown,
    readonly note: string,
  ) {
    super(note);
  }
}

function errorText(err: unknown): string {
  if (err instanceof NotedError) return `${errorText(err.cause)}\n${err.note}`;
  if (err instanceof ShopeeAuthRequiredError) {
    // The session is gone: fall back to read-only mode until it's back.
    setLoggedIn(false);
    return (
      '🔒 Not signed in to Shopee.\n\n' +
      "Shopee blocks anonymous product requests. Call the `login` tool: it opens Shopee's sign-in " +
      'page in the browser window this server already has open. (Or quit the MCP client and run ' +
      '`npx -y @bintangtimurlangit/shopee-mcp login` in a terminal.)\n\n' +
      'The session is saved and reused; retry your request afterwards.'
    );
  }
  if (err instanceof ShopeeAPIError) return `❌ Shopee API Error: ${err.message}`;
  if (err instanceof ToolError) return `❌ ${err.message}`;
  if (err instanceof Error) return `❌ Error: ${err.message}`;
  return '❌ Unknown error occurred';
}

/** What a tool with an output schema returns: the text, and the same facts as data. */
export interface ToolOutput {
  text: string;
  data: Record<string, unknown>;
}

/**
 * Run a tool handler and wrap its output as an MCP result. A throw becomes an
 * `isError` result rather than a protocol error, so the model reads the reason.
 */
export async function withErrorHandling(
  fn: () => Promise<string | ToolOutput>,
): Promise<CallToolResult> {
  try {
    const out = await fn();
    if (typeof out === 'string') return { content: [{ type: 'text', text: out }] };
    return { content: [{ type: 'text', text: out.text }], structuredContent: out.data };
  } catch (err) {
    return { content: [{ type: 'text', text: errorText(err) }], isError: true };
  }
}
