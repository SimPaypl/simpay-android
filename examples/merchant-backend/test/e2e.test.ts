import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STUB_REJECTED_BLIK_CODE } from "../src/stub/simpayStub.js";
import { auth, postJson, type Stack, startStack } from "./helpers.js";

/**
 * The whole flow against the SimPay stub, making the same HTTP calls the Android app
 * and SDK make. No real API, no money.
 */

let stack: Stack;

beforeEach(async () => {
  stack = await startStack();
});

afterEach(async () => {
  await stack.stop();
});

interface OrderBody {
  orderId: string;
  status: string;
  amount: string;
  currency: string;
  description: string;
  customerEmail: string;
}

async function createOrder(): Promise<OrderBody> {
  return (await (await postJson(`${stack.merchantUrl}/orders`, { productId: "headphones" }, auth)).json()) as OrderBody;
}

async function getOrder(orderId: string): Promise<OrderBody> {
  return (await (await fetch(`${stack.merchantUrl}/orders/${orderId}`, { headers: auth })).json()) as OrderBody;
}

async function openSession(orderId: string): Promise<{ token: string; payerIp: string; expiresAt: string }> {
  const response = await postJson(`${stack.merchantUrl}/orders/${orderId}/mobile-session`, {}, auth);
  expect(response.status).toBe(200);
  return (await response.json()) as { token: string; payerIp: string; expiresAt: string };
}

/** What the SDK sends to POST /payment/{serviceId}/transactions. */
async function createTransaction(token: string, order: OrderBody, payerIp: string, channel: string, amount?: number) {
  const response = await postJson(
    `${stack.stubUrl}/payment/${stack.serviceId}/transactions`,
    {
      amount: amount ?? Number(order.amount),
      currency: order.currency,
      description: order.description,
      control: order.orderId,
      directChannel: channel,
      customer: { email: order.customerEmail, ip: payerIp, countryCode: "PL" },
      antifraud: { useragent: "Mozilla/5.0 (Linux; Android 15)" },
      returns: {
        success: "simpay-demo://payment-return?result=success",
        failure: "simpay-demo://payment-return?result=failure",
      },
    },
    { Authorization: `Bearer ${token}` },
  );
  return {
    status: response.status,
    body: (await response.json()) as { data: { transactionId: string; redirectUrl: string } },
  };
}

const submitBlik = (token: string, transactionId: string, code: string) =>
  postJson(
    `${stack.stubUrl}/payment/${stack.serviceId}/blik/level0/${transactionId}`,
    { ticket: { T6: code } },
    { Authorization: `Bearer ${token}` },
  );

async function transactionStatus(token: string, transactionId: string): Promise<string> {
  const response = await fetch(`${stack.stubUrl}/payment/${stack.serviceId}/mobile-sdk/transactions/${transactionId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return ((await response.json()) as { data: { status: string } }).data.status;
}

describe("order → session → BLIK → IPN", () => {
  it("marks the order paid from the notification and releases it once", async () => {
    const order = await createOrder();
    const session = await openSession(order.orderId);
    expect(session.token).toMatch(/^mobsdk_/);

    const channels = await fetch(`${stack.stubUrl}/payment/${stack.serviceId}/mobile-sdk/channels`, {
      headers: { Authorization: `Bearer ${session.token}` },
    });
    expect(channels.status).toBe(200);

    const { status, body } = await createTransaction(session.token, order, session.payerIp, "blik-level0");
    expect(status).toBe(201);
    expect(body.data.redirectUrl).toMatch(/^https:\/\//);

    // Until the notification arrives the order is open, whatever the app shows.
    expect((await getOrder(order.orderId)).status).toBe("awaiting_payment");

    expect((await submitBlik(session.token, body.data.transactionId, "123456")).status).toBe(204);
    await stack.stub.idle();

    expect(await transactionStatus(session.token, body.data.transactionId)).toBe("transaction_paid");
    expect((await getOrder(order.orderId)).status).toBe("paid");
    // The stub delivers each notification twice.
    expect(stack.fulfilled.map((o) => o.id)).toEqual([order.orderId]);

    // A paid order gets no new session.
    const again = await postJson(`${stack.merchantUrl}/orders/${order.orderId}/mobile-session`, {}, auth);
    expect(again.status).toBe(409);
  });

  it("keeps the order open when the app pays a different amount", async () => {
    const order = await createOrder();
    const session = await openSession(order.orderId);
    // A modified app: the API takes any amount the app sends.
    const { body } = await createTransaction(session.token, order, session.payerIp, "blik-level0", 2);
    await submitBlik(session.token, body.data.transactionId, "123456");
    await stack.stub.idle();

    expect(await transactionStatus(session.token, body.data.transactionId)).toBe("transaction_paid");
    expect((await getOrder(order.orderId)).status).toBe("awaiting_payment");
    expect(stack.fulfilled).toHaveLength(0);
  });

  it("keeps the order open after a rejected BLIK code", async () => {
    const order = await createOrder();
    const session = await openSession(order.orderId);
    const { body } = await createTransaction(session.token, order, session.payerIp, "blik-level0");

    expect((await submitBlik(session.token, body.data.transactionId, STUB_REJECTED_BLIK_CODE)).status).toBe(409);
    await stack.stub.idle();

    expect(await transactionStatus(session.token, body.data.transactionId)).toBe("transaction_failure");
    expect((await getOrder(order.orderId)).status).toBe("awaiting_payment");
  });

  it("pays a redirect channel without a browser", async () => {
    const order = await createOrder();
    const session = await openSession(order.orderId);
    await createTransaction(session.token, order, session.payerIp, "stub-bank");
    await stack.stub.idle();

    expect((await getOrder(order.orderId)).status).toBe("paid");
    expect(stack.fulfilled).toHaveLength(1);
  });
});

describe("SimPay stub", () => {
  it("refuses mobile endpoints without a session token", async () => {
    const response = await fetch(`${stack.stubUrl}/payment/${stack.serviceId}/mobile-sdk/channels`);
    expect(response.status).toBe(401);
  });

  it("refuses the session endpoint without the API key", async () => {
    const response = await postJson(
      `${stack.stubUrl}/payment/${stack.serviceId}/mobile-sdk/session`,
      {},
      {
        Authorization: "Bearer mobsdk_not_an_api_key",
      },
    );
    expect(response.status).toBe(401);
  });
});
