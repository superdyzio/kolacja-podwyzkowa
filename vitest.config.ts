import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

// Plain Vitest config (not Astro's getViteConfig): tests import only pure helpers that never touch `astro:*` modules.
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    // Loads .env (DATABASE_URL; SUPABASE_URL only for the REST probes, until phase 4) so integration tests can reach the
    // local DB.
    env: loadEnv(mode, process.cwd(), ""),
    // no-ai-network: blocks every request to the Anthropic API, tests never make a paid AI call (S-08).
    // local-pg: ends the file's postgres.js pool (localDb()) after each test file.
    setupFiles: ["./tests/setup/no-ai-network.ts", "./tests/setup/local-pg.ts"],
    // Integration tests share one local database (some of them count platform-wide rows); run files one after another.
    fileParallelism: false,
  },
}));
