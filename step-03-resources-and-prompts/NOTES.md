# Step 03 Notes

**Live `/mcp` URL**: `https://learn-mcp-step-03.fatimafs.workers.dev/mcp`

## Why MCP prompts are rarely used today

Prompts are still part of the MCP specification (2026-07-28), but they are not deprecated — they just haven't gained traction. The main reason is client support: most MCP hosts (Claude Desktop, ChatGPT custom servers) expose prompts as slash commands or menu items, which few users discover or use regularly. A prompt also requires a human to pick it and fill in its arguments, so it can't run automatically in the middle of a conversation the way a tool can. For the bootcamp's teaching, prompts are kept small in step 3 so learners understand all three primitives, but real servers spend most of their effort on tools and resources.

## How skills (step 10) differ from prompts

| | Prompt (step 3) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The user picks it from a slash menu or command palette | The model decides to load and use it, just like a tool |
| **When it loads** | Only when the user explicitly selects it | Loaded on demand when the model determines it's relevant |
| **Works across clients** | Uneven — some clients show prompts, many don't | Better — skills are served as `skill://` resources and read through `resources/read`, so any client that supports resources can use them |
| **Side effects** | None — the handler only builds messages | Can invoke tools, so the skill can actually do things |

In short, prompts put the user in control but are easy to overlook; skills put the model in control and travel with the connector as `skill://` resources, which is why step 10 uses skills for reusable procedures instead of prompts.

## Feature-by-feature: tool, resource, or prompt?

| Feature | Kind | Who controls it | Why |
|---|---|---|---|
| `list_notes` | Tool | The model | Model decides when to list notes (e.g. "show me all notes"). Read-only, no side effects. |
| `get_note` | Tool | The model | Model decides when to read a specific note by ID. Read-only, no side effects. |
| `create_note` | Tool | The model | Has side effects (writes to KV). Model decides when to create based on the conversation. |
| `delete_note` | Tool | The model | Has side effects (deletes from KV). Model decides when, but requires user confirmation via `confirm: true`. |
| `note://{id}` | Resource template | The app or user | Read-only data at a fixed URI. The host browses and chooses which note to attach to context. |
| `summarize_notes` | Prompt | The user | User picks it from a slash menu, optionally supplies a tag argument. No side effects — just builds messages. |

Nothing should move yet. The design intentionally keeps the same data reachable all three ways so learners can compare how each primitive feels in Claude and ChatGPT. In later steps, `summarize_notes` becomes a better candidate for a skill over MCP (step 10), since skills are model-discoverable and work more consistently across clients than prompts.

## How ChatGPT shows this step (December 2026)

ChatGPT Plugins expose **tools only**. It never calls `prompts/list` or `resources/list` for a custom MCP server, so the four notes tools appear and the `note://` resources and `summarize_notes` prompt do not. Asking ChatGPT to "show resources and prompts" therefore returns a tools-only summary and an explicit note that no separate resources or prompts are exposed.

This is a client limitation, not a server bug: OpenAI's custom MCP server docs describe tools (including `readOnlyHint` for read-only actions), and the MCP host support matrix lists ChatGPT as not consuming prompts from remote servers and as partial for resources (only `ui://` app interfaces and Skills snapshots, from later steps). So the evidence for this step is split by client: `chatgpt.png` shows the four tools in ChatGPT, while `claude.png`, `claude-resource-use.png`, `claude-prompt-use.png` and the MCP Inspector show resources being attached and the prompt being run. The Inspector is the fallback the step calls for when a client does not show resources or prompts yet.