# Contributing to shopee-mcp

Thanks for helping improve this MCP server.

## Prerequisites

- [Node.js](https://nodejs.org/) 22.12 or newer (see `engines` in `package.json`).
- Git.
- A display, or `xvfb-run`, because the server drives a visible browser.

## Getting started

```bash
git clone https://github.com/bintangtimurlangit/shopee-mcp.git
cd shopee-mcp
npm install
npm run build
node build/cli.js install   # download the browser once
npm run login               # sign in to Shopee once, in the browser window
```

More detail: [docs/DEVELOPMENT.md](./docs/DEVELOPMENT.md).

## Workflow

1. Fork the repository and create a branch from `main`, named like `feat/...` or `fix/...`.
2. Keep each change focused, and match the style, types and patterns around it.
3. Run the checks before you open a pull request:

   ```bash
   npm run lint
   npm run format:check
   npm run typecheck
   npm run test:unit
   npm run build
   npm test          # live smoke test, needs a display and a Shopee login
   ```

4. Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/), for example `feat(tools): ...`, `fix(browser): ...` or `docs: ...`. A `commit-msg` hook enforces this.
5. Open a pull request that says what changed and why.

## What to contribute

- Bug fixes, with steps to reproduce when you can.
- Documentation fixes in `README.md` or `docs/`.
- Features for buyers: finding and comparing products, shops and prices, and the experimental tools for a buyer's own account. Seller tools and anything that places an order or pays are out of scope.

## AI-assisted contributions

If an AI coding agent or assistant produced or heavily guided a change, say so in the pull request and name the model (for example _Claude Opus 4.8_ or _GPT-5_).
