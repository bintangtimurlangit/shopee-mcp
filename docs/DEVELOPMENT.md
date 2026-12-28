# Development

## Set up a checkout

```bash
git clone https://github.com/bintangtimurlangit/shopee-mcp.git
cd shopee-mcp
npm install
npm run build
node build/cli.js install   # download the browser, about 350 MB
npm run login               # sign in to Shopee once, in a browser window
```

`npm install` does not download the browser. CloakBrowser has no install script, so the download happens on `install` or on the first launch.

You need Node.js 22.12 or newer, and a display for anything that opens the browser.

## Scripts

| Command             | What it does                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `npm run build`     | Compiles TypeScript into `build/` with `tsc`.                                             |
| `npm run dev`       | Runs `tsx watch src/index.ts`.                                                            |
| `npm start`         | Runs the compiled CLI, `node build/cli.js`, which serves MCP over stdio.                  |
| `npm run login`     | Runs `tsx src/cli.ts login`: opens a browser window to sign in to Shopee.                 |
| `npm run lint`      | Runs ESLint over the repo.                                                                |
| `npm run format`    | Runs Prettier in write mode. `npm run format:check` only checks.                          |
| `npm run typecheck` | Runs `tsc --noEmit` on `src/`, then `tsc -p test` on the tests.                           |
| `npm run test:unit` | Runs the offline unit tests with `tsx --test test/unit.ts`. No browser, login or network. |
| `npm test`          | Runs the live smoke test in `test/smoke.ts`. Needs a display, and a login for real data.  |

CI runs lint, format check, typecheck, build and the unit tests on Node 22 and 24.

## Tests

The unit tests use `node:test` and cover the pure parts: parsing Shopee's responses, formatting, the cache, the anti-bot pause settings, and the `doctor` checks. They run in under a second. `npm run typecheck` also compiles them, so a test that calls a function with the wrong arguments fails the gate before it can reach a real browser.

`npm test` starts the real server over stdio and calls each tool against live Shopee. A check passes when real data comes back, or when the clean sign-in prompt comes back on a signed-out profile. Account tools are checked only when the server offers them, and the smoke test only reads, so it never changes your account. Each line prints the tool's time in milliseconds, and the last lines print the startup time and the total, so you can compare runs.

The smoke test opens the browser on your saved profile, so quit any MCP client that is using it first.

## Project layout

```
src/
  cli.ts            # the shopee-mcp command: serve, install, login, doctor
  index.ts          # MCP server entry; registers the tools
  setup.ts          # runs first in every entry point: reads .env, hides CloakBrowser's update notice
  login.ts          # terminal sign-in (shopee-mcp login)
  login-alias.ts    # deprecated shopee-mcp-login bin
  doctor.ts         # shopee-mcp doctor checks
  profile-lock.ts   # finds the process holding the browser profile
  browser-cache.ts  # lists and prunes cached browser builds
  account-mode.ts   # shows the account tools while signed in
  api/
    client.ts       # loads a Shopee page and reads its API response; anti-bot pause, write spacing
    types.ts        # Shopee response types
  browser/
    session.ts      # the CloakBrowser persistent-profile session
    idle.ts         # closes the browser when idle
  tools/
    shared.ts       # tool registration, shared arguments
    search.ts       # search_products
    discover.ts     # get_search_suggestions, get_categories, browse_category, get_recommendations
    product.ts      # get_product_detail, compare_products
    variants.ts     # get_product_variants
    reviews.ts      # get_product_reviews
    shop.ts         # search_shops, get_shop_info, get_shop_products
    flashsale.ts    # get_flash_sale
    status.ts       # check_login_status, login
    account.ts      # get_orders, get_order_detail, get_my_vouchers, get_coins, get_notifications
    cart.ts         # get_cart, add_to_cart, update_cart_item
    checkout.ts     # preview_checkout
    actions.ts      # like_product, follow_shop, get_shop_vouchers, claim_shop_voucher
    chat.ts         # read_chats, chat_seller
  utils/
    cache.ts        # in-memory TTL cache
    env.ts          # reads a duration setting from the environment
    errors.ts       # turns errors into tool results
    format.ts       # prices, counts, dates, badges
test/
  unit.ts           # offline unit tests
  smoke.ts          # live smoke test
  fixtures/         # recorded Shopee responses for the unit tests
```

## Why a browser is required

Shopee has no public API. Its `/api/v4/*` endpoints reject requests that lack signature headers minted by Shopee's own obfuscated script. Plain `fetch`, headless Chromium and hand-written requests from inside the page all fail.

So the server drives [CloakBrowser](https://github.com/CloakHQ/cloakbrowser), a Chromium build patched against fingerprinting, on a persistent profile you sign in to once. It opens the real Shopee page and reads the response that Shopee's own app fetches, which carries valid signatures. The window must be visible, because Shopee detects headless browsers. On a server, use `xvfb-run`.

## Build output

`npm run build` writes JavaScript to `build/`, which git ignores. CI and `prepublishOnly` run the build. The `shopee-mcp` bin is `build/cli.js`. `build/index.js` still starts the server on its own, for configs that point at it.

## Tech stack

- TypeScript in strict mode, with `noUnusedLocals` and `noUnusedParameters`.
- Zod 4 for tool input and output schemas.
- `@modelcontextprotocol/sdk` over stdio.
- CloakBrowser 0.6, driven through `playwright-core`.
