// Reorder form: change when and how much to reorder for one product (update_reorder_rule).
// Opened with the values the model chose. Saving calls the tool again; the server checks
// the caller's role, so a staff member sees the refusal, never a silent change.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BASE_CSS, LIBRARY_CSS } from "../shared/styles";
import { useWidget } from "../shared/app";
import { FormField, Shell } from "../shared/library";

type Product = { id?: string; sku: string; name: string; reorderPoint: number; reorderQty: number; onHand: number };
type Args = { productId?: string; reorderPoint?: number; reorderQty?: number };

function ReorderForm() {
  const { app, data, args, notice, setNotice, setData, isConnected, error } = useWidget<{ product: Product }>("ReorderForm");
  const product = data?.product;
  const [point, setPoint] = useState<string>("");
  const [qty, setQty] = useState<string>("");
  const a = args as Args;
  const productId = product?.id ?? a.productId;
  const shownPoint = point !== "" ? point : String(a.reorderPoint ?? product?.reorderPoint ?? "");
  const shownQty = qty !== "" ? qty : String(a.reorderQty ?? product?.reorderQty ?? "");
  const pointErr = /^\d+$/.test(shownPoint) ? "" : "Enter a whole number, zero or more.";
  const qtyErr = /^\d+$/.test(shownQty) ? "" : "Enter a whole number, zero or more.";
  const invalid = Boolean(pointErr || qtyErr || !productId);

  async function save() {
    if (!app || invalid || !productId) return;
    setNotice(null);
    const res = await app.callServerTool({
      name: "update_reorder_rule",
      arguments: { productId, reorderPoint: Number(shownPoint), reorderQty: Number(shownQty) },
    });
    const r = res as unknown as { isError?: boolean; structuredContent?: { product: Product }; content?: { text: string }[] };
    if (r.isError) {
      setNotice({ kind: "error", text: r.content?.[0]?.text ?? "The change was refused." });
      return;
    }
    if (r.structuredContent?.product) setData({ product: r.structuredContent.product });
    setNotice({ kind: "ok", text: "Reorder rule saved." });
  }

  return (
    <Shell
      title="Reorder rule"
      subtitle={product ? `${product.sku} ${product.name} · ${product.onHand} on hand` : undefined}
      status={error ? `Could not connect to the host: ${error.message}` : !isConnected && !data && !a.productId ? "Connecting…" : undefined}
    >
      <FormField label="Reorder when on hand is at or below" error={pointErr}>
        <input inputMode="numeric" value={shownPoint} onChange={(e) => setPoint(e.target.value)} />
      </FormField>
      <FormField label="Reorder quantity" error={qtyErr}>
        <input inputMode="numeric" value={shownQty} onChange={(e) => setQty(e.target.value)} />
      </FormField>
      <button type="button" disabled={invalid || !app} onClick={save}>Save reorder rule</button>
      {notice ? <div className={notice.kind === "error" ? "field-error" : "sub"} role="alert">{notice.text}</div> : null}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <>
    <style>{BASE_CSS}</style>
    <style>{LIBRARY_CSS}</style>
    <ReorderForm />
  </>,
);
