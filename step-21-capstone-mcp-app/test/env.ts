// test/env.ts
//
// The Cloudflare test environment, typed as the Worker's own Env.
//
// `wrangler types` generates Cloudflare.Env from wrangler.jsonc and any local
// .dev.vars. A fork without .dev.vars has no BETTER_AUTH_SECRET in that type,
// so tests that call the handler would not type-check. The values are supplied
// at runtime by the test config (vitest.config.mts); the cast only tells the
// compiler that the same shape is there. No real secret is used by these tests.

import { env } from "cloudflare:test";
import type { Env } from "../src/server";

export const testEnv = env as unknown as Env;
