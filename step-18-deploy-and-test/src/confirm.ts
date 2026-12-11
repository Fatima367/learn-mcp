// src/confirm.ts
//
// The confirmation gate for destructive and irreversible tools (step 16).
//
// A destructive tool does not run on the first call. It explains, in plain
// words, exactly what will happen, and asks the person to type a word that
// names the thing being changed (an order number, a note ID, an email address,
// or a short fixed word). Only a second call that echoes the server's sealed
// state AND carries the exact word is allowed through.
//
// The state is sealed with createRequestStateCodec (MCP SDK v2), an HMAC over:
//
//     org=<company>;user=<user>;tool=<tool>;args=<sha-256 of the arguments>
//     plus an expiry (CONFIRM_TTL_SECONDS)
//
// The bind callback is the function passed to createRequestStateCodec below, and
// it is the complete list of what is bound. A state minted for one company,
// user, tool or set of arguments cannot verify for another, and a state older
// than five minutes is refused by the codec itself. The HMAC key is the
// REQUEST_STATE_SECRET Worker secret and never appears in code, logs, a tool
// result or the state itself.
//
// Two ways to answer, because hosts differ:
//   * A client that declares elicitation gets an `input_required` result with a
//     form-mode request. The SDK's multi-round-trip flow brings the answer back.
//   * Any other client (or an older host) gets a plain text result with the
//     sealed state and the word to type; it calls the same tool again with
//     `confirmation` and `confirmationState`.
// Both paths end in the same verify() call, so neither can skip the check.

import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { clientSupportsElicitation } from "./security";
import type { TenantContext } from "./tenant";

export const CONFIRM_INPUT_KEY = "confirm";
/** Long enough to read the summary and decide; short enough to limit replay. */
export const CONFIRM_TTL_SECONDS = 300;

/** The confirmation payload carried inside the sealed state. */
export type ConfirmationState = {
  /** The tool the state was minted for. */
  tool: string;
};

/** The parts of the request context a tool handler can read for confirmation. */
export type ConfirmationContext = {
  mcpReq?: {
    envelope?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState?: <T = unknown>() => T | undefined;
  };
};

export type ConfirmationEnv = { REQUEST_STATE_SECRET?: string };

/**
 * The fields every protected tool adds to its input schema. A caller leaves both
 * empty on the first call; the tool returns them filled in, and the caller sends
 * them back verbatim with the typed word on the second call.
 */
export const confirmationShape = {
  confirmation: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Leave empty on the first call. On the retry, type exactly the confirmation word the first call asked for.",
    ),
  confirmationState: z
    .string()
    .max(4096)
    .optional()
    .describe(
      "Leave empty on the first call. On the retry, send back the confirmationState string the first call returned, unchanged.",
    ),
};

/**
 * The confirmation fields a tool's output schema must also allow, because the
 * fallback result carries them in structuredContent. A tool that declares an
 * outputSchema without these would have the offer stripped by the SDK's
 * output validation, leaving the model no sealed state to send back.
 */
export const confirmationOutputShape = {
  confirmationRequired: z.boolean().optional(),
  confirmationWord: z.string().optional(),
  confirmationState: z.string().optional(),
};

/** Result shape for a refusal or a fallback prompt; the caller returns it as-is. */
export type ConfirmationResult = {
  content: { type: "text"; text: string }[];
  isError?: true;
  structuredContent?: Record<string, unknown>;
};

export type ConfirmationRefusal = ConfirmationResult & {
  isError: true;
  structuredContent: { error: "confirmation_invalid" | "confirmation_mismatch" };
};

export type ConfirmationGateResult = ConfirmationResult | InputRequiredResult;

const confirmSchema = z.object({
  word: z
    .string()
    .min(1)
    .max(200)
    .describe("Type the exact confirmation word shown above. It is not a password or a secret."),
});

function refusal(
  error: "confirmation_invalid" | "confirmation_mismatch",
  text: string,
): ConfirmationRefusal {
  return { content: [{ type: "text", text }], isError: true, structuredContent: { error } };
}

/** Deterministic JSON, so the same arguments always hash the same way. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => key !== "confirmation" && key !== "confirmationState")
    .sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(record[key])).join(",") + "}";
}

async function hashArguments(args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(args));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The exact string the codec's `bind` callback returns, and therefore the whole
 * binding: company, user, tool and a SHA-256 of the arguments. Exported so a
 * test can mint a state deliberately for another company or TTL and show that
 * requireConfirmation refuses it.
 */
export async function bindingFor(tenant: TenantContext, tool: string, args: unknown): Promise<string> {
  return `org=${tenant.orgId};user=${tenant.userId};tool=${tool};args=${await hashArguments(args)}`;
}

function codecFor(secret: string, binding: string) {
  return createRequestStateCodec<ConfirmationState>({
    key: secret,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    // The whole binding: company, user, tool and the exact arguments. Nothing
    // else identifies the offer, and nothing here comes from the client except
    // through the verified tenant and the tool's own parsed input.
    //
    // The binding is a closure value, not read from `ctx`: the SDK passes its
    // own ServerContext, which knows the transport but not this request's
    // tenant, tool or arguments. Closing over them is what makes the same
    // state fail to verify for another company, user, tool or argument set.
    bind: () => binding,
  });
}

export type ConfirmationSpec = {
  env: ConfirmationEnv;
  tenant: TenantContext;
  /** The tool's registered name. */
  tool: string;
  /** The tool's parsed arguments (confirmation fields are ignored by the hash). */
  args: unknown;
  /** The text the person must type, exactly. */
  word: string;
  /** One sentence saying precisely what will happen if they confirm. */
  action: string;
  /** Reads the confirmation fields the caller sent back. */
  typed?: string;
  state?: string;
  ctx?: ConfirmationContext;
};

/**
 * Returns null when the call may proceed, or a result the handler must return
 * unchanged. Throws only when the server is misconfigured (no secret): refusing
 * loudly is safer than confirming without integrity protection.
 */
export async function requireConfirmation(spec: ConfirmationSpec): Promise<ConfirmationGateResult | null> {
  const secret = spec.env.REQUEST_STATE_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "REQUEST_STATE_SECRET is missing or shorter than 32 characters. " +
        "Set it with `npx wrangler secret put REQUEST_STATE_SECRET` (and in .dev.vars locally).",
    );
  }

  const binding = await bindingFor(spec.tenant, spec.tool, spec.args);
  const codec = codecFor(secret, binding);
  // The codec's bind callback ignores its context argument, but the SDK type
  // still requires one on mint/verify. This placeholder is only a carrier; the
  // integrity material comes from the closure above.
  const codecContext = (spec.ctx ?? {}) as unknown as ServerContext;

  const rawState =
    spec.state ??
    (typeof spec.ctx?.mcpReq?.requestState === "function"
      ? (spec.ctx.mcpReq.requestState<string>() ?? undefined)
      : undefined);

  if (rawState !== undefined) {
    if (typeof rawState !== "string") {
      return refusal("confirmation_invalid", "The confirmation state was not a string. Nothing was changed. Start again.");
    }
    let payload: ConfirmationState;
    try {
      payload = await codec.verify(rawState, codecContext);
    } catch {
      // Covers a changed state (wrong HMAC), a state minted for another
      // company, user, tool or arguments (bind mismatch), and an expired one.
      return refusal(
        "confirmation_invalid",
        "This confirmation did not verify: it may have expired (offers last " +
          CONFIRM_TTL_SECONDS / 60 +
          " minutes), been altered, or belong to a different company, person, tool or set of arguments. " +
          "Nothing was changed. Call the tool again to start a new confirmation.",
      );
    }
    if (payload.tool !== spec.tool) {
      return refusal("confirmation_invalid", "This confirmation belongs to a different tool. Nothing was changed.");
    }

    const fromForm = acceptedContent(spec.ctx?.mcpReq?.inputResponses, CONFIRM_INPUT_KEY, confirmSchema)?.word;
    const answer = fromForm ?? spec.typed;
    if (typeof answer !== "string" || answer.trim() !== spec.word) {
      return refusal(
        "confirmation_mismatch",
        "The confirmation word did not match. Nothing was changed. " +
          "Type exactly: " +
          JSON.stringify(spec.word) +
          " — then call the tool again.",
      );
    }
    return null;
  }

  const sealed = await codec.mint({ tool: spec.tool }, codecContext);
  const message =
    spec.action +
    " Nothing has been changed yet. Type " +
    JSON.stringify(spec.word) +
    " to confirm, or cancel to leave everything as it is. This offer expires in " +
    CONFIRM_TTL_SECONDS / 60 +
    " minutes.";

  if (clientSupportsElicitation(spec.ctx?.mcpReq?.envelope)) {
    return inputRequired({
      inputRequests: {
        [CONFIRM_INPUT_KEY]: inputRequired.elicit({
          mode: "form",
          message,
          requestedSchema: confirmSchema,
        }),
      },
      requestState: sealed,
    });
  }

  // Plain two-call fallback: no elicitation capability, so the model relays the
  // question and sends the answer back as arguments. The sealed state is
  // returned to the client as an opaque string; it carries no business data.
  return {
    content: [
      {
        type: "text",
        text:
          message +
          "\n\nYour client does not declare form-mode elicitation, so confirm in a second call: " +
          "call " +
          spec.tool +
          " again with the same arguments plus confirmation=" +
          JSON.stringify(spec.word) +
          " and confirmationState=" +
          JSON.stringify(sealed) +
          ".",
      },
    ],
    structuredContent: {
      confirmationRequired: true,
      confirmationWord: spec.word,
      confirmationState: sealed,
    },
  };
}
