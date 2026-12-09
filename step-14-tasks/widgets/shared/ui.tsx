import type { ReactNode } from "react";

export function Notice({ kind, text }: { kind: "error" | "ok"; text: string }) {
  return <div className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>{text}</div>;
}

export function Shell({ title, subtitle, children, status }: { title: string; subtitle?: string; children: ReactNode; status?: string }) {
  return (
    <div className="wrap">
      <h2 className="title">{title}</h2>
      {subtitle ? <div className="sub">{subtitle}</div> : null}
      {status ? <div className="sub">{status}</div> : null}
      {children}
    </div>
  );
}
