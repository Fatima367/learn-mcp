// Theme: colours come from the host's own tokens when it sends them, with
// fallbacks for hosts that don't. Dark mode is a class on <html> (see app.tsx).
// Backgrounds stay transparent so the widget sits on the host's card.
export const BASE_CSS = `
:root {
  --ink: var(--color-text-primary, #0f1111);
  --sub: var(--color-text-secondary, #5a6270);
  --line: var(--color-border-default, #e3e6ea);
  --bar: var(--color-background-info, #2563eb);
  --danger: #b42318;
  --ok: #067647;
  color-scheme: light dark;
}
:root.dark {
  --ink: #e8eaed;
  --sub: #9aa3ae;
  --line: #2e333b;
  --bar: #60a5fa;
  --danger: #f97066;
  --ok: #4ade80;
}
html, body { margin: 0; background: transparent; color: var(--ink); font: 14px/1.45 system-ui, -apple-system, sans-serif; }
.wrap { padding: 12px; }
.title { font-weight: 600; margin: 0 0 4px; }
.sub { color: var(--sub); font-size: 12px; }
.table-scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
th { color: var(--sub); font-weight: 500; font-size: 12px; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
button { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--ink); cursor: pointer; }
button.primary { background: var(--bar); border-color: var(--bar); color: #fff; }
button:disabled { opacity: 0.5; cursor: default; }
input, select { font: inherit; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: var(--ink); min-width: 0; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 180px; }
.field span { color: var(--sub); font-size: 12px; }
.notice { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--line); margin: 8px 0; white-space: pre-wrap; }
.notice.error { color: var(--danger); border-color: var(--danger); }
.notice.ok { color: var(--ok); border-color: var(--ok); }
.bar-row { display: grid; grid-template-columns: minmax(90px, 30%) 1fr auto; gap: 8px; align-items: center; margin: 6px 0; }
.bar-track { background: var(--line); border-radius: 4px; height: 14px; overflow: hidden; }
.bar-fill { background: var(--bar); height: 100%; border-radius: 4px; }
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted { color: var(--sub); }
`;

/** Styles for the step 21 library (KPI cards, panels, forecast bars, form fields). */
export const LIBRARY_CSS = `
.kpi-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:8px 0}
.kpi-card{border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.kpi-label{font-size:12px;color:var(--sub)}
.kpi-value{font-size:20px;font-weight:600;color:var(--ink);margin-top:2px}
.kpi-change{font-size:12px;color:var(--sub);margin-top:2px}
.kpi-change.up{color:#1a7f37}
.kpi-change.down{color:#b42318}
.panel{border-top:1px solid var(--line);padding-top:10px;margin-top:12px}
.panel-title{font-size:14px;margin:0 0 6px;color:var(--ink)}
.panel-note{margin-top:6px}
.bar-fill.forecast{background:repeating-linear-gradient(45deg,var(--sub) 0 4px,transparent 4px 8px);opacity:.7}
.field{display:flex;flex-direction:column;gap:4px;margin:6px 0;color:var(--ink)}
.field-label{font-size:12px;color:var(--sub)}
.field-error{font-size:12px;color:#b42318}
`;
