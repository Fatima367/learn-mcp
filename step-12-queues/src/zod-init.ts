// src/zod-init.ts
//
// Bundling workaround, imported first by src/index.ts.
//
// Why this file exists: zod's package.json marks almost every file as free of
// side effects, so the bundler (esbuild, which Wrangler uses) is allowed to
// drop zod's module initialisation when it thinks only functions are needed.
// The MCP SDK calls zod's `lazy()` while the bundle is still loading, and at
// that moment zod's internal `ZodLazy` class has not been assigned yet, so the
// Worker crashes at startup with "ZodLazy is not a constructor".
//
// Building one schema here forces zod to initialise before anything else in the
// bundle runs. Remove it only after upgrading zod or the MCP SDK and confirming
// that `npm test` still starts the Worker.
import { z } from "zod";

z.string();
