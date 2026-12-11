# Evals

Thirty realistic prompts from a sales manager and staff, each with the tool,
arguments and widget we expect. `npm run evals` runs two parts:

1. **Choice-only** (`choice-eval.mjs`): reads the staging server's `tools/list`,
   sends each prompt to the Claude API with those tools, and checks which tool
   and arguments the model *chooses*. It runs nothing.
2. **Connector, read-only** (`connector-eval.mjs`): five read-only prompts with
   the staging server attached through the MCP connector. The connector really
   runs the tools, so write tools are excluded. Widgets are not checked here.

Set `ANTHROPIC_API_KEY`, `STAGING_MCP_URL` and `STAGING_MCP_TOKEN` in `.dev.vars`
(local only, never committed). Each run costs a little. Results are written to
`results/latest-choice.md` and `results/latest-connector.md`.

Widgets are checked in the manual pass, not here.
