# shopee-mcp documentation

shopee-mcp is a [Model Context Protocol](https://modelcontextprotocol.io/) server that searches Shopee through your own signed-in browser. It talks to MCP clients such as Claude Code, Claude Desktop, Cursor, VS Code and Codex over stdio. It reads products, prices, reviews, shops, categories and flash sales. Once you are signed in, it also offers experimental tools for your own orders, cart and vouchers. It has no seller features.

| Document                            | What it covers                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [Configuration](./CONFIGURATION.md) | Environment variables, regions, tool timings and client timeouts, per-client setup, running without a display |
| [Development](./DEVELOPMENT.md)     | Scripts, tests, the live smoke test, project layout                                                           |
| [Releases](./RELEASES.md)           | Versioning, tags, publishing to npm, [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)   |
| [Changelog](../CHANGELOG.md)        | What changed in each version ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/))                       |

To install and sign in, follow the [Quickstart](../README.md#quickstart) in the root README.

[CONTRIBUTING.md](../CONTRIBUTING.md) · [SECURITY.md](../SECURITY.md) · [Code of Conduct](../CODE_OF_CONDUCT.md) · [MIT License](../LICENSE)
