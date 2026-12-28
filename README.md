<p align="center"><img src="https://raw.githubusercontent.com/bintangtimurlangit/shopee-mcp/main/assets/banner.png" alt="shopee-mcp: search Shopee listings, prices and reviews from any MCP client" width="100%"></p>

# shopee-mcp

[![npm](https://img.shields.io/npm/v/@bintangtimurlangit/shopee-mcp?style=flat-square)](https://www.npmjs.com/package/@bintangtimurlangit/shopee-mcp)
[![license](https://img.shields.io/github/license/bintangtimurlangit/shopee-mcp?style=flat-square)](./LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/bintangtimurlangit/shopee-mcp/ci.yml?branch=main&style=flat-square)](https://github.com/bintangtimurlangit/shopee-mcp/actions)

shopee-mcp lets an AI agent search Shopee for you. Ask Claude, Cursor, Codex or any other MCP client to find a product, compare prices, read reviews, check a shop or browse a category, and it answers from the live Shopee site. The server drives a real Chromium window signed in to your own Shopee account, because Shopee blocks anonymous requests. Once you are signed in, it can also read your orders, cart and vouchers, and, when you ask, add to your cart, like products, follow shops and claim vouchers. It never places an order or pays. It is an unofficial project, not affiliated with Shopee.

[Documentation](./docs/README.md) · [Changelog](./CHANGELOG.md) · [Releases](./docs/RELEASES.md)

## Quickstart

You need Node.js 22.12 or newer and a desktop session, because the browser opens a visible window.

**1. Download the browser.** It is a one-time download of about 350 MB. Doing it now keeps your client's first tool call from timing out.

```bash
npx -y @bintangtimurlangit/shopee-mcp install
```

**2. Add the server to your MCP client.** Pick yours from the list under [Add it to your client](#add-it-to-your-client). For Claude Code:

```bash
claude mcp add --transport stdio shopee -- npx -y @bintangtimurlangit/shopee-mcp
```

**3. Ask your agent to log in to Shopee.** It calls the `login` tool, which opens Shopee's sign-in page in the server's browser window. Sign in there with your password, OTP or captcha. The session is saved in `~/.shopee-mcp/chrome-profile`, so you do this once.

Then ask for something, for example: "search Shopee for a mechanical keyboard under Rp500.000".

### Add it to your client

**Claude Code.** Add `--scope user` to use the server in every project.

```bash
claude mcp add --transport stdio shopee -- npx -y @bintangtimurlangit/shopee-mcp
```

**Claude Desktop.** Open Settings > Developer > Edit Config and add:

```json
{
  "mcpServers": {
    "shopee": {
      "command": "npx",
      "args": ["-y", "@bintangtimurlangit/shopee-mcp"]
    }
  }
}
```

**Cursor.** Click [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=shopee&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBiaW50YW5ndGltdXJsYW5naXQvc2hvcGVlLW1jcCJdfQ%3D%3D), or add the same `mcpServers` block as Claude Desktop to `~/.cursor/mcp.json`. The link has not been tested in Cursor yet. If it fails, use the JSON.

**VS Code.**

```bash
code --add-mcp '{"name":"shopee","type":"stdio","command":"npx","args":["-y","@bintangtimurlangit/shopee-mcp"]}'
```

**Codex.**

```bash
codex mcp add shopee -- npx -y @bintangtimurlangit/shopee-mcp
```

By default Codex gives a server 10 seconds to start and a tool 60 seconds to finish. A first `npx` run can take longer than 10 seconds, and signing in can take longer than 60. Raise both in `~/.codex/config.toml`:

```toml
[mcp_servers.shopee]
command = "npx"
args = ["-y", "@bintangtimurlangit/shopee-mcp"]
startup_timeout_sec = 60
tool_timeout_sec = 600
```

**Windows.** Windows has not been tested. If the client cannot find `npx`, try `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@bintangtimurlangit/shopee-mcp"]`.

**From a source checkout.** Point the client at `node` with the absolute path to `build/index.js`. Configs from earlier versions that do this keep working.

### Use another region

The default site is shopee.co.id. To use another, set `SHOPEE_DOMAIN` in the client's server config. With Claude Code:

```bash
claude mcp add --transport stdio --env SHOPEE_DOMAIN=shopee.sg shopee -- npx -y @bintangtimurlangit/shopee-mcp
```

In a JSON config, add `"env": { "SHOPEE_DOMAIN": "shopee.sg" }` next to `"args"`. See [Regions](#regions) for the supported sites.

## Tools

The browser window opens when the server first needs Shopee and closes after 5 minutes without a tool call. Most calls take 2 to 30 seconds, because each one loads a real Shopee page. [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#tools-and-request-timeouts) lists typical timings.

### Read tools

These change nothing in your Shopee account. Shopee answers most of them only for a signed-in session. `get_shop_info` works without one.

| Tool                     | What it returns                                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_products`        | Products for a keyword, with sorting, paging and filters for price range, minimum rating, seller location and Shopee Mall.                          |
| `get_search_suggestions` | Completions for a partial query, as Shopee's search box offers them, or the searches trending now.                                                  |
| `get_categories`         | The category tree: top-level categories, or one category's subcategories, with the IDs `browse_category` takes.                                     |
| `browse_category`        | Products in a category, in Shopee's order or sorted by sales, newest or price, with the category's product count.                                   |
| `get_product_detail`     | One product: price, voucher price, discount, rating, units sold, stock, category, specs, shipping fee and estimate, seller summary and description. |
| `compare_products`       | 2 to 5 products side by side: price, voucher price, rating, units sold, stock, shop and shipping, with the cheapest marked.                         |
| `get_product_variants`   | Every variant of a listing with model ID, name, price and availability. Set `includeStock` for exact counts.                                        |
| `get_recommendations`    | What Shopee recommends on a product page: similar products from any shop, or more from the same shop.                                               |
| `get_product_reviews`    | The rating summary and pages of buyer reviews, filtered by stars, comments or media.                                                                |
| `search_shops`           | Shops matching a name or keyword, with badges, rating, followers and response rate.                                                                 |
| `get_shop_info`          | A seller's profile by shop ID or username. Works without signing in.                                                                                |
| `get_shop_products`      | One shop's catalogue, sorted by popularity, newest, sales or price.                                                                                 |
| `get_flash_sale`         | The current Flash Sale: its time window, upcoming sessions, and deals with flash and original price.                                                |
| `check_login_status`     | Whether the saved session is signed in. It loads no Shopee page, so it is the quickest setup check.                                                 |
| `login`                  | Opens Shopee's sign-in page in the server's window and waits for you to sign in.                                                                    |

`search_products`, `get_product_detail` and `compare_products` also return their results as structured data, with prices in whole currency units.

### Account tools

These appear only while the session is signed in. The server checks the session at startup, on `check_login_status` and `login`, and when a call finds the session gone, then tells your client to refresh its tool list. Set `SHOPEE_ACCOUNT_TOOLS=off` to hide them even while signed in.

Reads of your own account:

| Tool                | What it returns                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `get_orders`        | Your orders by tab (all, to ship, to receive, completed, cancelled): status, items, totals. |
| `get_order_detail`  | One order: items, total paid, payment channel, timeline, courier, tracking events.          |
| `get_my_vouchers`   | Vouchers in your wallet: benefit, scope, minimum spend, expiry.                             |
| `get_coins`         | Your Shopee Coins balance and recent coin transactions.                                     |
| `get_notifications` | Order updates, promotions, or Shopee updates.                                               |
| `get_cart`          | Your cart by shop, with variants, quantities, prices and model IDs.                         |
| `get_shop_vouchers` | A shop's claimable vouchers, and which ones you have claimed.                               |
| `read_chats`        | Your chats with sellers and their messages. Reading a chat marks it as read, as in the app. |

Actions on your account. They are experimental, and they are annotated as writes, so a client that confirms writes asks you first:

| Tool                 | What it does                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `add_to_cart`        | Adds a product to your cart, 1 to 20 at a time. A listing with variants needs the exact `modelId`.                                                                 |
| `update_cart_item`   | Changes a cart line's quantity, or removes it with `quantity: 0`.                                                                                                  |
| `preview_checkout`   | Prices chosen cart lines on Shopee's checkout page (subtotal, shipping per shop, service fee, damage protection, vouchers, coins, total) without placing an order. |
| `like_product`       | Likes or unlikes a product.                                                                                                                                        |
| `follow_shop`        | Follows or unfollows a shop.                                                                                                                                       |
| `claim_shop_voucher` | Claims a shop voucher into your wallet. A claim cannot be undone.                                                                                                  |
| `chat_seller`        | Opens a shop's chat, reads the recent messages, and drafts or sends yours. It only drafts unless you pass `dryRun: false`.                                         |

### Tool annotations

Clients read these MCP tool annotations to decide which calls to confirm with you.

| Tools                                               | Read-only | Idempotent | Destructive |
| --------------------------------------------------- | :-------: | :--------: | :---------: |
| Every read tool except `get_flash_sale` and `login` |    yes    |    yes     |     no      |
| `get_flash_sale` (the deals change between calls)   |    yes    |     no     |     no      |
| `login`                                             |    no     |    yes     |     no      |
| Account reads except `read_chats`                   |    yes    |    yes     |     no      |
| `like_product`, `follow_shop`, `claim_shop_voucher` |    no     |    yes     |     no      |
| `preview_checkout`, `read_chats`                    |    no     |    yes     |     no      |
| `add_to_cart` (each call adds more)                 |    no     |     no     |     no      |
| `chat_seller` (`dryRun: true` by default)           |    no     |     no     |     no      |
| `update_cart_item` (quantity 0 removes the line)    |    no     |    yes     |     yes     |

## How account safety works

- **No orders, no payments.** No tool places an order or pays, and none touches addresses, payment methods or passwords.
- **`chat_seller` drafts by default.** It sends only with `dryRun: false`, and only after Shopee confirms the open chat belongs to that shop and its messages have loaded. It holds the message when the seller has unread replies or you already asked the same thing, unless you pass `force: true`. It says a message was sent only when Shopee returns the saved message.
- **`preview_checkout` only reads.** It ticks the lines you name in the cart, opens the checkout page, reads the figures, and leaves without clicking anything on that page. It then puts the cart's ticks back as they were, and says so if it cannot confirm that.
- **No personal details in the output.** `get_order_detail` leaves out your address and phone number. `preview_checkout` reports no address, name, phone or payment method.
- **Shopee's own buttons.** Every action clicks the real button on the real page instead of sending a hand-made request, then reports only what Shopee's response confirmed.
- **State checked first.** Liking a liked product or claiming a claimed voucher changes nothing.
- **Refuse rather than guess.** A listing with variants needs an explicit `modelId`. `add_to_cart` checks that the quantity box shows what you asked for and never falls back to "Buy Now". `claim_shop_voucher` clicks only when the page's voucher buttons match the shop's voucher list.
- **Space between writes.** Calls that are not read-only start 2 to 4 seconds apart, so a burst of calls does not look like a bot.
- **A pause after an anti-bot block.** When Shopee's anti-bot check fires, the server refuses further Shopee calls for 3 minutes by default, because retrying straight away tends to extend the block. To end the pause early, solve the captcha in the browser window, then ask your agent to call `login`. It checks that Shopee loads again before it ends the pause.

These tools drive Shopee's web pages, so a site redesign can break them.

## Regions

Set `SHOPEE_DOMAIN` to pick the site. The browser's locale, timezone and currency follow it.

| Site            | Status                       |
| --------------- | ---------------------------- |
| `shopee.co.id`  | Default, and the most tested |
| `shopee.com.my` | Supported since 0.3.0        |
| `shopee.sg`     | Supported since 0.3.0        |
| `shopee.tw`     | Supported since 0.3.0        |
| `shopee.co.th`  | New in 0.4.0, not yet tested |
| `shopee.vn`     | New in 0.4.0, not yet tested |
| `shopee.ph`     | New in 0.4.0, not yet tested |
| `shopee.com.br` | New in 0.4.0, not yet tested |

The account actions find Shopee's buttons by their English, Indonesian or Chinese labels. They will not work on the Thai, Vietnamese or Brazilian sites.

## Configuration

Every setting is optional. Set it in your client's `env` block (or with `--env` in `claude mcp add`). In a source checkout you can copy `.env.example` to `.env` instead.

| Variable                     | Default                        | What it does                                                                                                             |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `SHOPEE_DOMAIN`              | `shopee.co.id`                 | Which Shopee site to use. See [Regions](#regions).                                                                       |
| `SHOPEE_LOCALE`              | from the domain                | Overrides the browser locale.                                                                                            |
| `SHOPEE_TIMEZONE`            | from the domain                | Overrides the browser timezone.                                                                                          |
| `SHOPEE_PROFILE_DIR`         | `~/.shopee-mcp/chrome-profile` | Where the saved session lives.                                                                                           |
| `SHOPEE_HEADLESS`            | `false`                        | Keep it `false`. Shopee detects headless browsers.                                                                       |
| `SHOPEE_ACCOUNT_TOOLS`       | `auto`                         | `auto` offers the account tools while signed in. `off` keeps the server read-only.                                       |
| `SHOPEE_BROWSER_IDLE_MS`     | `300000` (5 min)               | Closes the browser after this long without a tool call. `0` keeps it open.                                               |
| `SHOPEE_ANTIBOT_COOLDOWN_MS` | `180000` (3 min)               | How long to pause after Shopee's anti-bot check fires. `0` turns the pause off.                                          |
| `SHOPEE_VARIANT_BUDGET_MS`   | `50000`                        | Time limit for `get_product_variants` exact stock lookups (minimum 10000). Raise it together with your client's timeout. |
| `CACHE_TTL_MS`               | `30000`                        | How long a result is cached in memory.                                                                                   |
| `DEBUG`                      | `false`                        | Logs debug output to stderr.                                                                                             |
| `CLOAKBROWSER_LICENSE_KEY`   | none                           | Optional CloakBrowser Pro key. With it, CloakBrowser downloads its newer Pro build in place of the free one.             |

More detail, including per-client setup and timeouts: [docs/CONFIGURATION.md](./docs/CONFIGURATION.md).

## Commands

Run any of these with `npx -y @bintangtimurlangit/shopee-mcp <command>`.

```
shopee-mcp                  Start the MCP server over stdio (your MCP client runs this)
shopee-mcp install          Download the browser now
shopee-mcp install --prune  Also delete old browser builds a previous version left behind
shopee-mcp login            Open a browser window and sign in from a terminal
shopee-mcp doctor           Check Node, the browser, the display and the profile
shopee-mcp doctor --login   Also check the saved session (quit your MCP client first)
shopee-mcp --help
shopee-mcp --version
```

`shopee-mcp-login` still works in this release, prints a deprecation notice, and will be removed in the next one. Use `shopee-mcp login`.

## Why a browser?

Shopee has no public API. Its `/api/v4/*` endpoints reject any request that lacks signature headers minted by Shopee's own obfuscated script, so plain `fetch`, headless Chromium and hand-written requests from inside the page all fail with error `90309999`.

So the server runs [CloakBrowser](https://github.com/CloakHQ/cloakbrowser), a Chromium build patched against fingerprinting, on a profile you sign in to once. For each tool call it opens the real Shopee page and reads the response that Shopee's own app fetches, which carries valid signatures. The window must be visible, because Shopee detects headless browsers.

## Troubleshooting

Start with the doctor. It checks Node, the browser download, the display on Linux, and the profile, and prints a fix for each problem:

```bash
npx -y @bintangtimurlangit/shopee-mcp doctor
```

**"Not signed in to Shopee".** Ask your agent to call the `login` tool, then sign in in the browser window.

**"Shopee's anti-bot check wants a captcha solved", or calls are paused.** Switch to the browser window, solve the captcha, then ask your agent to call `login`. It checks that Shopee loads again and ends the pause. If Shopee is still blocking, the pause stays. Otherwise it ends on its own after 3 minutes.

**"The Shopee browser profile is already in use".** Only one process can use the profile, and it is usually the server inside your MCP client. Sign in through the agent with the `login` tool, or quit the client before you run `shopee-mcp login` in a terminal.

**Node version errors.** The server needs Node.js 22.12 or newer. Check with `node -v`.

**Disk space after upgrades.** Each browser build is about 350 MB, and a new version can download a new build without deleting the old one. `doctor` lists the builds. This deletes every build except the one in use:

```bash
npx -y @bintangtimurlangit/shopee-mcp install --prune
```

**The first call times out.** Run `install` first so the browser is already downloaded. Exact stock lookups and long flash-sale lists can approach a 60-second client timeout. Raise the client's tool timeout if yours allows it.

**Linux without a desktop.** Wrap the command in a virtual display: `xvfb-run -a npx -y @bintangtimurlangit/shopee-mcp`. Signing in still needs a screen you can see. Sign in on a machine with a desktop and copy `~/.shopee-mcp/chrome-profile` over, or use VNC.

## Development

```bash
git clone https://github.com/bintangtimurlangit/shopee-mcp.git
cd shopee-mcp
npm install
npm run build
npm run test:unit   # offline unit tests, no browser needed
npm test            # live smoke test against Shopee, needs a display
```

[docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md) covers the scripts and the project layout. [CONTRIBUTING.md](./CONTRIBUTING.md) covers pull requests. Report security issues as [SECURITY.md](./SECURITY.md) describes.

## Disclaimer

This is an unofficial project. It is not affiliated with, authorized, maintained, sponsored or endorsed by Shopee or Sea Limited.

It drives a signed-in browser against Shopee's web app, which can change without notice, so a tool can break when Shopee updates its site or its anti-bot checks. Signed in, the account tools read your own orders, cart, vouchers and notifications, and can change your cart, likes, follows and claimed vouchers. They never place an order, pay or change account settings.

You are responsible for using it in line with [Shopee's Terms of Service](https://shopee.co.id/docs/terms) and the law where you live. Keep request volumes reasonable. Product names, logos and brands belong to their owners.

Licensed under [MIT](./LICENSE).
