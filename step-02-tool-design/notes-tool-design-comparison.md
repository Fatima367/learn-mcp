# Good vs. bad tool design: `list_notes` vs. `handle`

This page compares the good tool the server actually registers (`list_notes`, in `src/server.ts`) with a deliberately bad one (`handle`, in `src/tool-bad-design.ts`). The bad tool is not registered on the server.

## The good version (`list_notes`)

```ts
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
  async ({ limit }) => { ... },
);
```

The handler body is omitted here for brevity. The full code is in `src/server.ts`.

## The bad version (`handle`)

```ts
badServer.registerTool(
  "handle",
  {
    inputSchema: {
      data: z.any().describe("your stuff"),
    },
    annotations: { readOnlyHint: false },
  },
  async (args: { data: any }) => {
    const payload = args.data;
    return {
      content: [{ type: "text" as const, text: "done: " + JSON.stringify(payload) }],
    };
  },
);
```

The full file, with comments explaining each choice, is `src/tool-bad-design.ts`.

## Why the good version should get called correctly more often

**1. The name is a signal, not a guess.**
- `list_notes` says what the tool does. A rep asking "show me what we have on this account" maps naturally to `list_notes`.
- `handle` is a meaningless verb. The model cannot infer its purpose from the name, so it has to guess, and a guess can pick the wrong tool.

**2. The description is a prompt, not a label.**
- The good description says *when* to use the tool and gives examples of what the rep might say. The model reads it before deciding.
- The bad tool has no description at all. The model has only the name to go on.

**3. The input schema is guardrails, not an open door.**
- `list_notes` limits `limit` to an integer from 1 to 100, with a default. Invalid values are rejected with an error the model can read and fix.
- `handle` uses `z.any()` with no constraints, so any input of any shape is accepted. The model cannot tell whether it sent the right data.

**4. `outputSchema` makes the result predictable.**
- `list_notes` declares `listOutputSchema`, so the model knows the shape of the result and can rely on fields such as `id` and `title`.
- `handle` declares no `outputSchema` and returns plain text, so the model has no fixed shape to rely on.

**5. `structuredContent` separates machine from human.**
- `list_notes` returns readable text and `structuredContent` (the same data as JSON). A host can use the structured data directly.
- `handle` returns only text, so there is no machine-readable payload.

**6. Annotations tell hosts what is safe.**
- `list_notes` is marked `readOnlyHint: true`. A host can run it without asking for confirmation.
- `handle` is marked `readOnlyHint: false`, which means "this may write." It only echoes its input, but a host reading the hint cannot know that. That can lead to confirmation prompts for no reason, or to the tool being used when it should not be.

**In short:** a vague name and no description force the model to guess on every turn. The good tool removes most of that guesswork.

## When a bad version might still be "fine"

- A vague tool can sometimes still match the user's intent by luck.
- But once the tool set grows, ambiguity adds up. `handle`, `list_notes` and `get_note` together are already confusing, and more vague tools would make the server hard to use.

## How to verify

This is an expectation, not a result yet. To check it, deploy step 2 and run the same prompt against two versions: one with the good tools, and one with `handle` in place of `list_notes`. Record which tool the model calls each time, and compare the two. Do this in Claude and ChatGPT, since those are the hosts the README asks you to test.
