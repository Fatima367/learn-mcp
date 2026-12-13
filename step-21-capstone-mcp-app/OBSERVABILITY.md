# Observability: Stockroom Inventory

Every tool call writes one structured log line (`audit_tool_call`, from `src/security.ts`). It holds the tool name, the company and user IDs, the outcome (ok, refused or error), the duration, and a request ID. It never holds tool arguments, document text, stock quantities or secrets.

Workers Logs and traces are enabled in `wrangler.jsonc` for every environment (`observability` block).

## Where to look

Cloudflare dashboard, Workers & Pages, the Worker, then Observability.

| Question | Search |
|---|---|
| Which tools fail? | `event = audit_tool_call` and `outcome = error`, grouped by `tool` |
| Who is being refused? | `outcome = refused`, grouped by `userId` (a repeated refusal may mean a role problem) |
| Is the database slow? | Traces: the database span of a slow tool call |
| Is search answering? | `tool = search_documents`, outcome, and how often it returned an abstain (not logged as an error) |

## Gaps

- Custom spans around the database and queue calls are not added in this version.
- A call refused before the tool runs by the schema does not write an audit line.
