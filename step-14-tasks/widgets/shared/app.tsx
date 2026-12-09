// The one place widgets talk to the host. Uses the standard ext-apps React
// hooks, so the same code runs in Claude and ChatGPT hosts.
import { useEffect, useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useDocumentTheme, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

// The shape of a tool result as a widget receives it (a CallToolResult).
export type ToolResult = {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
};

export function textOf(result: ToolResult): string {
  return (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

export function useWidget<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [args, setArgs] = useState<Record<string, unknown>>({});
  const [notice, setNotice] = useState<{ kind: "error" | "ok"; text: string } | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Handlers must be set before connect(), so the first tool result is not missed.
    onAppCreated: (created: App) => {
      // The arguments the model called the tool with (for example the filters).
      created.ontoolinput = (params) => setArgs((params.arguments ?? {}) as Record<string, unknown>);
      // The tool's result. A failed call shows its message instead of data.
      created.ontoolresult = (params) => {
        const result = params as unknown as ToolResult;
        if (result.isError) {
          setNotice({ kind: "error", text: textOf(result) || "The tool returned an error." });
          return;
        }
        setNotice(null);
        if (result.structuredContent) setData(result.structuredContent as T);
      };
    },
  });

  useHostStyles(app);
  const theme = useDocumentTheme();
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  return { app, data, setData, args, notice, setNotice, isConnected, error };
}
