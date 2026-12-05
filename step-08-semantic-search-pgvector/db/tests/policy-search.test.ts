// db/tests/policy-search.test.ts
//
// Proves the search by meaning against a REAL Postgres, through the same
// connector role the Worker uses, with forced row-level security. Run with:
//   npm run test:policy-db
//
// Needs two connection strings in .dev.vars:
//   DATABASE_URL          the OWNER role (loads the fixtures, the same as npm run embed)
//   POLICY_CONNECTOR_URL  the app_connector role (what the Worker uses)
// Uses the test embedder, so no network is needed. Creates two throwaway
// companies and deletes their rows at the end.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { forTenant, type TenantScope } from "../../src/db";
import { testEmbedder, testVector } from "../../src/embedding";
import { replacePolicyDocument, searchPolicyPassages, searchProducts, toVectorLiteral } from "../../src/policy-queries";
import { splitRules } from "../../src/policy-split";

const ownerUrl = process.env.DATABASE_URL;
const connectorUrl = process.env.POLICY_CONNECTOR_URL;
if (!ownerUrl || !connectorUrl) {
  throw new Error("Set DATABASE_URL (owner) and POLICY_CONNECTOR_URL (app_connector) in .dev.vars.");
}

const run = Math.random().toString(36).slice(2, 8);
const ORG_A = `org-policy-a-${run}`;
const ORG_B = `org-policy-b-${run}`;
const MODEL = testEmbedder.model;

const A_DISCOUNTS = "# Discounts\n1. Reps may give up to 10% off list price on one order.\n2. Above 10% needs manager approval.";
const B_DISCOUNTS = "# Discounts\n1. Reps may give up to 15% off list price on one order.\n2. Zebrafish clause: a zebrafish discount needs director approval.";

const owner = (orgId: string): TenantScope => ({ orgId, connectionString: ownerUrl });
const connector = (orgId: string): TenantScope => ({ orgId, connectionString: connectorUrl });

async function loadDocument(orgId: string, name: string, text: string): Promise<void> {
  const split = splitRules(text);
  assert.equal(split.ok, true);
  if (!split.ok) return;
  const vectors = await testEmbedder.embed(split.passages.map((p) => p.content));
  await forTenant(owner(orgId), (db) => replacePolicyDocument(db, orgId, name, split.passages, vectors, MODEL));
}

async function seedProduct(orgId: string, name: string, description: string): Promise<void> {
  await forTenant(owner(orgId), async (db) => {
    const cat = await db.query("insert into sales.categories (org_id, name) values ($1, 'Test') on conflict (org_id, name) do update set name = excluded.name returning id", [orgId]);
    await db.query(
      `insert into sales.products (org_id, name, category_id, description, description_embedding, description_embedding_model)
       values ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, name, cat.rows[0].id, description, toVectorLiteral(testVector(description)), MODEL],
    );
  });
}

async function cleanUp(orgId: string): Promise<void> {
  await forTenant(owner(orgId), async (db) => {
    await db.query("delete from sales.policy_passages where org_id = $1", [orgId]);
    await db.query("delete from sales.policy_documents where org_id = $1", [orgId]);
    await db.query("delete from sales.products where org_id = $1", [orgId]);
    await db.query("delete from sales.categories where org_id = $1", [orgId]);
  });
}

describe("search by meaning: one company never sees another's passages", () => {
  before(async () => {
    await loadDocument(ORG_A, "discounts", A_DISCOUNTS);
    await loadDocument(ORG_B, "discounts", B_DISCOUNTS);
    await seedProduct(ORG_A, "Cold Box", "Insulated box that keeps vaccines cold on the road.");
    await seedProduct(ORG_B, "Warm Mug", "Ceramic mug that keeps coffee warm on the desk.");
  });

  after(async () => {
    await cleanUp(ORG_A);
    await cleanUp(ORG_B);
  });

  it("returns only the caller's passages, with document, line and similarity", async () => {
    const hits = await forTenant(connector(ORG_A), (db) =>
      searchPolicyPassages(db, testVector("Can a rep give a discount above 10%?"), MODEL, testEmbedder.minSimilarity),
    );
    assert.ok(hits.length > 0, "company A should find its own discount rule");
    assert.ok(hits.every((h) => h.document === "discounts"));
    assert.ok(hits.some((h) => h.line === 3 && h.content.includes("manager approval")));
    assert.ok(hits.every((h) => !h.content.includes("15%") && !h.content.includes("zebrafish")), "no company B text");
  });

  it("a word only company B's rules use returns nothing for company A", async () => {
    const hits = await forTenant(connector(ORG_A), (db) =>
      searchPolicyPassages(db, testVector("zebrafish clause"), MODEL, testEmbedder.minSimilarity),
    );
    assert.equal(hits.length, 0, "company A must abstain on company B's wording");
  });

  it("returns company B's own rule for the same question", async () => {
    const hits = await forTenant(connector(ORG_B), (db) =>
      searchPolicyPassages(db, testVector("Can a rep give a discount of 15%?"), MODEL, testEmbedder.minSimilarity),
    );
    assert.ok(hits.some((h) => h.content.includes("15%")), "company B gets its own 15% rule");
    assert.ok(hits.every((h) => !h.content.includes("10%")), "company B never gets A's 10% rule");
  });

  it("product search by meaning is scoped the same way", async () => {
    const forA = await forTenant(connector(ORG_A), (db) =>
      searchProducts(db, testVector("something that keeps vaccines cold"), MODEL, testEmbedder.minSimilarity),
    );
    assert.ok(forA.some((p) => p.name === "Cold Box"));
    const forB = await forTenant(connector(ORG_B), (db) =>
      searchProducts(db, testVector("something that keeps vaccines cold"), MODEL, testEmbedder.minSimilarity),
    );
    assert.ok(forB.every((p) => p.name !== "Cold Box"), "company B never sees company A's product");
  });

  it("replacing a document keeps one version: old passages are gone", async () => {
    await loadDocument(ORG_A, "discounts", "# Discounts\n1. Reps may give up to 5% off.");
    const count = await forTenant(connector(ORG_A), async (db) => {
      const r = await db.query("select count(*)::int as n from sales.policy_passages");
      return Number(r.rows[0].n);
    });
    assert.equal(count, 1, "the new version has one passage and the old ones are removed");
  });

  it("the connector sees nothing without a company set (fails closed)", async () => {
    const client = new pg.Client({ connectionString: connectorUrl });
    await client.connect();
    try {
      const r = await client.query("select count(*)::int as n from sales.policy_passages");
      assert.equal(Number(r.rows[0].n), 0);
    } finally {
      await client.end();
    }
  });

  it("the connector cannot write a passage for another company", async () => {
    const vector = toVectorLiteral(testVector("sneaky"));
    await assert.rejects(
      forTenant(connector(ORG_A), async (db) => {
        const doc = await db.query("select id from sales.policy_documents where org_id = $1 limit 1", [ORG_A]);
        await db.query(
          "insert into sales.policy_passages (org_id, document_id, line, content, embedding, embedding_model) values ($1, $2, 99, 'sneaky', $3::vector, $4)",
          [ORG_B, doc.rows[0].id, vector, MODEL],
        );
      }),
    );
  });
});
