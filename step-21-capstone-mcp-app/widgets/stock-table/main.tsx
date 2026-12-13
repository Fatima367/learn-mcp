// Stock table: what is on hand, with reorder points and a low-stock flag (get_stock_levels).
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { DataTable, Shell, type Column } from "../shared/library";

type Row = { sku: string; name: string; onHand: number; reorderPoint: number; supplier: string | null; low: boolean; unit: string };
type Data = { rows: Row[]; lowOnly: boolean };

const COLUMNS: Column[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "onHand", label: "On hand", align: "num" },
  { key: "reorderPoint", label: "Reorder at", align: "num" },
  { key: "supplier", label: "Supplier" },
  { key: "status", label: "Status" },
];

function StockTable() {
  const { data, isConnected, error, notice } = useWidget<Data>("StockTable");
  const rows = (data?.rows ?? []).map((r) => ({
    ...r,
    status: r.low ? "Reorder now" : "OK",
    supplier: r.supplier ?? "No supplier",
  }));
  const low = rows.filter((r) => r.low).length;
  return (
    <Shell
      title={data?.lowOnly ? "Low stock" : "Stock levels"}
      subtitle={data ? `${rows.length} product(s), ${low} at or below the reorder point` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {notice ? <div className="sub" role="alert">{notice.text}</div> : null}
      {!data ? <div className="muted">Waiting for the stock levels…</div> : (
        <DataTable columns={COLUMNS} rows={rows as unknown as Record<string, unknown>[]} emptyText="No products match." />
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <StockTable />
  </>,
);
