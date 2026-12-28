# Security

## Supported versions

Security fixes go into the latest release on the default branch when practical.

## Reporting a vulnerability

Please do not open a public GitHub issue for an undisclosed security problem.

1. Use [GitHub private vulnerability reporting](https://github.com/bintangtimurlangit/shopee-mcp/security/advisories/new) if it is enabled for this repository, or
2. Contact the maintainers privately, for example through the email on their GitHub profile.

Include:

- A short description of the issue and its impact.
- Steps to reproduce, or a proof of concept, if it is safe to share.
- The affected versions or dependency versions, if you know them.

We aim to acknowledge a report within a few days, and to coordinate disclosure once a fix is available.

## Scope and credential handling

This is a local MCP server that reads Shopee through a signed-in browser session, because Shopee blocks anonymous requests. Keep these points in mind:

- **Your session stays on your machine**, in `~/.shopee-mcp/chrome-profile` (or `SHOPEE_PROFILE_DIR`). Treat that folder like a password. The server never sends it anywhere, and the repo's `.gitignore` excludes local profile and state files.
- **Signed out, the server is read-only.** It offers product, review, shop and flash-sale lookups, and no account tools.
- **Signed in, the experimental account tools appear.** Some read your own orders, cart, vouchers, coins and notifications. Others change your account: they add, update and remove cart items, like and unlike products, follow and unfollow shops, and claim shop vouchers. `preview_checkout` ticks cart lines to read the checkout page's prices, then puts the ticks back. No tool places an order, pays, or changes addresses, payment methods or passwords. `read_chats` reads your messages with sellers, which marks them as read. `chat_seller` sends a message to a seller only when called with `dryRun: false`; otherwise it only drafts one. Order detail leaves out your address and phone number, and the checkout preview reports no address, name, phone or payment method.
- **Set `SHOPEE_ACCOUNT_TOOLS=off`** to keep a signed-in server read-only. Use the account tools only with an MCP client you trust to ask before it acts. Every tool that can change something is annotated `readOnlyHint: false`, so clients can ask you first.

Report problems in Shopee's services, CloakBrowser, or upstream dependencies such as `@modelcontextprotocol/sdk` and `playwright-core` to those projects.
