// Plan card: this company's plan and usage (get_my_plan). It shows numbers only:
// no checkout, no upgrade button, no link. Upgrades happen from the chat.
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { KpiRow, Shell } from "../shared/library";

type Plan = { label: string; used: number; remaining: number; monthlyUnits: number; resetsOn: string; perMinute: number };

function PlanCard() {
  const { data, isConnected, error } = useWidget<Plan>("PlanCard");
  return (
    <Shell
      title={data ? `${data.label} plan` : "Plan"}
      subtitle={data ? `Resets on ${data.resetsOn}` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {!data ? <div className="muted">Waiting for the plan…</div> : (
        <KpiRow items={[
          { label: "Used this month", value: `${data.used} of ${data.monthlyUnits}` },
          { label: "Left", value: String(data.remaining) },
          { label: "Calls per minute", value: String(data.perMinute) },
        ]} />
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <PlanCard />
  </>,
);
