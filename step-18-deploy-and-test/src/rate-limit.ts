// src/rate-limit.ts
//
// The write-rate check every write tool runs first. The count lives in the
// user's UserState object, so it is per user, not per server instance.
// A refusal is recoverable: it names the time to wait, and says nothing changed.

import type { McpServer } from "@modelcontextprotocol/server";
import { RATE_LIMIT, type UserState } from "./user-state";
import { userStateStub } from "./user-state-helper";
import type { TenantContext } from "./tenant";

export async function writeLimitRefusal(
  env: object,
  tenant: TenantContext,
): Promise<{ content: { type: "text"; text: string }[]; isError: true } | null> {
  const binding = (env as { USER_STATE?: DurableObjectNamespace<UserState> }).USER_STATE;
  if (!binding) return null;
  const result = await userStateStub({ USER_STATE: binding }, tenant).checkWriteLimit(Date.now());
  if (result.allowed) return null;
  return {
    content: [
      {
        type: "text" as const,
        text: `Too many changes in the last minute: this user may make ${RATE_LIMIT.writes} changes per minute. Nothing was changed. Try again in ${result.retryAfterSeconds} seconds.`,
      },
    ],
    isError: true,
  };
}

export type { McpServer };
