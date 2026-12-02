// src/server.ts
//
// Builds a fresh MCP server for every request. Nothing about a request is
// kept in module scope, so each copy of the Worker can answer any request.
//
// Storage: one KV key per note, "notes:<id>". Listing uses KV's prefix list,
// so two creates at the same time can never overwrite each other's entry
// (there is no shared index key to clobber). KV is eventually consistent,
// which is fine for sales-rep notes.
//
// Primitives:
//   Tools   (model-controlled): list_notes, get_note, create_note, delete_note
//   Resources (app/user-controlled): note://{id} — one resource per note
//   Prompts   (user-controlled): summarize_notes — one ready-made summary task

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";

export type Env = {
  NOTES: KVNamespace;
};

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

const NOTE_ID = z.string().min(1).max(64);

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
  deleted: z.object({
    id: z.string(),
    title: z.string(),
  }),
});

function noteKey(id: string): string {
  return "notes:" + id;
}

async function readNote(env: Env, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(id), "json");
}

async function writeNote(env: Env, note: Note): Promise<void> {
  await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
}

// Reads every note by listing keys under the "notes:" prefix, then sorts
// newest first. KV list returns pages, so keep following the cursor.
async function listAllNotes(env: Env): Promise<Note[]> {
  const notes: Note[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ prefix: "notes:", cursor });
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
export function createServer(env: Env): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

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
      const notes = (await listAllNotes(env))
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
      const note = await readNote(env, id);
      if (!note) {
        return {
          content: [{ type: "text" as const, text: "Note not found: " + id + ". Call list_notes to find the right ID." }],
          isError: true,
          structuredContent: { error: "not_found", id },
        };
      }
      const text =
        "Note " + note.id + " - " + note.title + "\n" +
        note.body + "\n" +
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
      await writeNote(env, note);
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
        confirm: z
          .literal(true)
          .describe("Must be true. Set it only after the rep has confirmed the deletion in this conversation."),
      },
      outputSchema: deleteOutputSchema,
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      const note = await readNote(env, id);
      if (!note) {
        return {
          content: [{ type: "text" as const, text: "Note not found: " + id + ". Call list_notes to find the right ID." }],
          isError: true,
          structuredContent: { error: "not_found", id },
        };
      }
      await env.NOTES.delete(noteKey(id));
      server.sendResourceListChanged();
      return {
        content: [{ type: "text" as const, text: "Deleted note " + note.id + ": " + note.title }],
        structuredContent: { deleted: { id: note.id, title: note.title } },
      };
    },
  );

  // --- Resources: note://{id} template ---
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env);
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
      const note = await readNote(env, id);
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
        note.body + "\n" +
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