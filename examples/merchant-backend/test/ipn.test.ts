import { beforeEach, describe, expect, it } from "vitest";
import { createIpnHandler } from "../src/ipn.js";
import { silentLogger } from "../src/log.js";
import { CATALOG, type Order, OrderStore } from "../src/orders.js";
import { signNotification } from "../src/stub/ipnSignature.js";

const SERVICE_ID = "svc00001";
const IPN_KEY = "test-ipn-key";
const TRANSACTION_ID = "6f1c2b4e-0d6e-4c55-9a51-1f0c8e2d9a10";

let orders: OrderStore;
let order: Order;
let fulfilled: Order[];
let handle: ReturnType<typeof createIpnHandler>;

beforeEach(() => {
  orders = new OrderStore();
  order = orders.create(
    "demo-user",
    "demo@example.com",
    CATALOG.get("headphones") as NonNullable<ReturnType<typeof CATALOG.get>>,
  );
  fulfilled = [];
  handle = createIpnHandler({
    serviceId: SERVICE_ID,
    ipnKey: IPN_KEY,
    validateSourceIp: false,
    orders,
    fulfil: (paid) => fulfilled.push(paid),
    log: silentLogger,
  });
});

interface Overrides {
  type?: string;
  id?: string;
  serviceId?: string;
  status?: string;
  value?: string;
  currency?: string;
  control?: string | null;
}

function notification(overrides: Overrides = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type: overrides.type ?? "transaction:status_changed",
    notification_id: "n-1",
    date: "2026-12-16T12:00:00+01:00",
    data: {
      id: overrides.id ?? TRANSACTION_ID,
      payer_transaction_id: "p-1",
      service_id: overrides.serviceId ?? SERVICE_ID,
      status: overrides.status ?? "transaction_paid",
      amount: {
        final_currency: "PLN",
        final_value: "1.00",
        original_currency: overrides.currency ?? "PLN",
        original_value: overrides.value ?? "1.00",
        commission_system: null,
        commission_partner: null,
        commission_currency: null,
      },
      control: overrides.control === undefined ? order.id : overrides.control,
      payment: { channel: "blik", type: "blik" },
      customer: { country_code: "PL" },
      paid_at: "2026-12-16T12:00:00+01:00",
      created_at: "2026-12-16T11:59:00+01:00",
    },
  };
  payload.signature = signNotification(payload, IPN_KEY);
  return payload;
}

const send = (payload: unknown) => handle(JSON.stringify(payload), "127.0.0.1");

describe("IPN handler", () => {
  it("releases a matching, signed payment once", async () => {
    await expect(send(notification())).resolves.toEqual({ kind: "acknowledged", outcome: "fulfilled" });
    expect(fulfilled.map((o) => o.id)).toEqual([order.id]);
    expect(orders.get(order.id)?.status).toBe("paid");
  });

  it("acknowledges a duplicate without releasing again", async () => {
    await send(notification());
    await expect(send(notification())).resolves.toMatchObject({ outcome: "duplicate" });
    expect(fulfilled).toHaveLength(1);
  });

  it("refuses a second, different payment for an already paid order", async () => {
    await send(notification());
    const second = await send(notification({ id: "0a7d6c71-5d63-4a8b-9b3e-2e5bba0f4c11" }));
    expect(second).toMatchObject({ outcome: "rejected", reason: "order_already_paid" });
    expect(fulfilled).toHaveLength(1);
  });

  it("rejects a wrong signature with HTTP 400", async () => {
    const payload = notification();
    payload.signature = "0".repeat(64);
    await expect(send(payload)).resolves.toMatchObject({ kind: "invalid", httpStatus: 400 });
    expect(fulfilled).toHaveLength(0);
  });

  it("rejects a payload changed after signing", async () => {
    const payload = notification();
    ((payload.data as Record<string, unknown>).amount as Record<string, unknown>).original_value = "999.00";
    await expect(send(payload)).resolves.toMatchObject({ kind: "invalid" });
    expect(orders.get(order.id)?.status).toBe("awaiting_payment");
  });

  it("rejects a notification signed with another key", async () => {
    const payload = notification();
    payload.signature = signNotification(payload, "someone-elses-key");
    await expect(send(payload)).resolves.toMatchObject({ kind: "invalid" });
  });

  it("rejects malformed JSON", async () => {
    await expect(handle("{not json", "127.0.0.1")).resolves.toMatchObject({ kind: "invalid", httpStatus: 400 });
  });

  it.each([
    ["a different amount", { value: "0.99" }, "amount_mismatch"],
    ["a different currency", { currency: "EUR" }, "currency_mismatch"],
    ["another service", { serviceId: "other001" }, "service_mismatch"],
    ["an unknown order", { control: "ord_does-not-exist" }, "unknown_order"],
    ["no order id", { control: null }, "unknown_order"],
  ] as const)("acknowledges but does not release %s", async (_name, overrides, reason) => {
    await expect(send(notification(overrides))).resolves.toEqual({ kind: "acknowledged", outcome: "rejected", reason });
    expect(fulfilled).toHaveLength(0);
    expect(orders.get(order.id)?.status).toBe("awaiting_payment");
  });

  it("treats 1.0 and 1.00 as the same amount", async () => {
    await expect(send(notification({ value: "1.0" }))).resolves.toMatchObject({ outcome: "fulfilled" });
  });

  it.each([
    "transaction_confirmed",
    "transaction_failure",
    "transaction_expired",
    "transaction_fraud_possibility",
  ])("keeps the order open on %s", async (status) => {
    await expect(send(notification({ status }))).resolves.toMatchObject({ outcome: "ignored" });
    expect(orders.get(order.id)?.status).toBe("awaiting_payment");
  });

  it("acknowledges notification types it does not handle", async () => {
    const payload: Record<string, unknown> = {
      type: "ipn:test",
      notification_id: "n-2",
      date: "2026-12-16T12:00:00+01:00",
      data: { service_id: SERVICE_ID, nonce: "abc" },
    };
    payload.signature = signNotification(payload, IPN_KEY);
    await expect(send(payload)).resolves.toMatchObject({ kind: "acknowledged", outcome: "ignored" });
  });
});
