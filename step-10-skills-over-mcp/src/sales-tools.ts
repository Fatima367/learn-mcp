// src/sales-tools.ts
//
// Three read-only MCP tools for the sales data:
//   describe_schema          the structure of the sales tables (no rows)
//   answer_business_question one of ten named questions, for the caller's company
//   compare_designs          one question on the flat spreadsheet and on the
//                            normalized tables, with the differences and anomalies
//
// The model never writes SQL. It picks a question ID from a fixed list, and
// the text of each query lives in sales-queries.ts. The company comes from the
// verified token (TenantContext), never from a tool argument.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant, scopeFor, dbErrorFields, type ScopeResult } from "./db";
import {
  QUESTION_IDS,
  QUESTIONS,
  answerQuestion,
  compareDesigns,
  describeSchema,
  type AnswerRow,
  type Queryable,
} from "./sales-queries";
import type { TenantContext } from "./tenant";

const questionField = z
  .enum(QUESTION_IDS)
  .describe(
    "The question to answer. Valid values: " +
      QUESTION_IDS.map((id) => `${id} (${QUESTIONS[id].title.toLowerCase()})`).join("; ") +
      ".",
  );

const rowSchema = z.object({ key: z.string(), value: z.number() });

const describeOutput = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
      constraints: z.array(z.object({ name: z.string(), definition: z.string() })),
    }),
  ),
});

const answerOutput = z.object({
  question: z.enum(QUESTION_IDS),
  title: z.string(),
  keyLabel: z.string(),
  valueLabel: z.string(),
  rows: z.array(rowSchema),
  truncated: z.boolean(),
});

const compareOutput = z.object({
  question: z.enum(QUESTION_IDS),
  title: z.string(),
  valueLabel: z.string(),
  flatGroups: z.number(),
  normalizedGroups: z.number(),
  flatTotal: z.number(),
  normalizedTotal: z.number(),
  onlyInFlat: z.array(rowSchema),
  onlyInNormalized: z.array(rowSchema),
  differentValues: z.array(z.object({ key: z.string(), flat: z.number(), normalized: z.number() })),
  anomalies: z.array(z.object({ label: z.string(), count: z.number(), note: z.string() })),
});

const NOT_CONFIGURED = "The sales database is not configured. Ask the server owner to bind Hyperdrive.";
const TENANT_DB_NOT_CONFIGURED =
  "This company's own database is not configured on this server. Ask the server owner to check the tenant's Hyperdrive binding.";
const UNAVAILABLE = "The sales database could not be reached right now. Try again in a moment.";

// What to tell the model when the tenant router could not pick a connection.
// Shared and enterprise companies get different advice, but no tool ever
// learns which of the two it is serving.
export function scopeErrorText(reason: Extract<ScopeResult, { ok: false }>["reason"]): string {
  return reason === "shared_config_missing" ? NOT_CONFIGURED : TENANT_DB_NOT_CONFIGURED;
}

// Runs one tool's database work for the caller's company: the router picks the
// database (shared or dedicated) and forTenant sets the company on it.
// Returns a message the model can show the rep. The real error is logged as a
// code, constraint and table only, never its text, which can hold row values.
export async function runQuery<T>(
  env: { HYPERDRIVE?: { connectionString: string } },
  tenant: TenantContext,
  job: (db: Queryable) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  const routed = scopeFor(env, tenant);
  if (!routed.ok) return { ok: false, message: scopeErrorText(routed.reason) };
  try {
    return { ok: true, value: await forTenant(routed.scope, job) };
  } catch (err) {
    console.error(JSON.stringify({ event: "sales_query_error", ...dbErrorFields(err) }));
    return { ok: false, message: UNAVAILABLE };
  }
}

function formatRows(rows: AnswerRow[], keyLabel: string, valueLabel: string): string {
  if (rows.length === 0) return "No data for this question.";
  const lines = rows.map((r) => `- ${r.key}: ${r.value.toFixed(2)}`);
  return `${keyLabel} | ${valueLabel}\n${lines.join("\n")}`;
}

export function registerSalesTools(
  server: McpServer,
  env: { HYPERDRIVE?: { connectionString: string } },
  tenant: TenantContext,
): void {
  // --- describe_schema (tool, read-only, no company data) ---
  server.registerTool(
    "describe_schema",
    {
      description:
        "Describe how the sales database is organized: each table, its columns and types, which columns are required, and the primary keys, foreign keys, unique rules and checks. Use this when the rep asks how the data fits together, for example: what tables do we have, how are orders linked to customers, or what does a product row contain. It returns structure only, never sales rows, so call it before answering a question about the design.",
      inputSchema: {},
      outputSchema: describeOutput,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const result = await runQuery(env, tenant, (db) => describeSchema(db));
      if (!result.ok) {
        return { content: [{ type: "text" as const, text: result.message }], isError: true, structuredContent: { tables: [] } };
      }
      const text = result.value
        .map((t) => {
          const cols = t.columns.map((c) => `  ${c.name} ${c.type}${c.nullable ? "" : " (required)"}`).join("\n");
          const cons = t.constraints.map((c) => `  ${c.definition}`).join("\n");
          return `${t.name}\n${cols}${cons ? "\n  Rules:\n" + cons : ""}`;
        })
        .join("\n\n");
      return {
        content: [{ type: "text" as const, text: text || "No sales tables found." }],
        structuredContent: { tables: result.value },
      };
    },
  );

  // --- answer_business_question (tool, read-only, scoped to the company) ---
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer one named business question from this company's sales data. Use it for questions about revenue, products, customers, orders, cities and units, for example: which month had the most revenue, who bought the most, which product sells the most units, or how many orders went to Lahore. Choose the question ID that fits best. Each ID runs a fixed query, so this tool cannot run anything else. For questions about why two numbers disagree or about the old spreadsheet, use compare_designs instead.",
      inputSchema: {
        question: questionField,
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe("How many rows to return, from 1 to 50. Defaults to 10."),
      },
      outputSchema: answerOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ question, limit }) => {
      const def = QUESTIONS[question];
      const result = await runQuery(env, tenant, (db) => answerQuestion(db, tenant.orgId, question, limit));
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: result.message }],
          isError: true,
          structuredContent: { question, title: def.title, keyLabel: def.keyLabel, valueLabel: def.valueLabel, rows: [], truncated: false },
        };
      }
      const { rows, truncated } = result.value;
      const note = truncated ? "\n(More rows exist. Ask for a higher limit, up to 50, to see them.)" : "";
      return {
        content: [{ type: "text" as const, text: `${def.title}\n${formatRows(rows, def.keyLabel, def.valueLabel)}${note}` }],
        structuredContent: { question, title: def.title, keyLabel: def.keyLabel, valueLabel: def.valueLabel, rows, truncated },
      };
    },
  );

  // --- compare_designs (tool, read-only) ---
  server.registerTool(
    "compare_designs",
    {
      description:
        "Run one named question on both the old flat spreadsheet and the normalized company tables, then report where the two answers differ and which anomalies the spreadsheet has. Use it when the rep asks why two numbers disagree, why the old spreadsheet gave a customer two cities, or what normalizing the data changed. The spreadsheet holds shared demo data, not this company's data, so only the normalized side is scoped to the company. This tool only reads data.",
      inputSchema: { question: questionField },
      outputSchema: compareOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      const result = await runQuery(env, tenant, (db) => compareDesigns(db, tenant.orgId, question));
      if (!result.ok) {
        return { content: [{ type: "text" as const, text: result.message }], isError: true, structuredContent: undefined as never };
      }
      const c = result.value;
      const lines = [
        `${c.title}: flat spreadsheet ${c.flatGroups} groups (total ${c.flatTotal.toFixed(2)}), normalized ${c.normalizedGroups} groups (total ${c.normalizedTotal.toFixed(2)}).`,
      ];
      if (c.onlyInFlat.length) lines.push(`Only in the spreadsheet: ${c.onlyInFlat.map((r) => r.key).join("; ")}.`);
      if (c.onlyInNormalized.length) lines.push(`Only in the normalized tables: ${c.onlyInNormalized.map((r) => r.key).join("; ")}.`);
      for (const d of c.differentValues) {
        lines.push(`${d.key}: spreadsheet ${d.flat.toFixed(2)}, normalized ${d.normalized.toFixed(2)}.`);
      }
      if (!c.onlyInFlat.length && !c.onlyInNormalized.length && !c.differentValues.length) {
        lines.push("The two designs agree on this question.");
      }
      lines.push("Anomalies:");
      for (const a of c.anomalies) lines.push(`- ${a.label}: ${a.count}. ${a.note}`);
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: { ...c, question },
      };
    },
  );
}
