// Dashboard: one page built from panels the server chose (build_dashboard and
// forecast_sales). Each panel has a kind (kpis, chart or table) and the library draws it.
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { BarChart, DataTable, KpiRow, Panel, Shell, type BarRow, type Change, type Column } from "../shared/library";

type KpisPanel = { id: string; title: string; kind: "kpis"; items: { label: string; value: string; change: Change }[] };
type ChartPanel = { id: string; title: string; kind: "chart"; rows: BarRow[]; note?: string };
type TablePanel = { id: string; title: string; kind: "table"; columns: Column[]; rows: Record<string, unknown>[] };
type Panel = KpisPanel | ChartPanel | TablePanel;
type Dashboard = { title: string; panels: Panel[] };

const money = (v: number) => v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function PanelView({ p }: { p: Panel }) {
  if (p.kind === "kpis") return <Panel title={p.title}><KpiRow items={p.items} /></Panel>;
  if (p.kind === "chart") return <Panel title={p.title} note={p.note}><BarChart rows={p.rows} valueFormat={money} /></Panel>;
  return <Panel title={p.title}><DataTable columns={p.columns} rows={p.rows} emptyText="Nothing in this period." /></Panel>;
}

function DashboardView() {
  const { data, isConnected, error } = useWidget<Dashboard>("Dashboard");
  return (
    <Shell
      title={data?.title ?? "Dashboard"}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the dashboard…</div> : null}
      {data?.panels.map((p) => <PanelView key={p.id} p={p} />)}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <DashboardView />
  </>,
);
