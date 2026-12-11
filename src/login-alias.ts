#!/usr/bin/env node
// Deprecated `shopee-mcp-login` bin, kept for one release. Delete this file and
// its package.json bin entry once `shopee-mcp login` has shipped for a release.
import 'dotenv/config';
import { login } from './login.js';

process.stderr.write(
  '`shopee-mcp-login` is deprecated and will be removed in the next release.\n' +
    'Use `shopee-mcp login` (or `npx -y @bintangtimurlangit/shopee-mcp login`).\n',
);
login().catch((err) => {
  console.error('Login failed:', err);
  process.exitCode = 1;
});
