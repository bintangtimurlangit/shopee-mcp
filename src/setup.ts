// Process-wide setup. Every entry point (cli, index, login-alias) imports this
// first, so it runs before the modules that read settings from the environment.

// A .env in the working directory, for source checkouts; MCP clients pass
// settings in their own `env` block. Variables already set win, and there is
// usually no file at all.
try {
  process.loadEnvFile();
} catch {
  // No .env to read.
}

// cloakbrowser is pinned to 0.6.x because 0.7+ needs a license key on every
// launch; its "Update available" notice would steer users onto that.
const warn = console.warn.bind(console);
console.warn = (...args: unknown[]) => {
  if (!String(args[0]).startsWith('[cloakbrowser] Update available')) warn(...args);
};
