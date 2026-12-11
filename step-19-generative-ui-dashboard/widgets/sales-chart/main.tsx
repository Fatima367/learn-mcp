// SalesChart: the result of get_sales_summary, drawn with the library's BarChart.
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { BarChart, Shell } from "../shared/library";

type Group = { key: string; orders: number; units: number; revenue: string };
type SummaryData = {
  groupBy: "month" | "product" | "customer";
  totals: { orders: number; units: number; revenue: string };
  groups: Group[];
  groupCount: number;
  truncated: boolean;
};

const GROUP_LABEL = { month: "Sales by month", product: "Sales by product", customer: "Sales by customer" };

function SalesChart() {
  const { data, isConnected, error } = useWidget<SummaryData>("SalesChart");
  return (
    <Shell
      title={data ? GROUP_LABEL[data.groupBy] : "Sales"}
      subtitle={data ? `${data.totals.orders} orders, ${data.totals.units} units, revenue ${data.totals.revenue}` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the summary…</div> : null}
      {data ? (
        <BarChart
          emptyText="No sales in this period."
          rows={data.groups.map((g) => ({ label: g.key, value: Number(g.revenue) || 0 }))}
          valueFormat={(v) => v.toFixed(2)}
        />
      ) : null}
      {data?.truncated ? <div className="sub" style={{ marginTop: 8 }}>Showing the first {data.groups.length} of {data.groupCount} groups.</div> : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <SalesChart />
  </>,
);
