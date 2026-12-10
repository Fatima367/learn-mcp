// TaskStatus: the result of get_report_status, shown as a living card. While the
// Workflow is still working, the card asks the server for the status again every
// two seconds (app.callServerTool), so the stage line moves without the model
// having to poll. Once the run is finished, it shows the report itself.
//
// The card never calls the database: the host runs get_report_status, which is
// scoped to this user and this company on the server.
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BASE_CSS } from "../shared/styles";
import { textOf, useWidget, type ToolResult } from "../shared/app";
import { Notice, Shell } from "../shared/ui";

type Totals = {
  orders?: number;
  units?: number;
  revenue?: string;
  topProducts?: { key: string; revenue: string }[];
  topCustomers?: { key: string; revenue: string }[];
};

type TaskStatusData = {
  reportId: string;
  state: string;
  stage: string | null;
  year: number;
  months: number;
  period: string;
  summary: string | null;
  totals: Totals | null;
};

const POLL_MS = 2000;
const OPEN = new Set(["running", "awaiting_approval"]);

function TaskStatus() {
  const { app, data, args, notice, setNotice, isConnected, error } = useWidget<TaskStatusData>("TaskStatus");
  const [polling, setPolling] = useState(false);
  const timer = useRef<number | null>(null);

  // Poll only while the run is open. The server answers with the state, so a
  // finished or cancelled run stops the loop on the next tick.
  useEffect(() => {
    if (!app || !data || !OPEN.has(data.state)) {
      if (timer.current !== null) {
        window.clearInterval(timer.current);
        timer.current = null;
      }
      setPolling(false);
      return;
    }
    const reportId = data.reportId;
    setPolling(true);
    timer.current = window.setInterval(async () => {
      try {
        const result = (await app.callServerTool({
          name: "get_report_status",
          arguments: { ...args, reportId },
        })) as unknown as ToolResult;
        if (result.isError) {
          setNotice({ kind: "error", text: textOf(result) });
          return;
        }
        if (result.structuredContent) {
          const next = result.structuredContent as TaskStatusData;
          // The widget renders whatever the server returned; the host also
          // delivers ontoolresult, which updates the same state.
          setNotice(null);
          if (next.state !== data.state) setPolling(true);
        }
      } catch {
        setNotice({ kind: "error", text: "Could not refresh the status. It will try again." });
      }
    }, POLL_MS);
    return () => {
      if (timer.current !== null) {
        window.clearInterval(timer.current);
        timer.current = null;
      }
    };
  }, [app, data?.reportId, data?.state]);

  if (!data) {
    return (
      <Shell title="Sales report" status={!isConnected && !notice ? "Connecting…" : undefined}>
        {notice ? <Notice kind={notice.kind} text={notice.text} /> : <div className="muted">Waiting for the report…</div>}
      </Shell>
    );
  }

  const tot = data.totals;
  return (
    <Shell
      title={`Sales report ${data.period}`}
      subtitle={`${data.months === 12 ? "One calendar year" : `${data.months} months`} · ${data.state}${polling ? " · refreshing" : ""}`}
      status={error ? `Could not connect to the host: ${error.message}` : undefined}
    >
      {notice ? <Notice kind={notice.kind} text={notice.text} /> : null}
      {data.state === "running" ? (
        <div className="muted">
          {data.stage ? `Working: ${data.stage}.` : "Working."} This card refreshes itself.
        </div>
      ) : null}
      {data.state === "awaiting_approval" ? (
        <div className="muted">Ready. An admin can approve it with approve_report, and it is published in the chat.</div>
      ) : null}
      {data.state === "cancelled" || data.state === "failed" ? (
        <Notice kind="error" text={data.summary ?? `This report ended as ${data.state}.`} />
      ) : null}
      {tot ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr><th>Orders</th><th>Units</th><th>Revenue</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>{tot.orders ?? "—"}</td>
                <td>{tot.units ?? "—"}</td>
                <td>{tot.revenue ?? "—"}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
      {data.summary ? <p>{data.summary}</p> : null}
      {tot?.topProducts?.length ? (
        <div>
          <h3 className="title" style={{ fontSize: 14 }}>Top products</h3>
          <ul>
            {tot.topProducts.slice(0, 5).map((p) => (
              <li key={p.key}>{p.key}: {p.revenue}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <TaskStatus />
  </>,
);
