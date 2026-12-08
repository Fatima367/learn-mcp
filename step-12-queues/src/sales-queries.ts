// src/sales-queries.ts
//
// The fixed queries behind the three sales tools. Nothing here accepts SQL
// from the model. The model picks one of the named question IDs, and the
// text of each query is fixed in this file.
//
// Scoping:
//   * Normalized queries (sales.*) take the company ID as $1 and filter every
//     table join on it. A company can only ever read its own rows.
//   * The flat queries read staging.flat_sales, which has no org_id column. It
//     holds only the demo spreadsheet, and nothing else is ever loaded into it.
//     Those queries are therefore shared demo data, not company data. This is
//     noted in NOTES.md and should be fixed before real company data reaches
//     staging.
//   * describe_schema reads catalog metadata only: table and column names,
//     types and constraints. No rows are read, so there is no company data to
//     scope.
//
// Each query is a plain SELECT. Nothing here writes data.

// Anything with a `query` method that matches pg.Client and PGlite. Keeping
// the query code independent of one driver is what lets it be tested locally.
export type Queryable = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

export const QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "category_revenue",
  "orders_per_month",
  "average_order_value",
  "customer_cities",
  "orders_by_city",
  "largest_orders",
  "units_by_product",
] as const;

export type QuestionId = (typeof QUESTION_IDS)[number];

export interface QuestionDef {
  title: string;
  description: string;
  keyLabel: string;
  valueLabel: string;
  // Fixed SQL. $1 is the company ID. Each query returns exactly two columns:
  // key (text) and value (numeric).
  normalized: string;
  // Fixed SQL on the flat spreadsheet. Takes no parameters.
  flat: string;
}

// Joins used by every normalized query. Always filtered on the company.
export const NORM_FROM = `
  from sales.order_items oi
  join sales.orders o     on o.org_id = oi.org_id and o.id = oi.order_id
  join sales.products p   on p.org_id = oi.org_id and p.id = oi.product_id
  join sales.customers c  on c.org_id = o.org_id and c.id = o.customer_id
  join sales.categories cat on cat.org_id = p.org_id and cat.id = p.category_id
  where oi.org_id = $1`;

const FLAT_FROM = `from staging.flat_sales f`;

export const QUESTIONS: Record<QuestionId, QuestionDef> = {
  monthly_revenue: {
    title: "Revenue per month",
    description: "Total revenue for each calendar month. Use for questions about revenue over time, such as which month was best.",
    keyLabel: "month",
    valueLabel: "revenue",
    normalized: `select to_char(o.order_date, 'YYYY-MM') as key,
      sum(oi.unit_price * oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 1`,
    flat: `select to_char(f.order_date, 'YYYY-MM') as key,
      sum(f.unit_price * f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 1`,
  },
  top_products: {
    title: "Revenue per product",
    description: "Total revenue for each product, highest first. Use for questions about which products sell the most money.",
    keyLabel: "product",
    valueLabel: "revenue",
    normalized: `select p.name as key,
      sum(oi.unit_price * oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.product_name as key,
      sum(f.unit_price * f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  top_customers: {
    title: "Revenue per customer",
    description: "Total spend for each customer, highest first. Use for questions such as who bought the most last month or who the biggest customers are.",
    keyLabel: "customer email",
    valueLabel: "spend",
    normalized: `select c.email as key,
      sum(oi.unit_price * oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.customer_email as key,
      sum(f.unit_price * f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  category_revenue: {
    title: "Revenue per category",
    description: "Total revenue for each product category. Use for questions about which kinds of product earn the most.",
    keyLabel: "category",
    valueLabel: "revenue",
    normalized: `select cat.name as key,
      sum(oi.unit_price * oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.category as key,
      sum(f.unit_price * f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  orders_per_month: {
    title: "Orders per month",
    description: "Number of orders placed in each calendar month. Use for questions about how many orders came in, and when.",
    keyLabel: "month",
    valueLabel: "orders",
    normalized: `select to_char(o.order_date, 'YYYY-MM') as key,
      count(distinct o.order_number)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 1`,
    flat: `select to_char(f.order_date, 'YYYY-MM') as key,
      count(distinct f.order_id)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 1`,
  },
  average_order_value: {
    title: "Average order value",
    description: "The average amount spent per order, across all orders. Use for questions about typical order size.",
    keyLabel: "scope",
    valueLabel: "average order value",
    normalized: `select 'all orders' as key,
      (sum(oi.unit_price * oi.quantity) / count(distinct o.order_number))::numeric(14,2) as value
      ${NORM_FROM}`,
    flat: `select 'all orders' as key,
      (sum(f.unit_price * f.quantity) / count(distinct f.order_id))::numeric(14,2) as value
      ${FLAT_FROM}`,
  },
  customer_cities: {
    title: "Cities per customer",
    description: "How many different cities each customer has been delivered to. Use for questions about whether a customer moved or has more than one address.",
    keyLabel: "customer email",
    valueLabel: "cities",
    normalized: `select c.email as key,
      count(distinct o.city_at_order)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.customer_email as key,
      count(distinct f.customer_city)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  orders_by_city: {
    title: "Orders per delivery city",
    description: "Number of orders delivered to each city. Use for questions about where orders go, or which city is the busiest.",
    keyLabel: "city",
    valueLabel: "orders",
    normalized: `select o.city_at_order as key,
      count(distinct o.order_number)::numeric(14,2) as value
      from sales.orders o
      where o.org_id = $1
      group by 1 order by 2 desc, 1`,
    flat: `select f.customer_city as key,
      count(distinct f.order_id)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  largest_orders: {
    title: "Largest orders",
    description: "Orders ranked by total value, highest first. Use for questions about the biggest single orders.",
    keyLabel: "order number",
    valueLabel: "order total",
    normalized: `select o.order_number as key,
      sum(oi.unit_price * oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.order_id as key,
      sum(f.unit_price * f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
  units_by_product: {
    title: "Units sold per product",
    description: "Total quantity sold for each product. Use for questions about which products sell the most units, not the most money.",
    keyLabel: "product",
    valueLabel: "units",
    normalized: `select p.name as key,
      sum(oi.quantity)::numeric(14,2) as value
      ${NORM_FROM} group by 1 order by 2 desc, 1`,
    flat: `select f.product_name as key,
      sum(f.quantity)::numeric(14,2) as value
      ${FLAT_FROM} group by 1 order by 2 desc, 1`,
  },
};

export interface SchemaTable {
  name: string;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { name: string; definition: string }[];
}

// Structure only: table and column names, types, and constraints. No rows.
export async function describeSchema(db: Queryable): Promise<SchemaTable[]> {
  const columns = await db.query(`
    select c.relname as table_name, a.attname as column_name,
           format_type(a.atttypid, a.atttypmod) as data_type,
           not a.attnotnull as nullable
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'sales' and c.relkind = 'r'
      and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`);

  const constraints = await db.query(`
    select c.relname as table_name, k.conname as constraint_name,
           pg_get_constraintdef(k.oid) as definition
    from pg_constraint k
    join pg_class c on c.oid = k.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'sales'
    order by c.relname, k.conname`);

  const tables = new Map<string, SchemaTable>();
  const tableFor = (name: string): SchemaTable => {
    let t = tables.get(name);
    if (!t) {
      t = { name, columns: [], constraints: [] };
      tables.set(name, t);
    }
    return t;
  };
  for (const r of columns.rows) {
    tableFor(String(r.table_name)).columns.push({
      name: String(r.column_name),
      type: String(r.data_type),
      nullable: Boolean(r.nullable),
    });
  }
  for (const r of constraints.rows) {
    tableFor(String(r.table_name)).constraints.push({
      name: String(r.constraint_name),
      definition: String(r.definition),
    });
  }
  return [...tables.values()];
}

export interface AnswerRow {
  key: string;
  value: number;
}

// Runs one named question for one company and returns at most `limit` rows.
export async function answerQuestion(
  db: Queryable,
  orgId: string,
  id: QuestionId,
  limit: number,
): Promise<{ rows: AnswerRow[]; truncated: boolean }> {
  const def = QUESTIONS[id];
  const result = await db.query(def.normalized, [orgId]);
  const all = result.rows.map(toAnswerRow);
  return { rows: all.slice(0, limit), truncated: all.length > limit };
}

function toAnswerRow(r: Record<string, unknown>): AnswerRow {
  return { key: String(r.key), value: Number(r.value) };
}

export interface Comparison {
  question: QuestionId;
  title: string;
  valueLabel: string;
  flatGroups: number;
  normalizedGroups: number;
  flatTotal: number;
  normalizedTotal: number;
  onlyInFlat: AnswerRow[];
  onlyInNormalized: AnswerRow[];
  differentValues: { key: string; flat: number; normalized: number }[];
  anomalies: { label: string; count: number; note: string }[];
}

// Runs one question on both designs and reports where they disagree. The
// flat side is shared demo data; the normalized side is this company only.
export async function compareDesigns(
  db: Queryable,
  orgId: string,
  id: QuestionId,
): Promise<Comparison> {
  const def = QUESTIONS[id];
  const flat = (await db.query(def.flat)).rows.map(toAnswerRow);
  const normalized = (await db.query(def.normalized, [orgId])).rows.map(toAnswerRow);

  const flatMap = new Map(flat.map((r) => [r.key, r.value]));
  const normMap = new Map(normalized.map((r) => [r.key, r.value]));

  const onlyInFlat = flat.filter((r) => !normMap.has(r.key));
  const onlyInNormalized = normalized.filter((r) => !flatMap.has(r.key));
  const differentValues = [...flatMap.entries()]
    .filter(([k, v]) => normMap.has(k) && Math.abs((normMap.get(k) ?? 0) - v) > 0.005)
    .map(([k, v]) => ({ key: k, flat: v, normalized: normMap.get(k) ?? 0 }));

  // Anomaly counts. Flat counts describe the spreadsheet. Normalized counts
  // check that the company tables hold no multi-value names.
  const flatMultiCells = await db.query(
    `select count(*)::int as n from staging.flat_sales where product_name like '%; %'`,
  );
  const flatMultiCity = await db.query(
    `select count(*)::int as n from (
       select customer_email from staging.flat_sales
       group by 1 having count(distinct customer_city) > 1) x`,
  );
  const flatRepeatLines = await db.query(
    `select count(*)::int as n from (
       select order_id, product_name from staging.flat_sales
       where product_name not like '%; %'
       group by 1, 2 having count(*) > 1) x`,
  );
  const normMultiValue = await db.query(
    `select (
       (select count(*) from sales.products where org_id = $1 and name like '%; %') +
       (select count(*) from sales.categories where org_id = $1 and name like '%; %') +
       (select count(*) from sales.customers where org_id = $1 and name like '%; %')
     )::int as n`,
    [orgId],
  );

  return {
    question: id,
    title: def.title,
    valueLabel: def.valueLabel,
    flatGroups: flat.length,
    normalizedGroups: normalized.length,
    flatTotal: sum(flat),
    normalizedTotal: sum(normalized),
    onlyInFlat,
    onlyInNormalized,
    differentValues,
    anomalies: [
      {
        label: "Cells with several products in one",
        count: Number(flatMultiCells.rows[0]?.n ?? 0),
        note: "Spreadsheet only. The normalized tables cannot hold these.",
      },
      {
        label: "Customers recorded in more than one city",
        count: Number(flatMultiCity.rows[0]?.n ?? 0),
        note: "Spreadsheet only. Each customer has one city in the customer table; past cities are kept per order.",
      },
      {
        label: "Products repeated on several lines of one order",
        count: Number(flatRepeatLines.rows[0]?.n ?? 0),
        note: "Spreadsheet only. Normalized lines are numbered, so repeats are kept as separate lines.",
      },
      {
        label: "Multi-value names in this company's tables",
        count: Number(normMultiValue.rows[0]?.n ?? 0),
        note: "Normalized only. Should be 0.",
      },
    ],
  };
}

function sum(rows: AnswerRow[]): number {
  return rows.reduce((total, r) => total + r.value, 0);
}
