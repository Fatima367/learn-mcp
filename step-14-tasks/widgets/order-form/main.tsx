// OrderForm: opened by show_order_form. On submit it calls create_order through
// the host with app.callServerTool. The server checks everything again, so the
// form's own checks are only for convenience. A refusal from create_order lists
// every problem, and the form shows them so the user can fix them in one go.
import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { BASE_CSS } from "../shared/styles";
import { textOf, useWidget, type ToolResult } from "../shared/app";
import { Notice, Shell } from "../shared/ui";

type FormData = {
  today: string;
  customers: { name: string; email: string; city: string }[];
  products: { name: string; listPrice: string | null }[];
};
type Line = { productName: string; quantity: number };

const MAX_LINES = 20;

function OrderForm() {
  const { app, data, notice, setNotice, isConnected, error } = useWidget<FormData>("OrderForm");
  const [orderNumber, setOrderNumber] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<Line[]>([{ productName: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null);

  const dateValue = orderDate || data?.today || "";
  const emailValue = customerEmail || data?.customers[0]?.email || "";

  function setLine(i: number, patch: Partial<Line>) {
    setLines((prev) => prev.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!app) return;
    setBusy(true);
    setNotice(null);
    setCreated(null);
    try {
      // Host-mediated call: the widget asks the host to run create_order.
      // The user pressing Submit is the explicit confirmation for this write.
      const result = (await app.callServerTool({
        name: "create_order",
        arguments: {
          orderNumber: orderNumber.trim(),
          customerEmail: emailValue,
          orderDate: dateValue,
          items: lines.map((l) => ({ productName: l.productName, quantity: Number(l.quantity) })),
        },
      })) as unknown as ToolResult;
      if (result.isError) {
        setNotice({ kind: "error", text: textOf(result) || "The order was not saved." });
      } else {
        setCreated(textOf(result));
        setOrderNumber("");
        setLines([{ productName: "", quantity: 1 }]);
      }
    } catch {
      setNotice({ kind: "error", text: "The order could not be sent. Nothing was saved. Try again." });
    } finally {
      setBusy(false);
    }
  }

  const ready = !!data && !!orderNumber.trim() && !!emailValue && lines.every((l) => l.productName && l.quantity >= 1);

  return (
    <Shell
      title="New order"
      subtitle={data ? `${data.customers.length} customers, ${data.products.length} products` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data ? "Connecting…" : undefined}
    >
      {notice ? <Notice kind={notice.kind} text={notice.text} /> : null}
      {created ? <Notice kind="ok" text={created} /> : null}
      {data ? (
        <form onSubmit={submit}>
          <div className="row">
            <label className="field"><span>Order number</span>
              <input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} placeholder="ORD-2026-0101" required />
            </label>
            <label className="field"><span>Date</span>
              <input type="date" value={dateValue} max={data.today} onChange={(e) => setOrderDate(e.target.value)} />
            </label>
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <label className="field"><span>Customer</span>
              <select value={emailValue} onChange={(e) => setCustomerEmail(e.target.value)}>
                {data.customers.map((c) => <option key={c.email} value={c.email}>{c.name} ({c.city})</option>)}
              </select>
            </label>
          </div>
          <div style={{ marginTop: 10 }}>
            {lines.map((line, i) => (
              <div className="row" key={i} style={{ marginBottom: 6 }}>
                <label className="field"><span>Product</span>
                  <select value={line.productName} onChange={(e) => setLine(i, { productName: e.target.value })}>
                    <option value="">Choose a product</option>
                    {data.products.map((p) => <option key={p.name} value={p.name}>{p.name}{p.listPrice ? ` (${p.listPrice})` : ""}</option>)}
                  </select>
                </label>
                <label className="field" style={{ flex: "0 0 90px" }}><span>Quantity</span>
                  <input type="number" min={1} max={1000} value={line.quantity} onChange={(e) => setLine(i, { quantity: Number(e.target.value) })} />
                </label>
                {lines.length > 1 ? <button type="button" onClick={() => setLines((p) => p.filter((_, n) => n !== i))}>Remove</button> : null}
              </div>
            ))}
            {lines.length < MAX_LINES ? (
              <button type="button" onClick={() => setLines((p) => [...p, { productName: "", quantity: 1 }])}>Add product</button>
            ) : null}
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <button type="submit" className="primary" disabled={!ready || busy}>{busy ? "Saving…" : "Save order"}</button>
          </div>
        </form>
      ) : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <OrderForm />
  </>,
);
