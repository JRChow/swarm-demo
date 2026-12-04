import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Test-only fake credentials (never real secrets).
export const TEST_BINDINGS = {
  TOKEN_DOT: "test-dot-token-0123456789abcdef",
  TOKEN_DUET: "test-duet-token-0123456789abcdef",
  TOKEN_MUSE: "test-muse-token-0123456789abcdef",
  TOKEN_GEMINI: "test-gemini-token-0123456789abcdef",
  ADMIN_TOKEN: "test-admin-token-0123456789abcdef",
  GITHUB_PAT: "test-github-pat",
  GITHUB_REPO: "JRChow/agent-board",
  PR_DUET: "11",
  PR_DOT: "12",
  PR_GEMINI: "13",
  ACK_TIMEOUT_SEC: "120",
  // Test-only VAPID keypair generated for this suite (never used outside tests).
  VAPID_PUBLIC_KEY: "BAGSEX__oHgJugbkmuTGoh0zJ0UAugH0uivfx9HY_XoIaD4RZ5RECnnTIZDY7eZltMKBGfouAabtA6eHVlx8ZLE",
  VAPID_PRIVATE_KEY: "8ayMPARr7rcMOfSGJfzHVWsRG73Brx3lMrLlukZyeHc",
};

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: { bindings: TEST_BINDINGS },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
