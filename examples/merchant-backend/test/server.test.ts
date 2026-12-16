import { afterEach, describe, expect, it } from "vitest";
import { SessionUnavailableError } from "../src/mobileSession.js";
import { CATALOG, type Product } from "../src/orders.js";
import { auth, type MerchantOnly, postJson, startMerchant, testConfig } from "./helpers.js";

let merchant: MerchantOnly;

afterEach(async () => {
  await merchant?.stop();
});

async function createOrder(body: unknown = { productId: "headphones" }) {
  const response = await postJson(`${merchant.url}/orders`, body, auth);
  return { response, body: (await response.json()) as { orderId: string; [field: string]: string } };
}

const session = (orderId: string, headers: Record<string, string> = auth) =>
  postJson(`${merchant.url}/orders/${orderId}/mobile-session`, {}, headers);

describe("POST /orders", () => {
  it("takes the price from the server catalog, not from the request", async () => {
    merchant = await startMerchant();
    const { response, body } = await createOrder({ productId: "headphones", amount: "0.01", currency: "EUR" });
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ status: "awaiting_payment", amount: "1.00", currency: "PLN", serviceId: "stub0001" });
    expect(body.orderId).toMatch(/^ord_/);
    expect(body.orderId.length).toBeLessThanOrEqual(128);
  });

  it("requires authentication", async () => {
    merchant = await startMerchant();
    const response = await postJson(`${merchant.url}/orders`, { productId: "headphones" });
    expect(response.status).toBe(401);
  });

  it("rejects an unknown product", async () => {
    merchant = await startMerchant();
    const { response } = await createOrder({ productId: "yacht" });
    expect(response.status).toBe(400);
  });
});

describe("POST /orders/{id}/mobile-session", () => {
  it("returns the token and expiry from SimPay and the payer IP it observed", async () => {
    merchant = await startMerchant();
    const { body: order } = await createOrder();

    const response = await session(order.orderId);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      token: "mobsdk_test_token",
      expiresAt: "2026-12-16T12:15:00+01:00",
      payerIp: "127.0.0.1",
    });
  });

  it.each([
    ["no token", {}],
    ["a wrong token", { Authorization: "Bearer guess" }],
    ["a basic header", { Authorization: "Basic ZGVtbzpkZW1v" }],
  ])("refuses %s without calling SimPay", async (_name, headers) => {
    merchant = await startMerchant();
    const { body: order } = await createOrder();
    expect((await session(order.orderId, headers)).status).toBe(401);
    expect(merchant.sessionCalls).toBe(0);
  });

  it("hides another user's order", async () => {
    merchant = await startMerchant();
    const foreign = merchant.orders.create("someone-else", "x@example.com", CATALOG.get("headphones") as Product);
    expect((await session(foreign.id)).status).toBe(404);
    expect((await fetch(`${merchant.url}/orders/${foreign.id}`, { headers: auth })).status).toBe(404);
    expect(merchant.sessionCalls).toBe(0);
  });

  it("refuses an order that is already paid", async () => {
    merchant = await startMerchant();
    const { body: order } = await createOrder();
    merchant.orders.markPaid(order.orderId, "6f1c2b4e-0d6e-4c55-9a51-1f0c8e2d9a10");
    expect((await session(order.orderId)).status).toBe(409);
  });

  it("limits sessions per user", async () => {
    merchant = await startMerchant();
    const { body: order } = await createOrder();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await session(order.orderId)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    const limited = await session(order.orderId);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("limits session attempts per IP, also for bad tokens", async () => {
    const config = testConfig();
    config.limits = { ...config.limits, sessionPerIpPerMinute: 3 };
    merchant = await startMerchant(config);
    const { body: order } = await createOrder();
    const bad = { Authorization: "Bearer guess" };
    for (let i = 0; i < 3; i++) {
      expect((await session(order.orderId, bad)).status).toBe(401);
    }
    expect((await session(order.orderId)).status).toBe(429);
  });

  it("does not believe X-Forwarded-For from an untrusted peer", async () => {
    merchant = await startMerchant();
    const { body: order } = await createOrder();
    const response = await session(order.orderId, { ...auth, "X-Forwarded-For": "93.184.216.34" });
    expect(((await response.json()) as { payerIp: string }).payerIp).toBe("127.0.0.1");
  });

  it("reads X-Forwarded-For from a trusted proxy", async () => {
    merchant = await startMerchant(testConfig({ trustedProxies: ["127.0.0.1"] }));
    const { body: order } = await createOrder();
    const response = await session(order.orderId, {
      ...auth,
      "X-Forwarded-For": "6.6.6.6, 93.184.216.34",
    });
    expect(((await response.json()) as { payerIp: string }).payerIp).toBe("93.184.216.34");
  });

  it("answers 502 without SimPay details when the session cannot be issued", async () => {
    merchant = await startMerchant(testConfig(), async () => {
      throw new SessionUnavailableError("SimPay session endpoint responded with HTTP 500", 500);
    });
    const { body: order } = await createOrder();
    const response = await session(order.orderId);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "session_unavailable" });
  });
});

describe("POST /ipn", () => {
  it("answers a forged notification with an error, not OK", async () => {
    merchant = await startMerchant();
    const response = await postJson(`${merchant.url}/ipn`, {
      type: "transaction:status_changed",
      notification_id: "n",
      date: "d",
      data: {},
      signature: "0".repeat(64),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).not.toBe("OK");
  });

  it("refuses an oversized body", async () => {
    merchant = await startMerchant();
    const response = await fetch(`${merchant.url}/ipn`, { method: "POST", body: "x".repeat(70 * 1024) });
    expect(response.status).toBe(413);
  });
});
