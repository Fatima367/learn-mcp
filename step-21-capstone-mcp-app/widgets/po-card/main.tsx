// Purchase-order card: one order with its supplier, status, lines and total (get_purchase_order).
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { DataTable, KpiRow, Shell, type Column } from "../shared/library";

type Line = { sku: string; name: string; qty: number; unitCost: string; lineTotal: string };
type Po = { id: string; status: string; supplier: string; createdBy: string; approvedBy: string | null; total: string; lines: Line[] };

const NEXT: Record<string, string> = {
  draft: "Add lines, then submit for approval.",
  submitted: "Waiting for a manager to approve. Nobody approves an order they created.",
  approved: "Approved. Send to the supplier and record the delivery when it arrives.",
  cancelled: "Cancelled.",
  received: "Received.",
};

const COLUMNS: Column[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "qty", label: "Qty", align: "num" },
  { key: "unitCost", label: "Unit cost", align: "num" },
  { key: "lineTotal", label: "Line total", align: "num" },
];

function PoCard() {
  const { data, isConnected, error } = useWidget<{ po: Po }>("PoCard");
  const po = data?.po;
  return (
    <Shell
      title={po ? `Order for ${po.supplier}` : "Purchase order"}
      subtitle={po ? `Status: ${po.status}${po.approvedBy ? " · approved" : ""}` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!po ? <div className="muted">Waiting for the order…</div> : (
        <>
          <KpiRow items={[{ label: "Total", value: po.total }, { label: "Lines", value: String(po.lines.length) }]} />
          <DataTable columns={COLUMNS} rows={po.lines as unknown as Record<string, unknown>[]} emptyText="No lines yet." />
          <div className="sub" style={{ marginTop: 8 }}>{NEXT[po.status] ?? ""}</div>
        </>
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <PoCard />
  </>,
);
