// Runs the choice-only eval on the 20 dashboard prompts (evals/prompts-dashboard.json),
// with the widget check on. A wrapper, so it works the same in PowerShell and bash.
process.env.PROMPTS_FILE = new URL("./prompts-dashboard.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
await import("./choice-eval.mjs");
