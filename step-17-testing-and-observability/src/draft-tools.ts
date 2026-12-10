// src/draft-tools.ts
//
// The draft order, kept in the user's UserState object (not in the database)
// until it is submitted:
//   add_to_draft    (write, rate-limited) add a product and quantity to the draft
//   view_draft      (read-only)           show the draft
//   clear_draft     (write, rate-limited) empty the draft
//   submit_draft    (write, rate-limited) validate the draft, save it as an order
//                                         with the same logic as create_order,
//                                         then clear the draft
//
// Rule that matters most: the draft is cleared only AFTER the order is saved.
// If saving fails, the draft is still there and nothing is lost. If the order
// is saved but clearing fails, a retry is refused by the unique order number,
// so the order is never saved twice.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { writeLimitRefusal } from "./rate-limit";
import { userStateStub } from "./user-state-helper";
import { DRAFT_MAX_LINES, DRAFT_MAX_QUANTITY, DRAFT_TTL_MS, type Draft } from "./user-state";
import { runCreateOrder } from "./order-tools";
import { requireConfirmation, confirmationShape } from "./confirm";
import type { TenantContext } from "./tenant";
import type { UserState } from "./user-state";

type Env = {
  HYPERDRIVE?: { connectionString: string };
  USER_STATE?: DurableObjectNamespace<UserState>;
  REQUEST_STATE_SECRET?: string;
};

const productName = z.string().trim().min(1).max(120).describe("The product's exact name, as listed in the catalogue.");
const quantity = z.number().int().min(1).max(DRAFT_MAX_QUANTITY).describe(`Whole units, 1 to ${DRAFT_MAX_QUANTITY}.`);

function text(t: string, isError = false) {
  return isError ? { content: [{ type: "text" as const, text: t }], isError: true as const } : { content: [{ type: "text" as const, text: t }] };
}

function describeDraft(draft: Draft | null): string {
  if (!draft || draft.lines.length === 0) return "The draft is empty.";
  const lines = draft.lines.map((l) => `- ${l.productName} × ${l.quantity}`).join("\n");
  return `The draft has ${draft.lines.length} of ${DRAFT_MAX_LINES} products:\n${lines}`;
}

export function registerDraftTools(server: McpServer, env: Env, tenant: TenantContext): void {
  const stub = () => {
    if (!env.USER_STATE) throw new Error("USER_STATE binding missing");
    return userStateStub({ USER_STATE: env.USER_STATE }, tenant);
  };

  server.registerTool(
    "add_to_draft",
    {
      description:
        `Add a product and quantity to this user's draft order (up to ${DRAFT_MAX_LINES} products, ${DRAFT_MAX_QUANTITY} units each). Nothing is saved to the company's sales until submit_draft. The draft stays for 24 hours without changes, then it is cleared. Rate limit: 20 write calls per user per minute. Use exact product names; submit_draft checks them.`,
      inputSchema: { productName, quantity },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ productName, quantity }) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const result = await stub().addLine({ productName, quantity }, Date.now());
      if (!result.ok) return text(result.message, true);
      return text(`Added ${productName} × ${quantity}. ${describeDraft(result.draft)}`);
    },
  );

  server.registerTool(
    "view_draft",
    {
      description:
        "Show this user's draft order: its products and quantities. Read-only. Nothing is saved to the company's sales. Use it before submit_draft so the user can check the lines.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => text(describeDraft(await stub().getDraft())),
  );

  server.registerTool(
    "clear_draft",
    {
      description:
        "Empty this user's draft order. Nothing in the company's sales changes. Rate limit: 20 write calls per user per minute. This cannot be undone, so the first call asks for confirmation and a second call with confirmation \"CLEAR\" and the returned confirmationState empties it.",
      inputSchema: { ...confirmationShape },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, confirmationState }, ctx) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const current = await stub().getDraft();
      if (!current || current.lines.length === 0) {
        return text("The draft is already empty. Nothing was changed.");
      }
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "clear_draft",
        args: {},
        word: "CLEAR",
        action: `This empties the draft order, discarding ${current.lines.length} line(s). It cannot be undone.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;
      await stub().clearDraft();
      return text("The draft is cleared.");
    },
  );

  server.registerTool(
    "submit_draft",
    {
      description:
        "Save this user's draft as one order in the company's sales, using the same checks as create_order. Give a unique orderNumber, the customerEmail, and optionally orderDate (YYYY-MM-DD, default today). The draft is cleared only after the order is saved; if the order is refused, the draft is kept and the message lists each problem. Confirm the lines with the user before submitting. Rate limit: 20 write calls per user per minute.",
      inputSchema: {
        orderNumber: z.string().trim().min(1).max(60),
        customerEmail: z.email().max(200),
        orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        ...confirmationShape,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ orderNumber, customerEmail, orderDate, confirmation, confirmationState }, ctx) => {
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;
      const draft = await stub().getDraft();
      if (!draft || draft.lines.length === 0) return text("The draft is empty, so there is nothing to submit. Add products with add_to_draft first.", true);

      // Saving an order cannot be undone (there is no edit or delete), so the
      // person types the order number they are about to create.
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "submit_draft",
        args: { orderNumber, customerEmail, orderDate, items: draft.lines },
        word: String(orderNumber),
        action: `This saves order ${orderNumber} for ${customerEmail} with ${draft.lines.length} line(s) from the draft, then empties the draft. A saved order cannot be edited or deleted.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;

      // The same handler create_order uses: validates, prices, and saves all lines in one transaction.
      const saved = await runCreateOrder(env, tenant, {
        orderNumber,
        customerEmail,
        orderDate,
        items: draft.lines.map((l) => ({ productName: l.productName, quantity: l.quantity })),
      });
      if ("isError" in saved && saved.isError) {
        // Refused or failed: the draft stays exactly as it was.
        return { ...saved, content: [...saved.content, { type: "text" as const, text: "The draft was kept, so you can fix it and submit again." }] };
      }
      await stub().clearDraft();
      return saved;
    },
  );
}

export const DRAFT_LIMITS = { ttlMs: DRAFT_TTL_MS };
