// src/events-core.ts
//
// The event rules: the two event names and their small payloads, the webhook URL
// check, and the signature. No Cloudflare code, so it is tested on its own.
//
// Payloads carry what a model or a webhook receiver needs to act on: IDs, totals
// and names. They never carry personal data such as email addresses.

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** order.created: one order was saved. */
export type OrderCreatedData = { orderNumber: string; orderDate: string; customer: string; total: string; lineCount: number };
/** sales.threshold_reached: a month's revenue first reached the company's target. */
export type ThresholdData = { month: string; totalRevenue: string; threshold: string };
export type EventData = OrderCreatedData | ThresholdData;

export type EventEnvelope = {
  id: string;
  type: EventName;
  occurredAt: string;
  tenant: { orgId: string };
  data: EventData;
};

export function eventEnvelope(id: string, type: EventName, orgId: string, occurredAt: string, data: EventData): EventEnvelope {
  return { id, type, occurredAt, tenant: { orgId }, data };
}

/** One-line summary for the model. Shows only the figures and names the event already carries. */
export function summarizeEvent(type: string, data: EventData): string {
  if (type === "order.created") {
    const d = data as OrderCreatedData;
    return `Order ${d.orderNumber} on ${d.orderDate} for ${d.customer}: ${d.total} (${d.lineCount} lines).`;
  }
  const d = data as ThresholdData;
  return `Sales for ${d.month} reached ${d.totalRevenue}, past the target of ${d.threshold}.`;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain"];

function ipv4Blocked(host: string): boolean {
  const p = host.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) ||            // link-local (cloud metadata lives here)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224                                // multicast and reserved
  );
}

/**
 * Checks a webhook URL before it is stored and again before each send. Rules:
 * https only, no credentials, default port, no localhost-style or private names,
 * no private or reserved IP literals, and no IPv6 literals at all.
 *
 * Limit: a public-looking DNS name that resolves to a private address cannot be
 * caught here, because a Worker cannot resolve DNS itself. Sends also refuse
 * redirects, so a public URL cannot bounce the request to an internal one.
 */
export function validateWebhookUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  if (raw.length > 500) return { ok: false, reason: "The webhook URL is longer than 500 characters." };
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: "The webhook URL is not a valid URL." }; }
  if (url.protocol !== "https:") return { ok: false, reason: "The webhook URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The webhook URL must not contain a username or password." };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "The webhook URL must use the default https port." };
  const host = url.hostname.toLowerCase();
  if (host === "" || host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: "The webhook host must be a public name, not a local one." };
  }
  if (host.includes(":")) return { ok: false, reason: "IPv6 addresses are not accepted as webhook hosts." };
  if (/^[0-9.]+$/.test(host) && ipv4Blocked(host)) {
    return { ok: false, reason: "The webhook host is a private or reserved address." };
  }
  return { ok: true, url };
}

/** HMAC-SHA256 over "<timestamp>.<body>", hex. The receiver recomputes it with the secret it was given. */
export async function signBody(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new per-subscription secret, shown to the user once. */
export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
