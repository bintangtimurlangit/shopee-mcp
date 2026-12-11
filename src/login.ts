/**
 * One-time Shopee login from a terminal: `shopee-mcp login`.
 *
 * Opens a visible Chromium window bound to the persistent profile, lets you sign
 * in by hand (password, OTP, whatever Shopee asks), then saves the session so the
 * MCP server can reuse it. Run once; re-run only if the session expires. With an
 * MCP client already running, the server's `login` tool does the same thing in
 * the window it has open.
 */
import 'dotenv/config';
import readline from 'node:readline';
import { getContext, isLoggedIn, closeContext, BASE_URL, PROFILE_DIR } from './browser/session.js';
import { profileInUseMessage, profileLockHolder } from './profile-lock.js';

function prompt(question: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, () => {
      rl.close();
      resolve();
    }),
  );
}

/** Run the interactive login. Sets a non-zero exit code when it can't start. */
export async function login(): Promise<void> {
  console.log('\n🛒 Shopee MCP — login\n');
  console.log(`Profile directory: ${PROFILE_DIR}`);

  const holder = profileLockHolder(PROFILE_DIR);
  if (holder) {
    console.error(`\n${profileInUseMessage(PROFILE_DIR, holder)}\n`);
    process.exitCode = 1;
    return;
  }

  console.log('Opening a Chromium window…\n');
  try {
    // Force a visible window regardless of SHOPEE_HEADLESS.
    const ctx = await getContext(false);
    const page = ctx.pages().find((p) => !p.isClosed()) ?? (await ctx.newPage());

    await page.goto(`${BASE_URL}/buyer/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });

    if (await isLoggedIn()) {
      console.log('✅ This profile is already logged in. Nothing to do.\n');
      return;
    }

    console.log('👉 In the Chromium window: log into your Shopee account.');
    console.log('   Complete any OTP / captcha Shopee shows.');
    await prompt('\nWhen you see your account is logged in, press Enter here to save… ');

    if (await isLoggedIn()) {
      console.log('\n✅ Login detected and saved. You can close this and start the MCP server.\n');
    } else {
      console.log(
        '\n⚠️  Could not detect a logged-in session (no SPC_U/SPC_EC cookie).\n' +
          '   If you did log in, the session is still saved to the profile — try the server anyway.\n' +
          '   Otherwise run `shopee-mcp login` again.\n',
      );
    }
  } finally {
    await closeContext().catch(() => {});
  }
}
