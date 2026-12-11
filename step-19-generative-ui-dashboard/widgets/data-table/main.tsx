// DataTable widget: the result of compare_periods, one row per product or customer.
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { DataTable, Shell, type Column } from "../shared/library";

type Table = { title: string; columns: Column[]; rows: Record<string, unknown>[] };

function ComparisonTable() {
  const { data, isConnected, error } = useWidget<Table>("ComparisonTable");
  return (
    <Shell
      title={data?.title ?? "Comparison"}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the table…</div> : <DataTable columns={data.columns} rows={data.rows} emptyText="No sales in either period." />}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <ComparisonTable />
  </>,
);
