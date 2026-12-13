// test/confirm.test.ts
//
// Proves the confirmation gate itself, without a database or a client:
//   * a first call never runs the action: it explains it and returns sealed state
//   * a second call with the same state and the exact word is allowed
//   * a changed state, another company, another user, other arguments, an
//     expired state or a wrong word are each refused
//
// The tests mint some states themselves with the same binding helper the tool
// uses, precisely so they can mint the wrong one (another company, a past TTL).

import { describe, expect, it } from "vitest";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import {
  bindingFor,
  CONFIRM_TTL_SECONDS,
  requireConfirmation,
  type ConfirmationGateResult,
} from "../src/confirm";
import type { TenantContext } from "../src/tenant";

const SECRET = "test-only-confirmation-key-never-used-in-production-000000";
const env = { REQUEST_STATE_SECRET: SECRET };
const TENANT: TenantContext = { orgId: "org-a", userId: "user-a", role: "owner" };
const TOOL = "remove_member";
const ARGS = { email: "someone@example.test" };

type Fallback = ConfirmationGateResult & {
  structuredContent?: { confirmationRequired?: boolean; confirmationWord?: string; confirmationState?: string; error?: string };
};

async function firstCall(spec: Partial<Parameters<typeof requireConfirmation>[0]> = {}): Promise<Fallback> {
  return (await requireConfirmation({
    env,
    tenant: TENANT,
    tool: TOOL,
    args: ARGS,
    word: "DELETE",
    action: "This removes someone@example.test.",
    ...spec,
  })) as Fallback;
}

async function secondCall(
  state: string,
  overrides: Partial<Parameters<typeof requireConfirmation>[0]> = {},
): Promise<Fallback | null> {
  return (await requireConfirmation({
    env,
    tenant: TENANT,
    tool: TOOL,
    args: ARGS,
    word: "DELETE",
    action: "This removes someone@example.test.",
    typed: "DELETE",
    state,
    ...overrides,
  })) as Fallback | null;
}

describe("confirmation: the first call never acts", () => {
  it("returns the action, the word and a sealed state for clients without elicitation", async () => {
    const result = await firstCall();
    expect(result.structuredContent?.confirmationRequired).toBe(true);
    expect(result.structuredContent?.confirmationWord).toBe("DELETE");
    expect(result.structuredContent?.confirmationState).toMatch(/^v1\./);
    expect(((result.content as { text: string }[])[0].text)).toContain("Nothing has been changed yet");
  });

  it("allows the action on the second call with the same state and word", async () => {
    const first = await firstCall();
    expect(await secondCall(first.structuredContent!.confirmationState!)).toBeNull();
  });
});

describe("confirmation: every bad retry is refused and nothing runs", () => {
  it("refuses a missing state", async () => {
    const result = (await requireConfirmation({
      env,
      tenant: TENANT,
      tool: TOOL,
      args: ARGS,
      word: "DELETE",
      action: "This removes someone@example.test.",
      typed: "DELETE",
    })) as Fallback;
    // No state means the caller skipped the offer: it gets a fresh offer, not a pass.
    expect(result.structuredContent?.confirmationRequired).toBe(true);
  });

  it("refuses a changed state and names why", async () => {
    const first = await firstCall();
    const tampered = first.structuredContent!.confirmationState!.slice(0, -2) + "aa";
    const result = (await secondCall(tampered)) as Fallback;
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
    expect(((result.content as { text: string }[])[0].text)).toContain("Nothing was changed");
  });

  it("refuses a state replayed by another company", async () => {
    const first = await firstCall();
    const otherCompany: TenantContext = { ...TENANT, orgId: "org-b" };
    const result = (await secondCall(first.structuredContent!.confirmationState!, {
      tenant: otherCompany,
    })) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
  });

  it("refuses a state replayed by another user in the same company", async () => {
    const first = await firstCall();
    const otherUser: TenantContext = { ...TENANT, userId: "user-b" };
    const result = (await secondCall(first.structuredContent!.confirmationState!, {
      tenant: otherUser,
    })) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
  });

  it("refuses a state minted for different arguments", async () => {
    const first = await firstCall();
    const result = (await secondCall(first.structuredContent!.confirmationState!, {
      args: { email: "another@example.test" },
    })) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
  });

  it("refuses a state minted for another tool", async () => {
    const first = await firstCall();
    const result = (await secondCall(first.structuredContent!.confirmationState!, {
      tool: "cancel_purchase_order",
    })) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
  });

  it("refuses an expired state", async () => {
    // Mint with the same key and binding but a TTL already in the past: the
    // shape a real state takes after CONFIRM_TTL_SECONDS.
    const binding = await bindingFor(TENANT, TOOL, ARGS);
    const expiredCodec = createRequestStateCodec<{ tool: string }>({
      key: SECRET,
      ttlSeconds: -CONFIRM_TTL_SECONDS,
      bind: () => binding,
    });
    const expired = await expiredCodec.mint({ tool: TOOL }, {} as never);
    const result = (await secondCall(expired)) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_invalid");
  });

  it("refuses the right state with the wrong word", async () => {
    const first = await firstCall();
    const result = (await secondCall(first.structuredContent!.confirmationState!, {
      typed: "DELETE EVERYTHING",
    })) as Fallback;
    expect(result.structuredContent?.error).toBe("confirmation_mismatch");
    expect(((result.content as { text: string }[])[0].text)).toContain("Nothing was changed");
  });

  it("throws when the server has no signing secret rather than confirming unprotected", async () => {
    await expect(
      requireConfirmation({
        env: {},
        tenant: TENANT,
        tool: TOOL,
        args: ARGS,
        word: "DELETE",
        action: "This removes someone@example.test.",
      }),
    ).rejects.toThrow(/REQUEST_STATE_SECRET/);
  });
});
