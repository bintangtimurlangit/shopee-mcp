#!/usr/bin/env node
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerSearchTools } from './tools/search.js';
import { registerDiscoverTools } from './tools/discover.js';
import { registerProductTools } from './tools/product.js';
import { registerVariantTools } from './tools/variants.js';
import { registerStatusTools } from './tools/status.js';
import { registerReviewTools } from './tools/reviews.js';
import { registerShopTools } from './tools/shop.js';
import { registerFlashSaleTools } from './tools/flashsale.js';
import { registerCartTools } from './tools/cart.js';
import { registerCheckoutTools } from './tools/checkout.js';
import { registerAccountTools } from './tools/account.js';
import { registerActionTools } from './tools/actions.js';
import { accountToolsSetting, initAccountMode, refreshAccountMode } from './account-mode.js';
import { closeContext, DEBUG } from './browser/session.js';

// Read the version from package.json at runtime so it can't drift from the
// published package version (this file previously hardcoded a stale string).
const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8')) as {
  version: string;
};

async function main() {
  // stdout carries the MCP protocol. cloakbrowser reports its first-run binary
  // download with console.log, which would corrupt it, so send that to stderr.
  console.log = console.error;

  const server = new McpServer({
    name: 'shopee-mcp',
    version: pkg.version,
  });

  // Register tool groups. Every tool runs through the shared, logged-in browser
  // session (see src/browser/session.ts) — sign in once with the `login`
  // tool or `shopee-mcp login`.
  registerSearchTools(server);
  registerDiscoverTools(server);
  registerProductTools(server);
  registerVariantTools(server);
  registerReviewTools(server);
  registerShopTools(server);
  registerFlashSaleTools(server);
  registerStatusTools(server);
  // Experimental account tools (reads of the user's own data, and the only
  // tools that modify the account). Registered hidden; account mode shows them
  // once the session is confirmed logged in (see src/account-mode.ts).
  initAccountMode(server);
  registerAccountTools(server);
  registerCartTools(server);
  registerCheckoutTools(server);
  registerActionTools(server);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Check the session in the background so a logged-in user gets the account
  // tools without calling anything first; clients are notified via list_changed.
  if (accountToolsSetting() === 'auto') void refreshAccountMode();

  if (DEBUG) {
    process.stderr.write('[shopee-mcp] Server started via stdio (browser-backed discovery)\n');
  }
}

// Tidy up the browser on shutdown. A client that quits closes our stdin and
// often sends no signal; without this the open browser keeps the server alive.
// stdin emits both `end` and `close`, so only the first event starts the close
// and the exit waits for it: Chromium killed mid-close can lose a fresh login.
let stopping: Promise<void> | undefined;
const shutdown = (): void => {
  stopping ??= closeContext().finally(() => process.exit(0));
};
for (const event of ['SIGINT', 'SIGTERM'] as const) process.once(event, shutdown);
for (const event of ['end', 'close'] as const) process.stdin.once(event, shutdown);

main().catch((err) => {
  process.stderr.write(`[shopee-mcp] Fatal error: ${err}\n`);
  process.exit(1);
});
