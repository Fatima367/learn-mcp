import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// The tests run against the real D1 schema, so apply the same migration files
// that production uses. Read at config time; applied in test/apply-migrations.ts.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      // The test config has no AI binding, so the test pool never opens a remote session.
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          // BETTER_AUTH_SECRET is a secret, so it is never in wrangler.jsonc.
          // Tests get a throwaway value; production reads the Worker secret.
          BETTER_AUTH_SECRET: "test-only-secret-never-used-in-production-000000",
          // Step 16: the HMAC key that seals confirmation state. Throwaway, test only.
          REQUEST_STATE_SECRET: "test-only-confirmation-key-never-used-in-production-000000",
          // SELF serves the Worker at https://example.com, so the discovery
          // metadata must name that origin rather than the deployed one.
          BETTER_AUTH_URL: "https://example.com",
          MCP_RESOURCE: "https://example.com/mcp",
          TEST_MIGRATIONS: migrations,
          // Tests use the deterministic test embedder, so they need no network
          // and no Cloudflare login. Never set EMBEDDER in production.
          EMBEDDER: "test",
        },
        // No remote bindings in tests: the AI binding is never called remotely.
        remoteBindings: false,
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // db/tests are Node tests that run against the real database through
    // `npm run test:role`, not inside the Workers pool.
    exclude: ["**/node_modules/**", "db/tests/**"],
  },
});
