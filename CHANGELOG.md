# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0/). For how we version, tag and publish, see [docs/RELEASES.md](./docs/RELEASES.md).

## [Unreleased]

### Added

- **New account tools `read_chats` and `chat_seller`** (thanks [@Fahminurs](https://github.com/Fahminurs), #63). `read_chats` lists your chats with sellers and reads their messages, with product cards, quotes and automatic replies marked. `chat_seller` opens a shop's chat from a product or shop page, shows the recent messages, and drafts or sends yours. It only drafts unless you pass `dryRun: false`, and it holds a message when the seller has unread replies or you already asked the same thing.

## [0.4.0] - 2026-12-11

### Breaking

- shopee-mcp now needs Node.js 22.12 or newer. Node 18 and 20 are no longer supported.
- `shopee-mcp-login` is deprecated. Use `shopee-mcp login`, or ask your agent to call the new `login` tool. The old command still works in this release, prints a notice, and will be removed in the next one.

### Added

- **One `shopee-mcp` command for setup.** `shopee-mcp install` downloads the browser before the first tool call, and `install --prune` deletes old browser builds a previous version left behind. It refuses while a browser is running on the profile. `shopee-mcp login` signs in from a terminal. `shopee-mcp doctor` checks Node, the browser download, the display, the profile and whether another process holds it, and prints a fix for each problem. `doctor --login` also checks the saved session.
- **New tool `login`.** It opens Shopee's sign-in page in the window the server already has open and waits while you sign in, so you no longer need a second terminal. If the anti-bot pause is on, it ends the pause once Shopee loads normally again, for example after you solve the captcha in the browser window.
- **New tool `search_shops`.** Finds shops by name or keyword, with badges, rating, followers and response rate.
- **New tool `compare_products`.** Puts 2 to 5 products side by side (price, voucher price, rating, units sold, stock, shop, shipping) and marks the cheapest.
- **New tool `get_search_suggestions`.** Returns Shopee's completions for a partial query, or the searches trending now.
- **New tools `get_categories` and `browse_category`.** Walk Shopee's category tree and list the products in a category, sorted by Shopee's ranking, sales, newest or price.
- **New tool `get_recommendations`.** Lists what Shopee recommends on a product page: similar products from any shop, or more from the same shop.
- **New account tool `preview_checkout`.** Prices chosen cart lines on Shopee's checkout page (subtotal, shipping per shop, service fee, damage protection, vouchers, coins, total) without placing an order. It clicks nothing on the checkout page and reports no address, name, phone or payment method. Afterwards it puts the cart's ticks back and reads the cart again to check them. If it cannot confirm that, the answer says so, also when the preview itself failed.
- **Thailand, Vietnam, the Philippines and Brazil.** `SHOPEE_DOMAIN` accepts `shopee.co.th`, `shopee.vn`, `shopee.ph` and `shopee.com.br`, with the matching locale, timezone and currency. These sites have not been tested live yet, and the account actions do not work on the Thai, Vietnamese or Brazilian sites because they match English, Indonesian and Chinese button labels only.
- `search_products` and `get_product_detail` show the price with the shop voucher next to the price without it, and the product page gives the voucher code.
- `search_products`, `get_product_detail` and `compare_products` return structured data beside the text, with prices in whole currency units.
- `get_product_variants` takes `match`, which limits the exact stock lookup to variants whose names contain the given text.
- The browser closes after 5 minutes without a tool call and opens again on the next one. Set `SHOPEE_BROWSER_IDLE_MS` to change this, or `0` to keep it open.
- After Shopee's anti-bot check fires, the server refuses further Shopee calls for 3 minutes, because retrying straight away tends to extend the block. Calls that were already waiting for the page are refused too. Set `SHOPEE_ANTIBOT_COOLDOWN_MS` to change this.
- Calls that change your account start 2 to 4 seconds apart.
- `SHOPEE_VARIANT_BUDGET_MS` sets the time limit for exact stock lookups.
- `server.json` and `mcpName`, for listing the server in the MCP Registry.

### Changed

- The headline price no longer has the shop voucher taken off. Shopee's own headline assumes you claim the voucher and meet its minimum spend, so the server now reports the price everyone pays and shows the voucher price separately.
- CloakBrowser moves from 0.5.10 to 0.6.5 and is pinned to the 0.6 line. Version 0.7 and later need a license key on every launch, so a new user's first call would fail until they registered one. A `CLOAKBROWSER_LICENSE_KEY` is optional and downloads CloakBrowser's newer Pro build. CloakBrowser's "Update available" notice is hidden, because the update it suggests needs a key.
- `playwright-core` 1.65 replaces the full `playwright` package, which only supplied types. Other updates: `@modelcontextprotocol/sdk` 1.32, `zod` 4, and development tooling.
- With zod 4, the advertised tool input schemas no longer state `additionalProperties: false`. Unknown arguments were already dropped, not rejected.
- Shopee's anti-bot error (`90309999`) while you are signed in now says a captcha needs solving, instead of telling you to log in again.
- Every sign-in hint names the `login` tool first, then `npx -y @bintangtimurlangit/shopee-mcp login`.
- A timed-out page load is retried within one 100-second budget, instead of two full 60-second attempts.
- `add_to_cart` loads the product page once instead of twice.
- `update_cart_item` waits for the cart row to appear instead of a fixed 1.5 seconds, and `add_to_cart` skips a 1.2 second wait on listings without variants.
- An invalid `SHOPEE_LOCALE` (for example `id_ID`) is ignored with a warning, and the storefront's locale is used.
- A blank `CACHE_TTL_MS` means the default 30 seconds. Before, it turned the cache off.
- "No results" and "no variants" answers are cached for `CACHE_TTL_MS` like any other result.
- Tool descriptions and messages are rewritten in plain words.
- The unit tests run on `node:test`, and `npm run typecheck` checks them too.

### Fixed

- `add_to_cart` and `get_product_variants` failed on single-model listings whose variant list holds an empty placeholder option. `get_product_variants` also printed an empty variant name for them (#57, reported by [@jingming295](https://github.com/jingming295)).
- `add_to_cart` failed on listings with a variant group that has only one option, because Shopee shows no selector for it.
- `update_cart_item` could change the wrong cart line when an item was in the cart in several variants and one variant's name contained another's (L and XL), or when another item's ID began with the same digits. It now acts only when exactly one row matches, and otherwise changes nothing and says so.
- `update_cart_item` counted a change that Shopee had rejected, or one made to another line, as applied.
- `add_to_cart` reported a failure after the item was already in the cart when Shopee's reply carried no price, which invited a second add.
- `add_to_cart` and `get_product_variants` could pick the wrong option when two option names differ only by letter case.
- `follow_shop` clicked Follow when it could not read whether you already follow the shop, then reported that nothing was changed.
- The server waits for the browser to finish closing before it exits, so a session saved just before you quit is not lost.
- A failed browser launch, or a browser window you closed by hand, made every later call fail until the server restarted. The next call now opens a new browser.
- A page that failed to load could leave an unhandled promise rejection, which exits the server.
- Eight tools that scroll or click through a page skipped Shopee's error checks, so a blocked response read as an empty one (for example "No orders").
- Counts use the storefront's number format. On shopee.com.my, "2.634 followers" read as a decimal.
- CloakBrowser's first-run download log went to stdout, where it could corrupt the MCP connection. It now goes to stderr.
- The server exits when the MCP client closes its input. Before, an open browser could keep it running after the client quit.
- The login check relies on the `SPC_U` cookie alone. `SPC_EC` can appear partway through sign-in and does not survive a restart.

### Removed

- Support for Node.js 18 and 20.
- The `playwright` dependency, replaced by `playwright-core`.
- The `dotenv` dependency. Node reads the `.env` file of a source checkout itself.
- Source maps and type declarations from the npm package, which is a CLI rather than a library. The package is 83 kB, down from 85 kB in 0.3.0.

## [0.3.0] - 2026-09-29

### Added

- **New tool `get_product_reviews`.** A rating summary (star breakdown, reviews with comments/media) and pages of buyer reviews with variant bought and seller replies; filter by star rating, comments, or media.
- **New tools `get_shop_info` and `get_shop_products`.** A seller's profile (by shop ID or username) and their catalogue with sorting and pagination.
- **New tool `get_flash_sale`.** The current Flash Sale session, upcoming sessions, and deals with flash vs. original price and claimed stock.
- **New tool `get_product_variants`.** Every variant with model ID and per-variant price, with an opt-in exact stock lookup.
- `search_products` **filters**: `minPrice`, `maxPrice`, `minRating`, `location`, `officialMallOnly`.
- `get_product_detail` now includes **specs**, **shipping** (origin, fee range, free-shipping threshold, delivery estimates), a **seller summary**, and a variant count, all from the same page load.
- **Malaysia, Singapore and Taiwan**: the browser locale, timezone and currency now follow `SHOPEE_DOMAIN`, overridable with `SHOPEE_LOCALE` / `SHOPEE_TIMEZONE`.
- **Experimental account mode.** While the saved session is logged in, the server also offers tools for your own account; signed out, it stays read-only with those tools hidden. It checks the login in the background at startup and on `check_login_status`, and notifies clients via `tools/list_changed`. `SHOPEE_ACCOUNT_TOOLS=off` keeps it read-only.
  - Reads: `get_orders`, `get_order_detail` (tracking and timeline, without your address or phone), `get_my_vouchers`, `get_coins`, `get_notifications`, `get_cart`, `get_shop_vouchers`.
  - Actions (modify your account, never checkout or payment): `add_to_cart`, `update_cart_item` (change quantity or remove), `like_product`, `follow_shop`, `claim_shop_voucher`. Each clicks Shopee's own button, checks the current state first, and reports only what Shopee confirmed.
- `get_shop_info` works without a login (Shopee still serves shop profiles anonymously).
- MCP tool annotations (`readOnlyHint`, `idempotentHint`, …) are now actually sent for every tool.

### Fixed

- `search_products` handles Shopee's newer card-shaped search results (`item_data` / `item_card_displayed_asset`) and resolves "virtual item" cards to their real listing.
- A signed-out session now fails in about a second with the login prompt, instead of after a full capture timeout plus retry.
- Pages that redirect (e.g. a shop's `/<username>` URL) no longer fail with "response body is not available": an unreadable matching response is skipped and the next one is used.
- Prices are formatted with the right symbol and decimals per currency (IDR, MYR, SGD, TWD).

### Changed

- Bumped `cloakbrowser` (0.5.5 → 0.5.10, #36), `playwright` (1.62.1 → 1.63.0, #43), and development tooling (#28, #29, #38, #39, #41, #42, #44, #45).
- The default capture timeout is 60s (was 30s), since some regions fire the search request ~28s into the page load.

## [0.2.0] - 2026-08-12

### Added

- **New tool `check_login_status`.** Reports whether the saved browser session is currently logged into Shopee, so a client can check auth state upfront instead of waiting on a slow failure inside `search_products` / `get_product_detail`.
- `test/unit.ts`: a fast, offline unit test suite (no login/display needed) covering the `real_items` search-result flattening, price formatting, product URL parsing, the TTL cache, and the new capture-retry logic. Wired into CI via `npm run test:unit`, which now runs on every push/PR alongside lint/typecheck/build.

### Fixed

- `search_products` no longer crashes on Shopee's recommendation/ads search cards, which nest their real products under `real_items` instead of the usual top-level `item_basic` (thanks [@teguholica](https://github.com/teguholica), #25).
- A timeout waiting for Shopee's API response is now retried once before being reported as "not logged in". A slow page load or transient network blip was previously indistinguishable from the anti-bot gate silently dropping the request.

### Changed

- Bumped `@modelcontextprotocol/sdk` (1.29.0 → 1.30.0), `cloakbrowser` (0.4.12 → 0.5.5), and `playwright` (1.61.1 → 1.62.1), plus development tooling (`eslint`, `prettier`, `tsx`, `lint-staged`, `typescript-eslint`).
- The MCP server now reports its actual `package.json` version at connect time instead of a hardcoded, previously-stale string.

## [0.1.1] - 2026-07-21

### Added

- Standardized project scaffolding: `LICENSE` (MIT), `.editorconfig`, ESLint + Prettier, Conventional Commits (commitlint), Husky pre-commit hooks, CI + release workflows, issue/PR templates, and a `docs/` guide set.

### Changed

- Updated runtime and development dependencies, and standardized the npm trusted-publishing release workflow.

## [0.1.0] - 2026-07-12

### Added

- Initial release: MCP server for **exploring Shopee** over stdio, driving a logged-in CloakBrowser session to clear Shopee's anti-bot gate.
- **2 tools:** `search_products` (keyword search with sorting & pagination) and `get_product_detail` (price, discount, brand, condition, rating, review/sold counts, stock, location, description).
- In-memory read cache and a persistent browser profile under `~/.shopee-mcp/`.

[Unreleased]: https://github.com/bintangtimurlangit/shopee-mcp/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/bintangtimurlangit/shopee-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/bintangtimurlangit/shopee-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/bintangtimurlangit/shopee-mcp/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/bintangtimurlangit/shopee-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/bintangtimurlangit/shopee-mcp/releases/tag/v0.1.0
