// KPI dashboard: totals across the business (get_stock_kpis).
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { KpiRow, Shell } from "../shared/library";

type Kpis = { productCount: number; stockValue: string; lowStockCount: number; openOrders: number; awaitingApproval: number; openOrderValue: string };

function Dashboard() {
  const { data, isConnected, error } = useWidget<Kpis>("Dashboard");
  return (
    <Shell
      title="Stock key numbers"
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the numbers…</div> : (
        <KpiRow items={[
          { label: "Products", value: String(data.productCount) },
          { label: "Stock value", value: data.stockValue },
          { label: "Low stock", value: String(data.lowStockCount) },
          { label: "Open orders", value: String(data.openOrders) },
          { label: "Awaiting approval", value: String(data.awaitingApproval) },
          { label: "Open order value", value: data.openOrderValue },
        ]} />
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <Dashboard />
  </>,
);
