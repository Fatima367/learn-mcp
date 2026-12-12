// src/server.ts
//
// Builds a fresh MCP server for every request. Nothing about a request is
// kept in module scope, so each copy of the Worker can answer any request.
//
// Who is calling: every tool works inside a TenantContext (user + company +
// role + tier) resolved from the verified token and passed into this server
// once per request. The user ID and company are never tool arguments, so one
// caller cannot ask for another caller's data.
//
// Storage: one KV key per note, with the company and user prefixed so that
// company and user come first so listing by prefix returns only the caller's
// own notes. Two creates at the same time can never overwrite each other's
// entry (there is no shared index key to clobber). KV is eventually
// consistent, which is fine for sales-rep notes.
//
// Primitives:
//   Tools   (model-controlled): notes (list, get, create, delete), the company
//                               tools (list_my_companies, get/update settings,
//                               invite/remove member — the last four are
//                               admin-only where noted in src/company-tools.ts),
//                               list_company_members (owner/admin only), and
//                               the sales and order tools
//   Resources (app/user-controlled): note://{id} — one resource per note
//   Prompts   (user-controlled): summarize_notes — one ready-made summary task

// Must be first: forces zod to initialise before the MCP SDK reads it.
import "./zod-init";
import { McpServer, ResourceTemplate, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuthEnv } from "./auth";
import { requireAdmin } from "./guards";
import { ROLES, tenantKey, type Role, type TenantContext } from "./tenant";
import { installAudit, installScopeGuards } from "./security";
import { requireConfirmation, confirmationShape, confirmationOutputShape } from "./confirm";
import { untrusted } from "./untrusted";
import { registerCompanyTools } from "./company-tools";
import { registerSalesTools } from "./sales-tools";
import { registerDashboardTools } from "./dashboard-tools";
import { registerBillingTools } from "./billing-tools";
import { planGate } from "./billing-gate";
import { registerOrderTools } from "./order-tools";
import { registerPolicyTools } from "./policy-tools";
import { registerOrderFormTool } from "./order-form-tool";
import { registerWidgetResources } from "./widgets";
import { registerPlaybookTools } from "./playbook-tools";
import { attachSkills } from "./skill-sources";
import { registerDraftTools } from "./draft-tools";
import { registerOrderImportTools } from "./order-import-tools";
import { registerReportTools } from "./report-tools";
import { registerEventTools } from "./events-tools";
import { registerReportTaskHandlers, TASKS_EXTENSION } from "./report-tasks";

// Every binding a request needs: KV for notes and the settings cache, D1 for
// auth data, Hyperdrive for Neon, and the Better Auth values the company tools
// build their organization adapter from.
export type Env = {
  NOTES: KVNamespace;
  DB: D1Database;
  /** "0" turns the plan gate off. Only the test config sets it; deployed configs set "1". */
  BILLING_ENFORCED?: string;
  USAGE_COUNTER?: DurableObjectNamespace<import("./usage-counter").UsageCounter>;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  LISTING_MODE?: string;
  // Hyperdrive in front of Neon, as the connector role (no BYPASSRLS).
  HYPERDRIVE?: { connectionString: string };
  // Workers AI, for the embeddings model (bge-m3) behind search by meaning.
  AI?: unknown;
  // "test" selects the deterministic test embedder (tests and CI only).
  EMBEDDER?: string;
  /**
   * HMAC key for the sealed confirmation state (step 16). Set as a Worker secret
   * in production and in .dev.vars locally; never in wrangler.jsonc.
   */
  REQUEST_STATE_SECRET?: string;
} & AuthEnv;

const TAG_VALUES = [
  "follow-up",
  "pricing",
  "meeting",
  "competitor",
  "action-item",
  "general",
] as const;

type Tag = (typeof TAG_VALUES)[number];

interface Note {
  id: string;
  title: string;
  body: string;
  tags: Tag[];
  createdAt: string;
}

const NOTE_ID = z
  .string()
  .min(1)
  .max(64)
  // Note IDs are appended to a KV key, so keep them to a safe character set.
  // create_note only ever issues UUIDs, which match this.
  .regex(/^[A-Za-z0-9_-]+$/, "Note IDs contain only letters, digits, hyphens and underscores.");

const noteOutputSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.enum(TAG_VALUES)),
  createdAt: z.string(),
});

const listOutputSchema = z.object({
  notes: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      createdAt: z.string(),
    }),
  ),
});

const deleteOutputSchema = z.object({
  deleted: z
    .object({
      id: z.string(),
      title: z.string(),
    })
    .optional(),
  ...confirmationOutputShape,
});

const membersOutputSchema = z.object({
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(ROLES),
    }),
  ),
});

// Every note key starts with the company and the user, so a prefix list can
// only ever return the caller's own notes. Built by tenantKey(), the one
// helper every later KV use (settings cache, ...) must also go through.
function notePrefix(tenant: TenantContext): string {
  return tenantKey(tenant, "user", tenant.userId, "note") + ":";
}

function noteKey(tenant: TenantContext, id: string): string {
  return notePrefix(tenant) + id;
}

async function readNote(env: Env, tenant: TenantContext, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(tenant, id), "json");
}

async function writeNote(env: Env, tenant: TenantContext, note: Note): Promise<void> {
  await env.NOTES.put(noteKey(tenant, note.id), JSON.stringify(note));
}

// Reads the caller's notes by listing keys under their own prefix, then sorts
// newest first. KV list returns pages, so keep following the cursor.
async function listAllNotes(env: Env, tenant: TenantContext): Promise<Note[]> {
  const prefix = notePrefix(tenant);
  const notes: Note[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ prefix, cursor });
    const values = await Promise.all(
      page.keys.map((k) => env.NOTES.get<Note>(k.name, "json")),
    );
    for (const note of values) {
      if (note) notes.push(note);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function newNote(title: string, body: string, tags: Tag[]): Note {
  return {
    id: crypto.randomUUID(),
    title,
    body,
    tags,
    createdAt: new Date().toISOString(),
  };
}

// Called on EVERY request. Keep nothing at module level.
export function createServer(env: Env, tenant: TenantContext, authInfo?: AuthInfo): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "0.1.0",
    },
    {
      // The server supports the Tasks extension (step 14). server/discover
      // advertises it, and a client declares it per request to opt in; a tool
      // checks that declaration before returning a task handle. The extension's
      // methods are registered by hand in src/report-tasks.ts.
      capabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    },
  );

  // Step 16: per-tool scopes and one audit line per tool call, installed before
  // any tool is registered so no registration can miss them (src/security.ts).
  installScopeGuards(server, authInfo);
  // The plan gate is ON unless BILLING_ENFORCED is "0" (set only in the test config, where
  // there is no billing database). Production never sets it, so the gate is on there.
  const gate = env.BILLING_ENFORCED === "0"
    ? undefined
    : async (name: string, args: Record<string, unknown>) => {
        const g = await planGate(env, tenant, name, args);
        return g.ok ? { ok: true as const } : { ok: false as const, code: g.code, message: g.message };
      };
  installAudit(server, tenant, gate);

  // --- list_notes (tool) ---
  server.registerTool(
    "list_notes",
    {
      description:
        "List all notes with their titles and creation times. Use this when the rep wants an overview of what notes exist, for example when they say: show me all notes, what do we have on this account, or list my notes.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(50)
          .describe("Maximum number of notes to return, between 1 and 100. Defaults to 50."),
      },
      outputSchema: listOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const notes = (await listAllNotes(env, tenant))
        .slice(0, limit)
        .map((n) => ({ id: n.id, title: n.title, createdAt: n.createdAt }));
      const text = notes.length
        ? notes.map((n) => "- " + n.id + " - " + n.title + " (" + n.createdAt + ")").join("\n")
        : "No notes yet.";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { notes },
      };
    },
  );

  // --- get_note (tool) ---
  server.registerTool(
    "get_note",
    {
      description:
        "Read the full content of a single note by its ID. Use this when the rep asks for the details of a specific note, for example: what does note abc-123 say, or show me the full note about the pricing call.",
      inputSchema: {
        id: NOTE_ID.describe("The note ID returned by list_notes or create_note."),
      },
      outputSchema: noteOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await readNote(env, tenant, id);
      if (!note) {
        return {
          content: [{ type: "text" as const, text: "Note not found: " + id + ". Call list_notes to find the right ID." }],
          isError: true,
          structuredContent: { error: "not_found", id },
        };
      }
      const text =
        "Note " + note.id + " - " + note.title + "\n" +
        untrusted("note body, written by a user", note.body) + "\n" +
        "Tags: " + (note.tags.length > 0 ? note.tags.join(", ") : "(none)") + "\n" +
        "Created: " + note.createdAt;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: note,
      };
    },
  );

  // --- create_note (tool) ---
  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note for an account. Use this when the rep says they want to save something, for example: add a note that Ali wants pricing by Friday, or log a follow-up about the competitor demo. Infer the title and body from the conversation instead of asking the rep to repeat themselves.",
      inputSchema: {
        title: z
          .string()
          .min(1)
          .max(120)
          .describe("Short, specific title the rep will recognize in a list. For example: Ali at Karachi Foods - pricing request."),
        body: z
          .string()
          .min(1)
          .max(4000)
          .describe("Full note content: what was discussed, what was asked, and any commitments. Write it as a concise paragraph."),
        tags: z
          .array(z.enum(TAG_VALUES))
          .max(5)
          .optional()
          .default([])
          .describe("Optional tags. Valid values: follow-up, pricing, meeting, competitor, action-item, general."),
      },
      outputSchema: noteOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body, tags }) => {
      const note = newNote(title, body, tags);
      await writeNote(env, tenant, note);
      server.sendResourceListChanged();
      return {
        content: [{ type: "text" as const, text: "Created note " + note.id + ": " + note.title }],
        structuredContent: note,
      };
    },
  );

  // --- delete_note (tool) ---
  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a note by its ID. Use this only when the rep explicitly asks to remove a note, for example: delete note abc-123, or remove the note about the cancelled meeting. Before calling, ask the rep to confirm the exact note, because this cannot be undone. Set confirm to true only after the rep has said yes.",
      inputSchema: {
        id: NOTE_ID.describe("The note ID to delete. Get it from list_notes."),
        ...confirmationShape,
      },
      outputSchema: deleteOutputSchema,
      annotations: { destructiveHint: true },
    },
    async ({ id, confirmation, confirmationState }, ctx) => {
      const note = await readNote(env, tenant, id);
      if (!note) {
        return {
          content: [{ type: "text" as const, text: "Note not found: " + id + ". Call list_notes to find the right ID." }],
          isError: true,
          structuredContent: { error: "not_found", id },
        };
      }
      const gate = await requireConfirmation({
        env,
        tenant,
        tool: "delete_note",
        args: { id },
        word: "DELETE",
        action: `This permanently deletes note ${note.id} ("${untrusted("note title", note.title)}"). It cannot be undone.`,
        typed: confirmation,
        state: confirmationState,
        ctx,
      });
      if (gate) return gate;
      await env.NOTES.delete(noteKey(tenant, id));
      server.sendResourceListChanged();
      return {
        content: [{ type: "text" as const, text: "Deleted note " + note.id + ": " + note.title }],
        structuredContent: { deleted: { id: note.id, title: note.title } },
      };
    },
  );

  // --- list_company_members (tool, owner/admin only) ---
  server.registerTool(
    "list_company_members",
    {
      description:
        "List the people in the signed-in user's company with their roles. Only owners and admins may call this. Use it when the rep asks who else has access, for example: who else is on my team, or which admins do we have.",
      inputSchema: {},
      outputSchema: membersOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      // The role was read from the membership table for this request, so a
      // demotion takes effect on the member's next call. The same guard every
      // other admin-only tool uses (src/guards.ts).
      const denied = requireAdmin("listing company members", tenant);
      if (denied) return denied;

      const result = await env.DB.prepare(
        'SELECT m."userId" AS userId, m.role AS role, u.name AS name, u.email AS email ' +
          'FROM member m LEFT JOIN "user" u ON u.id = m."userId" ' +
          'WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC',
      )
        .bind(tenant.orgId)
        .all<{ userId: string; role: string; name: string | null; email: string | null }>();

      const members = (result.results ?? []).map((row) => ({
        userId: row.userId,
        name: row.name ?? "(unknown)",
        email: row.email ?? "(unknown)",
        role: ((ROLES as readonly string[]).includes(row.role) ? row.role : "member") as Role,
      }));

      const text = members.length
        ? untrusted("company roster, from members' accounts", members.map((m) => "- " + m.name + " <" + m.email + "> - " + m.role).join("\n"))
        : "This company has no members yet.";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members },
      };
    },
  );

  // --- Company tools: list_my_companies, settings, invite/remove member ---
  registerCompanyTools(server, env, tenant);

  // --- Sales tools: describe_schema, answer_business_question, compare_designs ---
  registerSalesTools(server, env, tenant);
  registerDashboardTools(server, env, tenant);
  registerBillingTools(server, env, tenant);
  registerOrderTools(server, env, tenant);
  registerPolicyTools(server, env, tenant);
  registerOrderFormTool(server, env, tenant);
  registerWidgetResources(server);
  registerPlaybookTools(server, env, tenant);
  attachSkills(server, env, tenant);
  registerDraftTools(server, env, tenant);
  registerOrderImportTools(server, env as never, tenant);
  registerReportTools(server, env as never, tenant);
  registerEventTools(server, env as never, tenant);
  registerReportTaskHandlers(server, env as never, tenant, authInfo);

  // --- Resources: note://{id} template ---
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env, tenant);
        return {
          resources: notes.map((n) => ({
            uri: `note://${n.id}`,
            name: n.title,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      description: "The full text of a single note, read-only.",
      mimeType: "text/plain",
    },
    async (uri: URL, variables: Record<string, string | string[]>) => {
      const id = String(variables.id);
      const note = await readNote(env, tenant, id);
      if (!note) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: "Note not found: " + id,
            },
          ],
        };
      }
      const text =
        "Note " + note.id + " - " + note.title + "\n" +
        untrusted("note body, written by a user", note.body) + "\n" +
        "Tags: " + (note.tags.length > 0 ? note.tags.join(", ") : "(none)") + "\n" +
        "Created: " + note.createdAt;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text,
          },
        ],
      };
    },
  );

  // --- Prompt: summarize_notes ---
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description: "Generate a summary of notes, optionally filtered by tag.",
      // Clients differ here: some send `arguments: {}`, but claude.ai omits
      // `arguments` entirely when every argument is optional. The protocol
      // makes `arguments` optional, so default it to an empty object; without
      // this the SDK rejects the call with "Invalid arguments for prompt".
      argsSchema: z
        .object({
          tag: z
            .string()
            .optional()
            .describe("Optional tag to filter notes by. Valid values: follow-up, pricing, meeting, competitor, action-item, general."),
        })
        .default({}),
    },
    ({ tag }) => {
      const scope = tag ? ` with the tag "${tag}"` : "";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                "Please summarize the notes" +
                scope +
                " from my notes server. Use the list_notes tool to fetch the notes, then produce a short, actionable summary. If any notes are action items, list them as bullets at the end.",
            },
          },
        ],
      };
    },
  );

  return server;
}