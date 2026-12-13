// src/stock-tools.ts
//
// The Stockroom tools. Every tool:
//   - has a title and an accurate annotation (read-only, or write, or destructive);
//   - takes business arguments only, never a company or user ID (the company comes from the token);
//   - checks its role first (src/guards.ts) and returns a clear 403 when the role is too low;
//   - runs its database work through forTenant (src/db.ts), so row-level security applies;
//   - maps a DomainError to a readable refusal, and any other error to a generic message,
//     so no SQL or other company's data reaches the model.
// Scopes are in src/security.ts (TOOL_SCOPES). Confirmation for cancellation uses the step-16 flow.

import "./zod-init";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";

// A tool with a screen goes through registerAppTool (it sets _meta.ui); a plain tool through registerTool.
function defineTool(server: McpServer, name: string, config: Record<string, unknown>, cb: (...args: never[]) => unknown): void {
  if ("_meta" in config) registerAppTool(server, name, config as never, cb as never);
  else server.registerTool(name, config as never, cb as never);
}
import { z } from "zod";
import { scopeFor, forTenant, scopeErrorText } from "./db";
import { requireManager } from "./guards";
import { requireConfirmation, confirmationShape } from "./confirm";
import { WIDGET_URIS } from "./widgets";
import { embed, type AiBinding } from "./embedder";
import { rankPassages, type Passage } from "./search-core";
import { parseCsv, headerProblem, importStockCounts } from "./imports-core";
import { DomainError, type Queryable } from "./stock-core";
import * as core from "./stock-core";
import type { TenantContext } from "./tenant";
import type { CompanyEnv } from "./company-tools";

export type StockEnv = CompanyEnv & {
  HYPERDRIVE?: { connectionString: string };
  EMBEDDER?: string;
  AI?: AiBinding;
};

const DEFAULT_LOCATION = "Main stockroom";
const REASONS = ["receipt", "sale", "adjustment", "transfer", "count"] as const;
const DOC_KINDS = ["supplier_terms", "return_policy", "product_sheet"] as const;
const UNAVAILABLE = "The business data could not be reached right now. Try again in a moment.";

type Result = { ok: true; value: unknown } | { ok: false; message: string };

/** Runs a business job for the caller's company, or says why it could not. */
async function business(env: StockEnv, tenant: TenantContext, job: (db: Queryable) => Promise<unknown>): Promise<Result> {
  const routed = scopeFor(env, tenant);
  if (!routed.ok) return { ok: false, message: scopeErrorText(routed.reason) };
  try {
    return { ok: true, value: await forTenant(routed.scope, job as never) };
  } catch (err) {
    if (err instanceof DomainError) return { ok: false, message: err.message };
    console.error(JSON.stringify({ event: "stock_tool_error", code: (err as { code?: string }).code ?? "unknown" }));
    return { ok: false, message: UNAVAILABLE };
  }
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function done(text: string, structured?: unknown) {
  return structured === undefined
    ? { content: [{ type: "text" as const, text }] }
    : { content: [{ type: "text" as const, text }], structuredContent: structured as Record<string, unknown> };
}

export function registerStockTools(server: McpServer, env: StockEnv, tenant: TenantContext): void {
  const needManager = (action: string) => requireManager(action, tenant);

  // ------------------------------------------------------------ products and stock
  defineTool(server, "list_products", {
    title: "List products",
    description: "List this company's products with on-hand quantity, reorder point and supplier. Use for 'what products do we have' or to find a SKU. Use get_stock_levels instead for a stock check or low-stock list. Not for changing anything.",
    inputSchema: { search: z.string().max(100).optional().describe("Part of a SKU or product name."), lowOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() },
    annotations: { readOnlyHint: true },
  }, async (args: { search?: string; lowOnly?: boolean; limit?: number }) => {
    const r = await business(env, tenant, (db) => core.listProducts(db, args));
    if (!r.ok) return fail(r.message);
    const rows = r.value as core.ProductRow[];
    return done(`${rows.length} product(s).`, { products: rows });
  });

  defineTool(server, "get_product", {
    title: "Get product",
    description: "Show one product by its ID: SKU, name, on hand, reorder rule and supplier. Use after list_products, when a single product's details are needed.",
    inputSchema: { productId: z.string().uuid().describe("Product ID from list_products.") },
    annotations: { readOnlyHint: true },
  }, async ({ productId }: { productId: string }) => {
    const r = await business(env, tenant, (db) => core.getProduct(db, productId));
    if (!r.ok) return fail(r.message);
    if (!r.value) return fail("That product was not found in this company.");
    return done(`${(r.value as core.ProductRow).sku}: ${(r.value as core.ProductRow).onHand} on hand.`, { product: r.value });
  });

  defineTool(server, "create_product", {
    title: "Create product",
    description: "Add a product to this company's catalog. Managers and owners only. Use when a new SKU must be set up before stock can be recorded. Not for changing an existing product's reorder rule (use update_reorder_rule).",
    inputSchema: {
      sku: z.string().min(1).max(64),
      name: z.string().min(1).max(200),
      unit: z.string().max(20).optional(),
      unitCost: z.number().min(0).max(1000000).optional(),
      supplierId: z.string().uuid().optional(),
      reorderPoint: z.number().int().min(0).optional(),
      reorderQty: z.number().int().min(0).optional(),
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  }, async (args: { sku: string; name: string; unit?: string; unitCost?: number; supplierId?: string; reorderPoint?: number; reorderQty?: number }) => {
    const denied = needManager("creating a product"); if (denied) return denied;
    const r = await business(env, tenant, (db) => core.createProduct(db, tenant.orgId, args));
    if (!r.ok) return fail(r.message);
    return done(`Created ${args.sku}.`, { productId: r.value });
  });

  defineTool(server, "update_reorder_rule", {
    _meta: { ui: { resourceUri: WIDGET_URIS.reorderForm } },
    title: "Update reorder rule",
    description: "Change a product's reorder point (the level that triggers a reorder) and reorder quantity. Managers and owners only. Use when someone asks to change when or how much to reorder. Opens the reorder form. Not for recording stock (use record_stock_movement).",
    inputSchema: {
      productId: z.string().uuid(),
      reorderPoint: z.number().int().min(0),
      reorderQty: z.number().int().min(0),
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async (args: { productId: string; reorderPoint: number; reorderQty: number }) => {
    const denied = needManager("changing a reorder rule"); if (denied) return denied;
    const r = await business(env, tenant, (db) => core.updateReorderRule(db, args.productId, args.reorderPoint, args.reorderQty));
    if (!r.ok) return fail(r.message);
    return done(`Reorder rule saved for ${(r.value as core.ProductRow).sku}.`, { product: r.value });
  });

  defineTool(server, "get_stock_levels", {
    _meta: { ui: { resourceUri: WIDGET_URIS.stockTable } },
    title: "Get stock levels",
    description: "Show what is on hand now for each product, with the reorder point and a low-stock flag. Use for 'what is low', 'what do we have', or 'stock check'. Opens the stock table. Use get_stock_kpis for totals across the business, and list_products for the catalog alone.",
    inputSchema: { lowOnly: z.boolean().optional().describe("True to show only products at or below their reorder point."), search: z.string().max(100).optional() },
    annotations: { readOnlyHint: true },
  }, async (args: { lowOnly?: boolean; search?: string }) => {
    const r = await business(env, tenant, (db) => core.listProducts(db, { lowOnly: args.lowOnly, search: args.search, limit: 200 }));
    if (!r.ok) return fail(r.message);
    const rows = r.value as core.ProductRow[];
    const low = rows.filter((p) => p.low).length;
    return done(`${rows.length} product(s), ${low} at or below the reorder point.`, { rows, lowOnly: Boolean(args.lowOnly) });
  });

  defineTool(server, "record_stock_movement", {
    title: "Record stock movement",
    description: "Record a change to stock for one product: a receipt, a sale, an adjustment, a transfer or a count. Use when someone says stock came in or went out. Give an idempotency key so a retry is not counted twice. Refuses a change that would take stock below zero. Not for a full stock count file (use import_stock_csv).",
    inputSchema: {
      productId: z.string().uuid(),
      qtyChange: z.number().int().refine((n) => n !== 0, "must not be zero").describe("Positive for stock in, negative for stock out."),
      reason: z.enum(REASONS),
      idempotencyKey: z.string().min(1).max(200).describe("A key you choose for this one change, e.g. the order or delivery number."),
      locationName: z.string().min(1).max(120).optional().describe(`Defaults to "${DEFAULT_LOCATION}".`),
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async (args: { productId: string; qtyChange: number; reason: (typeof REASONS)[number]; idempotencyKey: string; locationName?: string }) => {
    const r = await business(env, tenant, (db) => core.recordMovement(db, tenant.orgId, {
      productId: args.productId,
      locationName: args.locationName ?? DEFAULT_LOCATION,
      qtyChange: args.qtyChange,
      reason: args.reason,
      idempotencyKey: args.idempotencyKey,
    }, tenant.userId));
    if (!r.ok) return fail(r.message);
    const v = r.value as { status: string; onHand: number };
    return done(v.status === "recorded" ? `Recorded. ${v.onHand} on hand now.` : `Already recorded with this key. ${v.onHand} on hand.`, v);
  });

  defineTool(server, "get_stock_kpis", {
    _meta: { ui: { resourceUri: WIDGET_URIS.kpiDashboard } },
    title: "Stock key numbers",
    description: "Totals across the business: products, stock value, how many are low, open orders, orders awaiting approval and their value. Use for 'how are we doing', 'what is the stock worth', or 'how many orders are open'. Opens the KPI dashboard. Use get_stock_levels for the product-by-product view.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const r = await business(env, tenant, (db) => core.getStockKpis(db));
    if (!r.ok) return fail(r.message);
    const k = r.value as Awaited<ReturnType<typeof core.getStockKpis>>;
    return done(`${k.lowStockCount} low-stock product(s); stock value ${k.stockValue}; ${k.openOrders} open order(s), ${k.awaitingApproval} awaiting approval.`, k);
  });

  // ------------------------------------------------------------ suppliers
  defineTool(server, "list_suppliers", {
    title: "List suppliers",
    description: "List this company's suppliers with lead time. Use to find a supplier's name or ID before ordering. Not for a supplier's terms (use get_supplier, or search_documents for questions about terms).",
    inputSchema: { search: z.string().max(100).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ search }: { search?: string }) => {
    const r = await business(env, tenant, (db) => core.listSuppliers(db, search));
    if (!r.ok) return fail(r.message);
    return done(`${(r.value as unknown[]).length} supplier(s).`, { suppliers: r.value });
  });

  defineTool(server, "get_supplier", {
    title: "Get supplier",
    description: "Show one supplier: contact, lead time and the terms on file. Use after list_suppliers. For a question about specific terms, use search_documents, which cites the source.",
    inputSchema: { supplierId: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ supplierId }: { supplierId: string }) => {
    const r = await business(env, tenant, (db) => core.getSupplier(db, supplierId));
    if (!r.ok) return fail(r.message);
    if (!r.value) return fail("That supplier was not found in this company.");
    return done(`${(r.value as { name: string }).name}.`, { supplier: r.value });
  });

  // ------------------------------------------------------------ purchase orders
  defineTool(server, "create_purchase_order", {
    title: "Create purchase order",
    description: "Start a new draft purchase order to one supplier. Use when someone wants to order from a supplier. Add lines with add_purchase_order_line, then submit. Creates nothing sent to the supplier.",
    inputSchema: { supplierId: z.string().uuid() },
    annotations: { readOnlyHint: false, idempotentHint: false },
  }, async ({ supplierId }: { supplierId: string }) => {
    const r = await business(env, tenant, (db) => core.createPurchaseOrder(db, tenant.orgId, supplierId, tenant.userId));
    if (!r.ok) return fail(r.message);
    return done("Draft purchase order created.", { purchaseOrderId: r.value });
  });

  defineTool(server, "add_purchase_order_line", {
    title: "Add purchase order line",
    description: "Add or change one product line on a draft purchase order. Use after create_purchase_order. Refused once the order is submitted.",
    inputSchema: {
      purchaseOrderId: z.string().uuid(),
      productId: z.string().uuid(),
      qty: z.number().int().min(1).max(100000),
      unitCost: z.number().min(0).max(1000000).optional().describe("Leave out to use the product's cost."),
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async (args: { purchaseOrderId: string; productId: string; qty: number; unitCost?: number }) => {
    const r = await business(env, tenant, (db) => core.addPurchaseOrderLine(db, tenant.orgId, args.purchaseOrderId, { productId: args.productId, qty: args.qty, unitCost: args.unitCost }));
    if (!r.ok) return fail(r.message);
    return done("Line saved on the draft.");
  });

  defineTool(server, "list_purchase_orders", {
    title: "List purchase orders",
    description: "List recent purchase orders with status, supplier and date. Use for 'what orders are open' or 'what is waiting for approval' (status submitted). Opens nothing; use get_purchase_order for one order's card.",
    inputSchema: { status: z.enum(["draft", "submitted", "approved", "cancelled", "received"]).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ status }: { status?: string }) => {
    const r = await business(env, tenant, (db) => core.listPurchaseOrders(db, status));
    if (!r.ok) return fail(r.message);
    return done(`${(r.value as unknown[]).length} order(s).`, { orders: r.value });
  });

  defineTool(server, "get_purchase_order", {
    _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    title: "Get purchase order",
    description: "Show one purchase order as a card: supplier, status, each line and the total. Use for 'show order X' or after creating or approving an order. Opens the purchase-order card.",
    inputSchema: { purchaseOrderId: z.string().uuid() },
    annotations: { readOnlyHint: true },
  }, async ({ purchaseOrderId }: { purchaseOrderId: string }) => {
    const r = await business(env, tenant, (db) => core.getPurchaseOrder(db, purchaseOrderId));
    if (!r.ok) return fail(r.message);
    if (!r.value) return fail("That purchase order was not found in this company.");
    const po = r.value as core.PurchaseOrderRow;
    return done(`Order ${po.status}, ${po.lines.length} line(s), total ${po.total}.`, { po });
  });

  defineTool(server, "submit_purchase_order", {
    title: "Submit purchase order",
    description: "Send a draft purchase order for approval. Use when the draft is complete. A manager then approves it with approve_purchase_order. Refused for an empty order.",
    inputSchema: { purchaseOrderId: z.string().uuid() },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async ({ purchaseOrderId }: { purchaseOrderId: string }) => {
    const r = await business(env, tenant, (db) => core.submitPurchaseOrder(db, purchaseOrderId));
    if (!r.ok) return fail(r.message);
    return done("Submitted for approval.");
  });

  defineTool(server, "approve_purchase_order", {
    title: "Approve purchase order",
    description: "Approve a submitted purchase order. Managers and owners only, and never the person who created it. Use when a manager says to approve. Not for drafts (submit first).",
    inputSchema: { purchaseOrderId: z.string().uuid() },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async ({ purchaseOrderId }: { purchaseOrderId: string }) => {
    const denied = needManager("approving a purchase order"); if (denied) return denied;
    const r = await business(env, tenant, (db) => core.approvePurchaseOrder(db, purchaseOrderId, tenant.userId));
    if (!r.ok) return fail(r.message);
    return done("Approved.");
  });

  defineTool(server, "cancel_purchase_order", {
    title: "Cancel purchase order",
    description: "Cancel a draft, submitted or approved purchase order. Managers and owners only. Destructive: the person must type CANCEL to confirm first. Not for an order already received.",
    inputSchema: { purchaseOrderId: z.string().uuid(), ...confirmationShape },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  }, async (args: { purchaseOrderId: string; confirmation?: string; confirmationState?: string }, ctx: unknown) => {
    const denied = needManager("cancelling a purchase order"); if (denied) return denied;
    const gate = await requireConfirmation({
      env, tenant, tool: "cancel_purchase_order", args: { purchaseOrderId: args.purchaseOrderId },
      word: "CANCEL", action: "This cancels the purchase order. It cannot be reopened.",
      typed: args.confirmation, state: args.confirmationState, ctx: ctx as never,
    } as never);
    if (gate) return gate as never;
    const r = await business(env, tenant, (db) => core.cancelPurchaseOrder(db, args.purchaseOrderId));
    if (!r.ok) return fail(r.message);
    return done("Cancelled.");
  });

  // ------------------------------------------------------------ extras
  defineTool(server, "search_documents", {
    title: "Search documents",
    description: "Answer a question from this company's supplier terms, return rules and product sheets, citing the document and passage it came from. Use for questions about terms, returns or specifications. It abstains when no document matches well. Not for stock or order figures (use get_stock_levels or list_purchase_orders).",
    inputSchema: { question: z.string().min(3).max(500), limit: z.number().int().min(1).max(5).optional() },
    annotations: { readOnlyHint: true },
  }, async (args: { question: string; limit?: number }) => {
    const [qv] = await embed([args.question], env);
    const r = await business(env, tenant, async (db) => {
      const rows = await db.query(
        `select p.id, p.document_id, d.title, d.kind, p.position, p.text, p.embedding::text as embedding
         from passages p join documents d on d.id = p.document_id and d.org_id = p.org_id`,
        [],
      );
      const passages: Passage[] = rows.rows.map((x: any) => ({
        passageId: String(x.id), documentId: String(x.document_id), title: x.title, kind: x.kind,
        position: Number(x.position), text: x.text, embedding: JSON.parse(x.embedding),
      }));
      return rankPassages(qv, passages, { limit: args.limit });
    });
    if (!r.ok) return fail(r.message);
    const answer = r.value as ReturnType<typeof rankPassages>;
    if (!answer.answered) return done(answer.reason, { answered: false, reason: answer.reason });
    return done(`Found ${answer.hits.length} matching passage(s).`, { answered: true, citations: answer.hits });
  });

  defineTool(server, "add_document", {
    title: "Add supplier document",
    description: "Add a supplier-terms, return-policy or product-sheet document so staff can search it. Managers and owners only. The text is split into passages and indexed. Not for stock counts (use import_stock_csv).",
    inputSchema: {
      title: z.string().min(1).max(200),
      kind: z.enum(DOC_KINDS),
      supplierId: z.string().uuid().optional(),
      text: z.string().min(1).max(60000),
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  }, async (args: { title: string; kind: (typeof DOC_KINDS)[number]; supplierId?: string; text: string }) => {
    const denied = needManager("adding a document"); if (denied) return denied;
    const chunks = splitPassages(args.text);
    if (chunks.length === 0) return fail("The document has no text to index.");
    const vectors = await embed(chunks, env);
    const r = await business(env, tenant, async (db) => {
      const d = await db.query(
        "insert into documents (org_id, title, kind, supplier_id) values ($1, $2, $3, $4) returning id",
        [tenant.orgId, args.title, args.kind, args.supplierId ?? null],
      );
      for (let i = 0; i < chunks.length; i++) {
        await db.query(
          "insert into passages (org_id, document_id, position, text, embedding) values ($1, $2, $3, $4, $5::vector)",
          [tenant.orgId, d.rows[0].id, i, chunks[i], `[${vectors[i].join(",")}]`],
        );
      }
      return { documentId: String(d.rows[0].id), passages: chunks.length };
    });
    if (!r.ok) return fail(r.message);
    return done(`Indexed ${(r.value as { passages: number }).passages} passage(s).`, r.value);
  });

  defineTool(server, "import_stock_csv", {
    title: "Import stock count",
    description: "Apply a stock count from CSV text with the columns sku, location, counted, count_date (YYYY-MM-DD). Managers and owners only. Each row becomes an adjustment to the counted quantity; a file sent twice changes stock once. Up to 200 rows per call. Rows with formulas or unknown SKUs are reported, not applied.",
    inputSchema: { csv: z.string().min(1).max(60000).describe("The CSV text, with a header row.") },
    annotations: { readOnlyHint: false, idempotentHint: true },
  }, async ({ csv }: { csv: string }) => {
    const denied = needManager("importing a stock count"); if (denied) return denied;
    const { header, rows } = parseCsv(csv);
    const problem = headerProblem(header);
    if (problem) return fail(problem);
    const r = await business(env, tenant, (db) => importStockCounts(db, tenant.orgId, rows, header, tenant.userId));
    if (!r.ok) return fail(r.message);
    const s = r.value as Awaited<ReturnType<typeof importStockCounts>>;
    return done(`${s.applied} applied, ${s.alreadyApplied} already in stock, ${s.failed} failed.`, s);
  });

  // Fallback for the weekly review skill (step 10 pattern): the same steps as plain text.
  defineTool(server, "get_weekly_review", {
    title: "Weekly reorder review",
    description: "The weekly stock review as text: the low-stock lines with a proposed quantity from each product's reorder rule, and the steps to follow. Use for 'do the weekly stock check' when the client cannot load skills. Creates no orders: it proposes them.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const r = await business(env, tenant, (db) => core.lowStockProposals(db));
    if (!r.ok) return fail(r.message);
    const lines = r.value as Awaited<ReturnType<typeof core.lowStockProposals>>;
    const steps = [
      "1. Check the low-stock lines below against what is physically on the shelf.",
      "2. For each line, confirm the proposed quantity with the manager.",
      "3. Create one draft purchase order per supplier, add the lines, and submit each one.",
      "4. A manager approves each submitted order. Nobody approves an order they created.",
    ];
    const text = lines.length === 0
      ? "Nothing is at or below its reorder point. " + steps[0]
      : [`${lines.length} product(s) need reordering:`, ...lines.map((l) => `- ${l.sku} ${l.name}: on hand ${l.onHand}, reorder point ${l.reorderPoint}, propose ${l.proposedQty} from ${l.supplier ?? "no supplier set"}`), "", ...steps].join("\n");
    return done(text, { proposals: lines, steps });
  });
}

/** Splits document text into passages of about 600 characters, breaking on blank lines first. */
export function splitPassages(text: string, size = 600): string[] {
  const paras = text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    if ((cur + " " + p).trim().length > size && cur) { out.push(cur.trim()); cur = p; }
    else cur = (cur + " " + p).trim();
    while (cur.length > size * 2) { out.push(cur.slice(0, size)); cur = cur.slice(size); }
  }
  if (cur) out.push(cur.trim());
  return out.slice(0, 200);
}
