// The widget component library (step 19). Every dashboard view is built from these
// pieces, so they share one set of props and one look:
//   KpiRow / KpiCard   key numbers with an optional change against the period before
//   DataTable          rows and columns, with an optional footer
//   BarChart           horizontal bars; rows marked kind "forecast" are drawn striped
//   FormField          a labelled field with an optional error line
//   Panel              a titled section, used inside the dashboard
// Re-exports Shell and Notice from ui.tsx, so a widget imports everything from here.
//
// Shared props: `title` for a heading, `emptyText` when there is nothing to show,
// and colours only through the CSS variables in styles.ts (so light and dark hosts work).
import type { ReactNode } from "react";
export { Notice, Shell } from "./ui";

export type Change = number | null;

/** A change shows as "+4.2%", "-1.0%", or "no comparison" when the period before had no data. */
export function formatChange(change: Change): string {
  if (change === null) return "no comparison";
  return `${change > 0 ? "+" : ""}${change}%`;
}

export function KpiCard({ label, value, change }: { label: string; value: string; change?: Change }) {
  const tone = change === null || change === undefined ? "" : change >= 0 ? " up" : " down";
  return (
    <div className="kpi-card">
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {change !== undefined ? <div className={`kpi-change${tone}`}>{formatChange(change)}</div> : null}
    </div>
  );
}

export function KpiRow({ items, emptyText = "No numbers for this period." }: { items: { label: string; value: string; change?: Change }[]; emptyText?: string }) {
  if (items.length === 0) return <div className="muted">{emptyText}</div>;
  return (
    <div className="kpi-row">
      {items.map((i) => (
        <KpiCard key={i.label} label={i.label} value={i.value} change={i.change} />
      ))}
    </div>
  );
}

export type Column = { key: string; label: string; align?: "num" };

export function DataTable({
  columns,
  rows,
  emptyText = "Nothing to show.",
  footer,
}: {
  columns: Column[];
  rows: Record<string, unknown>[];
  emptyText?: string;
  footer?: ReactNode;
}) {
  if (rows.length === 0) return <div className="muted">{emptyText}</div>;
  return (
    <>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} className={c.align === "num" ? "num" : undefined}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key} className={c.align === "num" ? "num" : undefined}>{String(r[c.key] ?? "")}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {footer}
    </>
  );
}

export type BarRow = { label: string; value: number; kind?: "actual" | "forecast"; note?: string };

export function BarChart({ rows, valueFormat = (v: number) => v.toFixed(2), emptyText = "No data for this period." }: { rows: BarRow[]; valueFormat?: (v: number) => string; emptyText?: string }) {
  if (rows.length === 0) return <div className="muted">{emptyText}</div>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <>
      {rows.map((r) => (
        <div className="bar-row" key={`${r.kind ?? "actual"}-${r.label}`}>
          <div className="bar-label" title={r.label}>
            {r.label}
            {r.kind === "forecast" ? " (forecast)" : ""}
          </div>
          <div className="bar-track" aria-hidden="true">
            <div className={`bar-fill${r.kind === "forecast" ? " forecast" : ""}`} style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
          <div className="muted">{valueFormat(r.value)}{r.note ? ` ${r.note}` : ""}</div>
        </div>
      ))}
    </>
  );
}

export function FormField({ label, children, error }: { label: string; children: ReactNode; error?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {error ? <span className="field-error" role="alert">{error}</span> : null}
    </label>
  );
}

export function Panel({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="panel">
      <h3 className="panel-title">{title}</h3>
      {children}
      {note ? <div className="sub panel-note">{note}</div> : null}
    </section>
  );
}
