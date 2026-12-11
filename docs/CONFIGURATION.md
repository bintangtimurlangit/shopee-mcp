# Configuration

To install the server and sign in, follow the [Quickstart](../README.md#quickstart). There are no API keys. The only credential is the browser session saved in `~/.shopee-mcp/chrome-profile`.

## Environment variables

Every variable is optional. Set them in your MCP client's `env` block, or with `--env` in `claude mcp add`. In a source checkout you can copy `.env.example` to `.env` instead. The server reads `.env` from the directory it starts in, which in practice means a checkout.

| Variable                     | Default                        | What it does                                                                                                            |
| ---------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `SHOPEE_DOMAIN`              | `shopee.co.id`                 | Which Shopee site to use. See [Regions](#regions).                                                                      |
| `SHOPEE_LOCALE`              | from the domain                | Overrides the browser locale.                                                                                           |
| `SHOPEE_TIMEZONE`            | from the domain                | Overrides the browser timezone.                                                                                         |
| `SHOPEE_PROFILE_DIR`         | `~/.shopee-mcp/chrome-profile` | Where the saved session lives.                                                                                          |
| `SHOPEE_HEADLESS`            | `false`                        | Keep it `false`. Shopee detects headless browsers, so `true` is for experiments only.                                   |
| `SHOPEE_ACCOUNT_TOOLS`       | `auto`                         | `auto` offers the account tools while signed in. `off` keeps the server read-only.                                      |
| `SHOPEE_BROWSER_IDLE_MS`     | `300000` (5 min)               | Closes the browser after this long without a tool call. The next call opens it again. `0` keeps it open.                |
| `SHOPEE_ANTIBOT_COOLDOWN_MS` | `180000` (3 min)               | How long the server refuses Shopee calls after the anti-bot check fires. `0` turns the pause off.                       |
| `SHOPEE_VARIANT_BUDGET_MS`   | `50000`                        | Time limit for the exact stock lookups in `get_product_variants`, page load included. Values under `10000` are ignored. |
| `CACHE_TTL_MS`               | `30000`                        | How long a result stays in the in-memory cache.                                                                         |
| `DEBUG`                      | `false`                        | Logs startup and debug output to stderr.                                                                                |
| `CLOAKBROWSER_LICENSE_KEY`   | none                           | Optional CloakBrowser Pro key. With it, CloakBrowser downloads its newer Pro build in place of the free one.            |
| `CLOAKBROWSER_CACHE_DIR`     | `~/.cloakbrowser`              | Where CloakBrowser keeps its browser builds. `install --prune` and `doctor` read the same folder.                       |
| `CLOAKBROWSER_BINARY_PATH`   | none                           | Uses a browser binary you already have in place of a download. `doctor` checks that the file exists.                    |

shopee-mcp pins CloakBrowser to the 0.6 line. Version 0.7 and later need a license key on every launch, so a new user's first call would fail until they registered one. The 0.6 line launches without a key.

## Regions

Shopee tailors its web app to the visitor's region, so the browser's locale and timezone follow the suffix of `SHOPEE_DOMAIN`. The currency is used when Shopee's response leaves it out, which the newer search cards do.

| Site            | Locale  | Timezone            | Currency | Status                       |
| --------------- | ------- | ------------------- | -------- | ---------------------------- |
| `shopee.co.id`  | `id-ID` | `Asia/Jakarta`      | `IDR`    | Default, and the most tested |
| `shopee.com.my` | `en-MY` | `Asia/Kuala_Lumpur` | `MYR`    | Supported since 0.3.0        |
| `shopee.sg`     | `en-SG` | `Asia/Singapore`    | `SGD`    | Supported since 0.3.0        |
| `shopee.tw`     | `zh-TW` | `Asia/Taipei`       | `TWD`    | Supported since 0.3.0        |
| `shopee.co.th`  | `th-TH` | `Asia/Bangkok`      | `THB`    | New in 0.4.0, not yet tested |
| `shopee.vn`     | `vi-VN` | `Asia/Ho_Chi_Minh`  | `VND`    | New in 0.4.0, not yet tested |
| `shopee.ph`     | `en-PH` | `Asia/Manila`       | `PHP`    | New in 0.4.0, not yet tested |
| `shopee.com.br` | `pt-BR` | `America/Sao_Paulo` | `BRL`    | New in 0.4.0, not yet tested |

Any other domain gets the Indonesian defaults. Set `SHOPEE_LOCALE` or `SHOPEE_TIMEZONE` to override either one.

The account actions (`add_to_cart`, `update_cart_item`, `like_product`, `follow_shop`, `claim_shop_voucher`, `preview_checkout`) find Shopee's buttons by their English, Indonesian or Chinese labels. They will not work on the Thai, Vietnamese or Brazilian sites.

## Tools and request timeouts

The tool list is in the [root README](../README.md#tools). For configuration, what matters is that every call drives a real browser, so a call takes seconds, not milliseconds. Most clients stop waiting after 60 seconds, and a few calls come close to that.

These timings were measured on `shopee.co.id`. Shopee serves each region differently. On `shopee.com.my` the search page was seen to fire its request about 28 seconds into the page load.

| Tool                                       | Typical                 | Why                                                                                             |
| ------------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------------- |
| `check_login_status`                       | 1-2 s                   | Reads a cookie and loads no page.                                                               |
| `search_products`                          | 5-30 s                  | One page load. Slowest where Shopee delays the search request.                                  |
| `get_search_suggestions` with a query      | about 11 s              | Types the query into Shopee's search box.                                                       |
| `get_product_detail`                       | about 4 s               | One page load.                                                                                  |
| `compare_products`                         | not measured            | One product page load per product.                                                              |
| `get_product_variants`                     | about 4 s               | One page load.                                                                                  |
| `get_product_variants` + `includeStock`    | about 50 s              | One extra round trip per variant, up to `SHOPEE_VARIANT_BUDGET_MS`.                             |
| `get_product_reviews`                      | 6-12 s                  | Scrolls to the reviews, then one click per filter or page.                                      |
| `get_shop_info`, `get_shop_products`       | 2-5 s                   | One page load.                                                                                  |
| `get_flash_sale`                           | 3-30 s                  | Scrolls until `limit` deals have loaded.                                                        |
| Account reads (`get_orders` and others)    | 2-10 s                  | One page load. `get_orders` scrolls for more than 5 orders.                                     |
| Account actions (`add_to_cart` and others) | 4-14 s                  | A page load, then each click confirmed by Shopee's response. Plus 2-4 s spacing between writes. |
| `login`                                    | up to `timeout_seconds` | Waits for you to finish signing in (300 s by default).                                          |

`get_product_variants` reports exact per-variant stock only when you set `includeStock`, because Shopee reveals the counts one variant at a time and each costs a round trip. The lookup stops when `SHOPEE_VARIANT_BUDGET_MS` runs out, so the call stays inside a 60-second timeout. It reports availability for the variants it did not reach and says how many it covered. Pass `match` to look up only the variants whose names contain some text. To cover more variants, raise `SHOPEE_VARIANT_BUDGET_MS` and your client's timeout together.

A signed-out session returns the sign-in prompt in about a second. A slow call is doing work, not retrying a login.

The `login` tool sends progress notifications while it waits, which keeps a client that honours them from timing out. Codex stops a tool after 60 seconds by default, so raise `tool_timeout_sec` as the [README](../README.md#add-it-to-your-client) shows.

## Client setup

The [README](../README.md#add-it-to-your-client) has copy-paste setup for Claude Code, Claude Desktop, Cursor, VS Code and Codex. This section covers the cases it leaves out.

### Claude Desktop config file

Settings > Developer > Edit Config opens this file:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

### Running from a source checkout

Point the client at `node` and the absolute path to `build/index.js`:

```json
{
  "mcpServers": {
    "shopee": {
      "command": "node",
      "args": ["/absolute/path/to/shopee-mcp/build/index.js"]
    }
  }
}
```

### Running without a display

The browser must be visible, so on a machine without a desktop, wrap the command in `xvfb-run`:

```json
{
  "mcpServers": {
    "shopee": {
      "command": "xvfb-run",
      "args": ["-a", "npx", "-y", "@bintangtimurlangit/shopee-mcp"]
    }
  }
}
```

Signing in still needs a screen you can see. Sign in on a machine with a desktop and copy `~/.shopee-mcp/chrome-profile` over, or use VNC.

### Hermes Agent

[Hermes Agent](https://github.com/NousResearch/hermes-agent) keeps MCP servers in `~/.hermes/config.yaml` under `mcp_servers` (snake case, unlike Claude's `mcpServers`) and manages them with `hermes mcp`. For a source checkout:

```bash
hermes mcp add shopee --env SHOPEE_DOMAIN=shopee.com.my --command node --args /absolute/path/to/shopee-mcp/build/index.js
```

Put `--args` last, because it takes everything after it. Without a display, use `--command xvfb-run --args -a node /absolute/path/to/shopee-mcp/build/index.js`. The npm package should work the same way with `--command npx --args -y @bintangtimurlangit/shopee-mcp`, but that form has not been tested.

The same server in YAML:

```yaml
mcp_servers:
  shopee:
    command: node
    args:
      - /absolute/path/to/shopee-mcp/build/index.js
    env:
      SHOPEE_DOMAIN: shopee.com.my
    enabled: true
```

Hermes allows 300 seconds per tool call by default, which is enough for this server. The optional per-server `timeout` key is in seconds, so `timeout: 180` is three minutes.

`hermes mcp list` shows the configured servers. `hermes mcp test shopee` checks the connection and the tool list without starting a chat.

### Other clients

Zed, Windsurf and any other stdio MCP client use the same command: `npx -y @bintangtimurlangit/shopee-mcp`, or `node` with the path to `build/index.js` from a checkout.
