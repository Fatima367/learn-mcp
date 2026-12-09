// SalesChart: the result of get_sales_summary as horizontal bars.
// Plain HTML and CSS bars, no chart library, so the bundle stays small and the
// widget follows the host theme.
import { createRoot } from "react-dom/client";
import { BASE_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { Shell } from "../shared/ui";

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
  const max = Math.max(1, ...(data?.groups ?? []).map((g) => Number(g.revenue) || 0));
  return (
    <Shell
      title={data ? GROUP_LABEL[data.groupBy] : "Sales"}
      subtitle={data ? `${data.totals.orders} orders, ${data.totals.units} units, revenue ${data.totals.revenue}` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the summary…</div> : null}
      {data && data.groups.length === 0 ? <div className="muted">No sales in this period.</div> : null}
      {data?.groups.map((g) => (
        <div className="bar-row" key={g.key}>
          <div className="bar-label" title={g.key}>{g.key}</div>
          <div className="bar-track" aria-hidden="true">
            <div className="bar-fill" style={{ width: `${((Number(g.revenue) || 0) / max) * 100}%` }} />
          </div>
          <div className="muted">{g.revenue}</div>
        </div>
      ))}
      {data?.truncated ? <div className="sub" style={{ marginTop: 8 }}>Showing the first {data.groups.length} of {data.groupCount} groups.</div> : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <SalesChart />
  </>,
);
