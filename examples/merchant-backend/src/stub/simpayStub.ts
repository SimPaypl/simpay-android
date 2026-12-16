import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bearerToken, readBody, sendError, sendJson } from "../http.js";
import type { Logger } from "../log.js";
import { signNotification } from "./ipnSignature.js";

/**
 * LOCAL STAND-IN FOR THE SIMPAY API. No money moves, nothing leaves this machine.
 *
 * Answers the endpoints the backend and the Android SDK call, in the shapes the SDK
 * parses, and sends a signed notification to the backend once a transaction is paid:
 *
 * - BLIK: any six digits pay after a moment; `000000` is rejected by the "bank".
 * - other channels: the payment page cannot be opened locally, so the transaction
 *   pays itself shortly after creation. Close the browser tab to return to the app.
 *
 * Each notification is delivered twice by default, as the real API may do, so a
 * local run shows the backend releasing the order only once.
 *
 * The transaction keeps the amount, currency and `control` the app sent, exactly
 * like the real API: a tampered app is caught by the backend, not here.
 */

export interface StubOptions {
  serviceId: string;
  apiKey: string;
  ipnKey: string;
  /** Where notifications go, e.g. http://127.0.0.1:8080/ipn */
  ipnUrl: string;
  ipnDeliveries?: number;
  blikPaidAfterMs?: number;
  redirectPaidAfterMs?: number;
  tokenTtlMs?: number;
  log: Logger;
}

export const STUB_REJECTED_BLIK_CODE = "000000";

interface StubTransaction {
  id: string;
  amount: string;
  currency: string;
  control: string | null;
  channel: string;
  status: string;
  createdAt: Date;
}

const BLIK_CHANNELS = new Set(["blik", "blik-level0"]);

const CHANNELS = [
  {
    id: "blik",
    name: "BLIK",
    type: "blik",
    img: "https://cdn.simpay.pl/payment_providers/blik/blik-normal.svg",
    currencies: ["PLN"],
    amount: { min: "1.00", max: "20000.00" },
  },
  {
    id: "stub-bank",
    name: "Bank (stub)",
    type: "transfer",
    img: "https://img.simpay.pl/transfer/banks/mbank.png",
    currencies: ["PLN"],
    amount: { min: "1.00", max: "100000.00" },
  },
];

export interface SimPayStub {
  server: Server;
  /** Resolves once every scheduled payment and notification has finished. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

export function createSimPayStub(options: StubOptions): SimPayStub {
  const tokens = new Map<string, number>();
  const transactions = new Map<string, StubTransaction>();
  const timers = new Set<NodeJS.Timeout>();
  const pending = new Set<Promise<void>>();
  const { log } = options;
  const servicePrefix = `/payment/${options.serviceId}`;

  function track(work: Promise<void>): void {
    pending.add(work);
    work.finally(() => pending.delete(work));
  }

  function schedule(delayMs: number, action: () => Promise<void>): void {
    track(
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          action().finally(resolve);
        }, delayMs);
        timers.add(timer);
      }),
    );
  }

  function validToken(request: IncomingMessage): boolean {
    const token = bearerToken(request);
    const expiresAt = token ? tokens.get(token) : undefined;
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  async function settle(transaction: StubTransaction, status: string): Promise<void> {
    transaction.status = status;
    if (status !== "transaction_paid") {
      return;
    }
    const deliveries = options.ipnDeliveries ?? 2;
    for (let attempt = 1; attempt <= deliveries; attempt++) {
      await deliverIpn(transaction, attempt);
    }
  }

  async function deliverIpn(transaction: StubTransaction, attempt: number): Promise<void> {
    const now = new Date().toISOString();
    // Field order matches the real notification; the signature depends on it.
    const payload: Record<string, unknown> = {
      type: "transaction:status_changed",
      notification_id: randomUUID(),
      date: now,
      data: {
        id: transaction.id,
        payer_transaction_id: `stub-${transaction.id.slice(0, 8)}`,
        service_id: options.serviceId,
        status: transaction.status,
        amount: {
          final_currency: transaction.currency,
          final_value: transaction.amount,
          original_currency: transaction.currency,
          original_value: transaction.amount,
          commission_system: null,
          commission_partner: null,
          commission_currency: null,
        },
        control: transaction.control,
        payment: { channel: transaction.channel, type: transaction.channel === "stub-bank" ? "transfer" : "blik" },
        customer: { country_code: "PL" },
        paid_at: now,
        created_at: transaction.createdAt.toISOString(),
      },
    };
    payload.signature = signNotification(payload, options.ipnKey);

    try {
      const response = await fetch(options.ipnUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5_000),
      });
      log.info("stub.ipn_delivered", { transaction: transaction.id, attempt, status: response.status });
    } catch {
      log.warn("stub.ipn_failed", { transaction: transaction.id, attempt });
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = request.method ?? "GET";

    if (!path.startsWith(`${servicePrefix}/`)) {
      return sendJson(response, 404, { success: false, message: "Service not found" });
    }
    const rest = path.slice(servicePrefix.length);

    if (method === "POST" && rest === "/mobile-sdk/session") {
      if (bearerToken(request) !== options.apiKey) {
        return sendJson(response, 401, { success: false, message: "Unauthenticated." });
      }
      const ttl = options.tokenTtlMs ?? 15 * 60_000;
      const token = `mobsdk_stub_${randomBytes(24).toString("hex")}`;
      tokens.set(token, Date.now() + ttl);
      return sendJson(response, 200, {
        success: true,
        data: { token, token_type: "Bearer", expires_at: new Date(Date.now() + ttl).toISOString() },
      });
    }

    if (!validToken(request)) {
      return sendJson(response, 401, { success: false, message: "Unauthenticated." });
    }

    if (method === "GET" && rest === "/mobile-sdk/channels") {
      return sendJson(response, 200, { success: true, data: CHANNELS });
    }

    if (method === "POST" && rest === "/transactions") {
      return createTransaction(await readBody(request), response);
    }

    const blik = /^\/blik\/level0\/([0-9a-f-]{36})$/.exec(rest);
    if (method === "POST" && blik) {
      const transaction = transactions.get(blik[1] as string);
      if (!transaction || !BLIK_CHANNELS.has(transaction.channel)) {
        return sendJson(response, 404, { success: false, message: "Transaction not found" });
      }
      const body = parseObject(await readBody(request));
      const ticket = parseObject(body?.ticket);
      const code = typeof ticket?.T6 === "string" ? ticket.T6 : "";
      if (!/^\d{6}$/.test(code)) {
        return sendJson(response, 422, { success: false, errors: { "ticket.T6": ["Invalid code"] } });
      }
      if (code === STUB_REJECTED_BLIK_CODE) {
        transaction.status = "transaction_failure";
        return sendJson(response, 409, { success: false, message: "Code rejected" });
      }
      transaction.status = "transaction_confirmed";
      schedule(options.blikPaidAfterMs ?? 1_500, () => settle(transaction, "transaction_paid"));
      response.writeHead(204).end();
      return;
    }

    const status = /^\/mobile-sdk\/transactions\/([0-9a-f-]{36})$/.exec(rest);
    if (method === "GET" && status) {
      const transaction = transactions.get(status[1] as string);
      if (!transaction) {
        return sendJson(response, 404, { success: false, message: "Transaction not found" });
      }
      return sendJson(response, 200, {
        success: true,
        data: { transactionId: transaction.id, status: transaction.status },
      });
    }

    return sendError(response, 404, "not_found");
  }

  function createTransaction(rawBody: string, response: ServerResponse) {
    const body = parseObject(rawBody);
    const errors: Record<string, string[]> = {};

    const amount = body?.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 1) {
      errors.amount = ["The amount must be a number of at least 1."];
    }
    const currency = typeof body?.currency === "string" ? body.currency : "PLN";
    const control = typeof body?.control === "string" ? body.control : null;
    if (control !== null && control.length > 128) {
      errors.control = ["The control may not be greater than 128 characters."];
    }
    const channel = typeof body?.directChannel === "string" ? body.directChannel : null;
    if (channel === null) {
      errors.directChannel = ["The stub supports direct channels only."];
    }
    if (Object.keys(errors).length > 0) {
      return sendJson(response, 422, { success: false, message: "The given data was invalid.", errors });
    }

    const transaction: StubTransaction = {
      id: randomUUID(),
      amount: (amount as number).toFixed(2),
      currency,
      control,
      channel: channel as string,
      status: "transaction_new",
      createdAt: new Date(),
    };
    transactions.set(transaction.id, transaction);

    if (!BLIK_CHANNELS.has(transaction.channel)) {
      schedule(options.redirectPaidAfterMs ?? 3_000, () => settle(transaction, "transaction_paid"));
    }
    log.info("stub.transaction_created", { transaction: transaction.id, channel: transaction.channel });

    return sendJson(response, 201, {
      success: true,
      data: {
        transactionId: transaction.id,
        // https, as the SDK demands. `.invalid` never resolves: close the tab to return.
        redirectUrl: `https://stub-gateway.invalid/pay/${transaction.id}`,
      },
    });
  }

  const server = createServer((request, response) => {
    route(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { success: false, message: "Stub error" });
      }
    });
  });

  return {
    server,
    async idle() {
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
    },
    async close() {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}
