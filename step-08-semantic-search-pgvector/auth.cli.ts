// auth.cli.ts
//
// Used only by the Better Auth CLI to generate the D1 migration:
//
//   npx auth@latest generate --config ./auth.cli.ts --output migrations/0001_better_auth.sql --yes
//
// The Worker never imports this file. src/auth.ts exports a factory
// (createAuth(env)) because a Worker builds its auth instance per request from
// the env bindings, and the CLI needs a ready instance instead.
//
// Why a database at all: the CLI opens the database and compares its tables
// with Better Auth's schema, so it needs a real, empty SQLite database. A D1
// binding only exists inside the Worker, so here we use Node's built-in
// node:sqlite, which Better Auth supports directly. No dependency, and the
// generated SQL is plain SQLite, which is what D1 runs.

import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth/types";
import { createAuth } from "./src/auth";

export const auth = createAuth(
  {
    // Never used: the in-memory database below is used instead.
    DB: undefined as unknown as D1Database,
    // Placeholders. The CLI reads the schema and signs nothing.
    BETTER_AUTH_SECRET: "cli-only-placeholder-secret-not-used-anywhere-else",
    BETTER_AUTH_URL: "http://localhost:8787",
    MCP_RESOURCE: "http://localhost:8787/mcp",
  },
  // An empty in-memory SQLite database: the CLI sees no tables and therefore
  // generates every table Better Auth needs.
  new DatabaseSync(":memory:") as unknown as BetterAuthOptions["database"],
);
