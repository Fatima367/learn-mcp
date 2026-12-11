// KpiCards: the result of get_kpis, drawn with the library's KPI row.
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { KpiRow, Shell, type Change } from "../shared/library";

type Kpis = {
  label: string;
  current: { revenue: string; orders: number; units: number; averageOrderValue: string };
  change: { revenue: Change; orders: Change; units: Change; averageOrderValue: Change };
};

function KpiCards() {
  const { data, isConnected, error } = useWidget<Kpis>("KpiCards");
  const items = data
    ? [
        { label: "Revenue", value: data.current.revenue, change: data.change.revenue },
        { label: "Orders", value: String(data.current.orders), change: data.change.orders },
        { label: "Units", value: String(data.current.units), change: data.change.units },
        { label: "Average order", value: data.current.averageOrderValue, change: data.change.averageOrderValue },
      ]
    : [];
  return (
    <Shell
      title="Key numbers"
      subtitle={data ? `${data.label}, against the period before` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the numbers…</div> : <KpiRow items={items} />}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <KpiCards />
  </>,
);
