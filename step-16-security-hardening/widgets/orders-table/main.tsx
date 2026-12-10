// OrdersTable: the result of list_orders, as a table with Load more.
// Load more calls list_orders again through the host with the same filters and
// the next cursor, then appends the rows. The widget never calls the database.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BASE_CSS } from "../shared/styles";
import { textOf, useWidget, type ToolResult } from "../shared/app";
import { Notice, Shell } from "../shared/ui";

type Order = { id: string; orderNumber: string; orderDate: string; customer: string; city: string; itemCount: number; total: string };
type OrdersData = { orders: Order[]; nextCursor: string | null };

function OrdersTable() {
  const { app, data, setData, args, notice, setNotice, isConnected, error } = useWidget<OrdersData>("OrdersTable");
  const [busy, setBusy] = useState(false);

  async function loadMore() {
    if (!app || !data?.nextCursor) return;
    setBusy(true);
    try {
      // Host-mediated call back to the server. The host runs list_orders for us.
      const result = (await app.callServerTool({
        name: "list_orders",
        arguments: { ...args, cursor: data.nextCursor },
      })) as unknown as ToolResult;
      if (result.isError) {
        setNotice({ kind: "error", text: textOf(result) });
      } else {
        const next = result.structuredContent as OrdersData;
        setData({ orders: [...data.orders, ...next.orders], nextCursor: next.nextCursor });
      }
    } catch {
      setNotice({ kind: "error", text: "Could not load the next page. Try again." });
    } finally {
      setBusy(false);
    }
  }

  const rows = data?.orders ?? [];
  return (
    <Shell
      title="Orders"
      subtitle={rows.length ? `${rows.length} shown${data?.nextCursor ? ", more available" : ""}` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {notice ? <Notice kind={notice.kind} text={notice.text} /> : null}
      {!data && !notice ? <div className="muted">Waiting for the orders…</div> : null}
      {data && rows.length === 0 ? <div className="muted">No orders match these filters.</div> : null}
      {rows.length > 0 ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Order</th><th>Date</th><th>Customer</th><th>City</th><th className="num">Items</th><th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((o) => (
                <tr key={o.id}>
                  <td>{o.orderNumber}</td><td>{o.orderDate}</td><td>{o.customer}</td><td>{o.city}</td>
                  <td className="num">{o.itemCount}</td><td className="num">{o.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {data?.nextCursor ? (
        <div style={{ marginTop: 10 }}>
          <button onClick={loadMore} disabled={busy}>{busy ? "Loading…" : "Load more"}</button>
        </div>
      ) : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <OrdersTable />
  </>,
);
