import { describe, expect, it } from "vitest";
import { validateWebhookUrl, signBody, summarizeEvent, newSecret, EVENT_NAMES } from "../src/events-core";

describe("webhook URLs: https, public host, nothing private", () => {
  const bad = [
    "http://example.com/hook",
    "https://user:pw@example.com/hook",
    "https://example.com:8443/hook",
    "https://localhost/hook",
    "https://printer.local/hook",
    "https://intranet.internal/hook",
    "https://127.0.0.1/hook",
    "https://10.1.2.3/hook",
    "https://172.16.0.9/hook",
    "https://192.168.1.5/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
    "https://[::1]/hook",
    "https://[fd00::1]/hook",
    "not a url",
  ];
  for (const url of bad) {
    it(`refuses ${url}`, () => expect(validateWebhookUrl(url).ok).toBe(false));
  }
  it("accepts a public https host and returns it normalised", () => {
    const r = validateWebhookUrl("https://Hooks.Example.com/events");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.url.hostname).toBe("hooks.example.com");
  });
  it("accepts a public IPv4 literal", () => expect(validateWebhookUrl("https://8.8.8.8/hook").ok).toBe(true));
});

describe("signatures: the receiver can recompute them", () => {
  it("is deterministic for the same secret, time and body", async () => {
    const a = await signBody("s3cret", "1700000000", '{"x":1}');
    const b = await signBody("s3cret", "1700000000", '{"x":1}');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  it("changes when the body, the time or the secret changes", async () => {
    const base = await signBody("s3cret", "1700000000", '{"x":1}');
    expect(await signBody("s3cret", "1700000000", '{"x":2}')).not.toBe(base);
    expect(await signBody("s3cret", "1700000001", '{"x":1}')).not.toBe(base);
    expect(await signBody("other", "1700000000", '{"x":1}')).not.toBe(base);
  });
  it("secrets are long and unique", () => {
    const a = newSecret();
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(newSecret()).not.toBe(a);
  });
});

describe("payloads: small and readable", () => {
  it("names the two events", () => expect([...EVENT_NAMES]).toEqual(["order.created", "sales.threshold_reached"]));
  it("summarises an order without personal data", () => {
    const s = summarizeEvent("order.created", { orderNumber: "ORD-1", orderDate: "2025-06-01", customer: "Ali Raza", total: "120.00", lineCount: 2 });
    expect(s).toBe("Order ORD-1 on 2025-06-01 for Ali Raza: 120.00 (2 lines).");
    expect(s).not.toContain("@");
  });
  it("summarises a threshold", () => {
    expect(summarizeEvent("sales.threshold_reached", { month: "2025-06", totalRevenue: "51000.00", threshold: "50000.00" }))
      .toBe("Sales for 2025-06 reached 51000.00, past the target of 50000.00.");
  });
});
