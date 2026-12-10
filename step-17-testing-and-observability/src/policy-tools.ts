// src/policy-tools.ts
//
// Search by meaning, for the signed-in company only:
//   search_sales_policy   (read-only) the three closest policy rules, with
//                         document, line and similarity, or an abstention
//   find_products         (read-only) products whose description is close to the question
//   add_policy_document   (admin only) replaces one policy document, one passage per rule
//
// The company comes from the verified token (TenantContext), never from a tool
// argument. Each read runs through runQuery, which opens a transaction and sets
// the company, so row-level security filters every passage. Questions are
// embedded with the same model as the passages (src/embedding.ts).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { requireAdmin } from "./guards";
import { requireConfirmation, confirmationShape } from "./confirm";
import { writeLimitRefusal } from "./rate-limit";
import { untrusted } from "./untrusted";
import { forTenant, scopeFor } from "./db";
import { embedderFor, type Embedder } from "./embedding";
import { runQuery, scopeErrorText } from "./sales-tools";
import {
  replacePolicyDocument,
  searchPolicyPassages,
  searchProducts,
  type PolicyHit,
  type ProductHit,
} from "./policy-queries";
import { MAX_DOCUMENT_CHARS, splitRules } from "./policy-split";
import type { TenantContext } from "./tenant";

export const POLICY_ABSTAIN_MESSAGE =
  "The sales policies don't cover this question. Tell the rep that the policies don't say, and do not answer from general knowledge.";
export const PRODUCT_ABSTAIN_MESSAGE =
  "No product description matches this question. Tell the rep that the catalog doesn't list a product like that.";
export const EMBED_UNAVAILABLE =
  "The policy search is unavailable right now (the embeddings model could not be reached). Try again in a moment.";

const policyOutput = z.object({
  abstained: z.boolean(),
  message: z.string(),
  passages: z.array(
    z.object({
      document: z.string(),
      line: z.number(),
      similarity: z.number(),
      content: z.string(),
    }),
  ),
});

const productOutput = z.object({
  abstained: z.boolean(),
  message: z.string(),
  products: z.array(
    z.object({
      name: z.string(),
      category: z.string(),
      description: z.string(),
      similarity: z.number(),
    }),
  ),
});

const documentNameField = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,59}$/, "Use lowercase letters, digits and hyphens, 1 to 60 characters.")
  .describe("A short name for the document, for example discounts or returns. Lowercase, hyphens for spaces.");

function formatPolicyHits(hits: PolicyHit[]): string {
  return hits
    .map((h, i) => `[${i + 1}] ${h.document}, line ${h.line} (similarity ${h.similarity.toFixed(2)}): ${h.content}`)
    .join("\n");
}

function embedFailure(err: unknown): { content: { type: "text"; text: string }[]; isError: true; structuredContent: { abstained: true; message: string; passages: []; products: [] } } {
  console.error(JSON.stringify({ event: "embed_error", name: err instanceof Error ? err.name : "unknown" }));
  return {
    content: [{ type: "text" as const, text: EMBED_UNAVAILABLE }],
    isError: true,
    structuredContent: { abstained: true, message: EMBED_UNAVAILABLE, passages: [], products: [] },
  };
}

export function registerPolicyTools(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string }; AI?: unknown; EMBEDDER?: string; REQUEST_STATE_SECRET?: string },
  tenant: TenantContext,
): void {
  // --- search_sales_policy (read-only) ---
  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Search this company's sales policies (discounts, returns, credit terms) by meaning. Use it for any question about what the company's rules allow, for example: can a customer get a 15% discount, or how long does a return take. The search matches meaning, so the words need not match the policy's words. It returns up to three rules, each with its document, line number and similarity score. Cite the document and line for every rule you use in your answer, for example (discounts, line 3). If the result says the policies don't cover the question, say so plainly and do not answer from general knowledge.",
      inputSchema: {
        question: z.string().trim().min(3).max(500).describe("The question, in the rep's own words."),
      },
      outputSchema: policyOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      let embedder: Embedder;
      let vector: number[];
      try {
        embedder = embedderFor(env);
        [vector] = await embedder.embed([question]);
      } catch (err) {
        return embedFailure(err);
      }

      const result = await runQuery(env, tenant, (db) =>
        searchPolicyPassages(db, vector, embedder.model, embedder.minSimilarity),
      );
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: result.message }],
          isError: true,
          structuredContent: { abstained: true, message: result.message, passages: [] },
        };
      }

      const hits = result.value;
      if (hits.length === 0) {
        return {
          content: [{ type: "text" as const, text: POLICY_ABSTAIN_MESSAGE }],
          structuredContent: { abstained: true, message: POLICY_ABSTAIN_MESSAGE, passages: [] },
        };
      }
      return {
        content: [{ type: "text" as const, text: untrusted("policy rules from the company's documents", formatPolicyHits(hits)) }],
        structuredContent: { abstained: false, message: "", passages: hits },
      };
    },
  );

  // --- find_products (read-only) ---
  server.registerTool(
    "find_products",
    {
      description:
        "Find this company's products by meaning, from their descriptions. Use it when the rep describes what they need rather than naming a product, for example: something for a desk that is bright to read by. Returns up to five products with category, description and similarity score. Cite the product name you use. If the result says no product matches, say the catalog doesn't list it.",
      inputSchema: {
        question: z.string().trim().min(3).max(300).describe("What the rep needs, in their own words."),
      },
      outputSchema: productOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      let embedder: Embedder;
      let vector: number[];
      try {
        embedder = embedderFor(env);
        [vector] = await embedder.embed([question]);
      } catch (err) {
        return embedFailure(err);
      }

      const result = await runQuery(env, tenant, (db) =>
        searchProducts(db, vector, embedder.model, embedder.minSimilarity),
      );
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: result.message }],
          isError: true,
          structuredContent: { abstained: true, message: result.message, products: [] },
        };
      }

      const hits: ProductHit[] = result.value;
      if (hits.length === 0) {
        return {
          content: [{ type: "text" as const, text: PRODUCT_ABSTAIN_MESSAGE }],
          structuredContent: { abstained: true, message: PRODUCT_ABSTAIN_MESSAGE, products: [] },
        };
      }
      const text = untrusted(
        "product catalogue descriptions",
        hits.map((p, i) => `[${i + 1}] ${p.name} (${p.category}, similarity ${p.similarity.toFixed(2)}): ${p.description}`).join("\n"),
      );
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { abstained: false, message: "", products: hits },
      };
    },
  );

  // --- add_policy_document (admin only, writes) ---
  server.registerTool(
    "add_policy_document",
    {
      description:
        "Add or replace one policy document for this company (admins and owners only). Give the document a short name and its full text with one numbered rule per line, for example: 1. Discounts up to 10%. The server splits the text into one passage per rule, embeds each passage, and replaces the previous version of a document with the same name in one step. Members cannot use this tool.",
      inputSchema: {
        name: documentNameField,
        text: z
          .string()
          .min(1)
          .max(
            MAX_DOCUMENT_CHARS,
            `This document is too large. The limit is ${MAX_DOCUMENT_CHARS} characters. Split it into smaller documents, one topic each.`,
          )
          .describe("The document text. One numbered rule per line; headings and blank lines separate rules."),
        ...confirmationShape,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name, text, confirmation, confirmationState }, ctx) => {
      const denied = requireAdmin("adding a policy document", tenant);
      if (denied) return denied;
      const limited = await writeLimitRefusal(env, tenant);
      if (limited) return limited;

      const split = splitRules(text);
      if (!split.ok) {
        return { content: [{ type: "text" as const, text: split.message }], isError: true };
      }

      let embedder: Embedder;
      let vectors: number[][];
      try {
        embedder = embedderFor(env);
        vectors = await embedder.embed(split.passages.map((p) => p.content));
      } catch (err) {
        return embedFailure(err);
      }

      // Replacing a document deletes the previous version, so the person types
      // the document's own name; the full text is bound into the sealed state.
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "add_policy_document",
        args: { name, text },
        word: name,
        action: `This replaces the policy document "${name}" with the text you provided (${split.passages.length} rule(s)). The previous version is deleted.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;

      const routed = scopeFor(env, tenant);
      if (!routed.ok) {
        return { content: [{ type: "text" as const, text: scopeErrorText(routed.reason) }], isError: true };
      }
      let replaced: boolean;
      try {
        ({ replaced } = await forTenant(routed.scope, (db) =>
          replacePolicyDocument(db, tenant.orgId, name, split.passages, vectors, embedder.model),
        ));
      } catch (err) {
        console.error(JSON.stringify({ event: "policy_write_error", name: err instanceof Error ? err.name : "unknown" }));
        return {
          content: [{ type: "text" as const, text: "The document could not be saved right now. Nothing was changed. Try again in a moment." }],
          isError: true,
        };
      }

      const count = split.passages.length;
      const summary = `Saved "${name}" with ${count} rule${count === 1 ? "" : "s"}${replaced ? " (replaced the previous version)" : ""}.`;
      return {
        content: [{ type: "text" as const, text: summary }],
        structuredContent: { document: name, passages: count, replaced },
      };
    },
  );
}
