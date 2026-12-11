#!/usr/bin/env node
/**
 * The `shopee-mcp` command. With no subcommand it serves MCP over stdio, which
 * is what MCP clients run; the subcommands are for setting up by hand.
 * Each command is imported lazily so `--help` doesn't load the browser stack.
 */
// Before any command loads: session.js reads its settings from the environment.
import 'dotenv/config';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as {
  version: string;
  engines: { node: string };
};

const HELP = `shopee-mcp ${pkg.version}: an MCP server for exploring Shopee through your own logged-in browser.

Usage:
  shopee-mcp            Start the MCP server over stdio (your MCP client runs this)
  shopee-mcp install    Download the CloakBrowser browser now, instead of on first use
                        (add --prune to delete old browser builds a previous version left behind)
  shopee-mcp login      Open a browser window and sign in to Shopee once
  shopee-mcp doctor     Check your setup (add --login to also check the saved session)
  shopee-mcp --help     Show this help
  shopee-mcp --version  Print the version

Not installed globally? Run any command as: npx -y @bintangtimurlangit/shopee-mcp <command>
With an MCP client running, ask your agent to log in instead: it uses the server's own window.`;

async function install(prune: boolean): Promise<void> {
  const { PROFILE_DIR } = await import('./browser/session.js'); // also installs the update-notice filter
  const { binaryInfo, ensureBinary } = await import('cloakbrowser');
  const info = binaryInfo();
  if (info.installed) {
    console.log(`CloakBrowser ${info.version} is already installed:\n  ${info.binaryPath}`);
  } else {
    // ensureBinary prints its own download progress.
    const binaryPath = await ensureBinary();
    console.log(
      `\n✅ CloakBrowser installed:\n  ${binaryPath}\n\n` +
        'Next: add shopee-mcp to your MCP client, then ask your agent to log in to Shopee.',
    );
  }
  if (!prune) return;

  // Pruning runs only after the current build is confirmed, so it can't leave
  // the user without a browser.
  const { pruneBuilds, megabytes, cacheRoot } = await import('./browser-cache.js');
  const { profileLockHolder } = await import('./profile-lock.js');
  const removed = pruneBuilds(profileLockHolder(PROFILE_DIR));
  if (removed.length === 0) {
    console.log(`\nNo unused browser builds in ${cacheRoot()}.`);
    return;
  }
  for (const b of removed) console.log(`Removed ${b.name} (${megabytes(b.bytes)})`);
  console.log(`Freed ${megabytes(removed.reduce((sum, b) => sum + b.bytes, 0))}.`);
}

async function run(cmd: string | undefined, args: string[]): Promise<void> {
  switch (cmd) {
    case undefined:
      // index.js starts the server on import, so configs that still point at
      // build/index.js directly keep working.
      await import('./index.js');
      return;
    case 'install':
      return install(args.includes('--prune'));
    case 'login':
      return (await import('./login.js')).login();
    case 'doctor': {
      const { runDoctor } = await import('./doctor.js');
      process.exitCode = await runDoctor({
        nodeRange: pkg.engines.node,
        checkLogin: args.includes('--login'),
      });
      return;
    }
    case 'help':
    case '-h':
    case '--help':
      console.log(HELP);
      return;
    case '-v':
    case '--version':
      console.log(pkg.version);
      return;
    default:
      console.error(`Unknown command: ${cmd}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

const [cmd, ...args] = process.argv.slice(2);
run(cmd, args).catch((err: unknown) => {
  console.error(`shopee-mcp ${cmd}: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
