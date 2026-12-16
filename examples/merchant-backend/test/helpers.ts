import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type Config, loadConfig, STUB_DEFAULTS } from "../src/config.js";
import { silentLogger } from "../src/log.js";
import { createSessionClient, type MobileSession } from "../src/mobileSession.js";
import { type Order, OrderStore } from "../src/orders.js";
import { createMerchantServer } from "../src/server.js";
import { createSimPayStub, type SimPayStub } from "../src/stub/simpayStub.js";

export const USER_TOKEN = STUB_DEFAULTS.demoUserToken;
export const auth = { Authorization: `Bearer ${USER_TOKEN}` };

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({}), ...overrides };
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export interface MerchantOnly {
  url: string;
  orders: OrderStore;
  fulfilled: Order[];
  sessionCalls: number;
  stop(): Promise<void>;
}

/** Merchant server with a scripted session source, for endpoint tests. */
export async function startMerchant(
  config: Config = testConfig(),
  issueSession: () => Promise<MobileSession> = async () => ({
    token: "mobsdk_test_token",
    expiresAt: "2026-12-16T12:15:00+01:00",
  }),
): Promise<MerchantOnly> {
  const orders = new OrderStore();
  const fulfilled: Order[] = [];
  const handle: MerchantOnly = {
    url: "",
    orders,
    fulfilled,
    sessionCalls: 0,
    stop: async () => close(server),
  };
  const server = createMerchantServer({
    config,
    orders,
    issueSession: () => {
      handle.sessionCalls++;
      return issueSession();
    },
    fulfil: (order) => fulfilled.push(order),
    log: silentLogger,
  });
  handle.url = await listen(server);
  return handle;
}

export interface Stack {
  merchantUrl: string;
  stubUrl: string;
  serviceId: string;
  fulfilled: Order[];
  stub: SimPayStub;
  stop(): Promise<void>;
}

/** Merchant backend wired to the SimPay stub, as `npm start` runs it. */
export async function startStack(): Promise<Stack> {
  const config = testConfig();
  const fulfilled: Order[] = [];
  let stubUrl = "";

  const merchant = createMerchantServer({
    config,
    orders: new OrderStore(),
    issueSession: () =>
      createSessionClient({
        apiBaseUrl: stubUrl,
        serviceId: config.simpay.serviceId,
        apiKey: config.simpay.apiKey,
      })(),
    fulfil: (order) => fulfilled.push(order),
    log: silentLogger,
  });
  const merchantUrl = await listen(merchant);

  const stub = createSimPayStub({
    serviceId: config.simpay.serviceId,
    apiKey: config.simpay.apiKey,
    ipnKey: config.simpay.ipnKey,
    ipnUrl: `${merchantUrl}/ipn`,
    blikPaidAfterMs: 10,
    redirectPaidAfterMs: 10,
    log: silentLogger,
  });
  stubUrl = await listen(stub.server);

  return {
    merchantUrl,
    stubUrl,
    serviceId: config.simpay.serviceId,
    fulfilled,
    stub,
    stop: async () => {
      stub.server.closeAllConnections();
      await stub.close();
      await close(merchant);
    },
  };
}

export async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
