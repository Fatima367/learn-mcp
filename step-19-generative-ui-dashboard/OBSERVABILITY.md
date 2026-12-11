# Observability: where to look when something breaks

Step 19 makes every tool call leave a trace you can find. This page says what is
logged, where to look in the Cloudflare dashboard, and what is still missing.

## What is logged

One JSON line per tool call, written by `auditToolCall` in `src/security.ts`:

```json
{"event":"audit_tool_call","at":"2026-12-10T08:44:00.922Z","requestId":"3f2b…","orgId":"org-a","userId":"ana-user","tool":"create_note","outcome":"ok","durationMs":12}
```

| Field | Meaning |
|---|---|
| `event` | Always `audit_tool_call`. Filter on it. |
| `at` | When the call finished (ISO time). |
| `requestId` | One random id per tool call. Use it to match the log line to its trace. |
| `orgId`, `userId` | Which company and user. Ids only, never names or emails. |
| `tool` | The tool name, for example `list_orders`. |
| `outcome` | `ok`, `refused` (the tool said no, e.g. not an admin), or `error` (it threw). |
| `durationMs` | How long the tool ran. |
| `code`, `errorType` | Present on `error` only: the error's class name (for example `TypeError`). Never the message, which can carry row values. |

**Never logged:** tool arguments (they hold names and amounts), note bodies,
tokens, secrets, or database error messages. A test proves the note body does
not reach the logs (`test/security.test.ts`).

## Where to look

Open the Cloudflare dashboard, go to **Workers & Pages**, pick
`learn-mcp-step-19`, then the **Observability** tab.

- **Logs.** Search `event = audit_tool_call` to see every tool call. Filter by
  `outcome = error` to see what broke, or by `userId` to follow one person.
- **Traces.** Each request is a trace. Open one to see the tool, then the calls
  under it (database, queue, workflow). Use `requestId` from a log line to find
  its trace.
- **Metrics.** Requests, errors and CPU time per hour. A jump in errors here is
  the first sign of a bad deploy.

## Symptoms, and the first place to look

| Symptom | Look at |
|---|---|
| A tool returns an error to the user | Logs, `outcome = error`, then its `tool` and `code`. |
| A user says "I can't see my data" | Logs for `outcome = refused` with their `userId`. |
| Requests slow down | Metrics (CPU and duration), then the slow trace. |
| An order import stalls | Queue backlog on `learn-mcp-step-19-order-imports` and its `-dlq`. |
| A report never finishes | The Workflow run for that report, then the trace. |
| Webhooks did not arrive | The events outbox (`sales.outbox`, `published_at` is null) and the cron sweep. |

## Configuration

`wrangler.jsonc` turns Workers Logs and traces on, with sampling at 100% because
this is a course server with little traffic. Lower `head_sampling_rate` before
you run a real client. `persist: true` keeps logs and traces in the dashboard.

## What is not done yet (honest gaps)

- **Custom spans around the database, queue and workflow calls are not added.**
  The span API is on `ctx.tracing` (`ExecutionContext`), which the tool
  callbacks do not receive today. Adding spans means threading the context into
  `withDb`, the queue handler and the workflow steps. That is a code change
  across several files and needs a decision (see TESTING.md, "Open items").
- A call that fails **before** the tool runs (for example, a bad argument that
  the SDK rejects) produces no audit line, because the wrapper only sees calls
  that reach the tool.
- Logs are per call. There is no per-company dashboard yet.
