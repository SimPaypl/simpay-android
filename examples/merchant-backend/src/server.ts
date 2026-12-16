import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ClientIpResolver } from "./clientIp.js";
import type { Config } from "./config.js";
import { BodyTooLargeError, bearerToken, readBody, sendError, sendJson, sendText } from "./http.js";
import { createIpnHandler } from "./ipn.js";
import type { Logger } from "./log.js";
import { type MobileSession, SessionUnavailableError } from "./mobileSession.js";
import { formatMinorUnits } from "./money.js";
import { CATALOG, type Order, type OrderStore } from "./orders.js";
import { RateLimiter } from "./rateLimit.js";

/**
 * The merchant backend the Android app talks to.
 *
 *   POST /orders                      create an order; the price comes from the server
 *   GET  /orders/{id}                 order state, as decided by the IPN
 *   POST /orders/{id}/mobile-session  short lived SimPay token for paying that order
 *   POST /ipn                         SimPay notification, the only proof of payment
 *
 * The first three require the user's authentication; /ipn is authenticated by the
 * SimPay signature instead.
 */

export interface MerchantDeps {
  config: Config;
  orders: OrderStore;
  issueSession: () => Promise<MobileSession>;
  fulfil: (order: Order) => void;
  log: Logger;
  now?: () => number;
}

interface User {
  id: string;
  email: string;
}

export function createMerchantServer(deps: MerchantDeps): Server {
  const { config, orders, log } = deps;
  const ipResolver = new ClientIpResolver(config.trustedProxies);
  const minute = 60_000;
  const sessionPerUser = new RateLimiter(config.limits.sessionPerUserPerMinute, minute, deps.now);
  const sessionPerIp = new RateLimiter(config.limits.sessionPerIpPerMinute, minute, deps.now);
  const ordersPerUser = new RateLimiter(config.limits.ordersPerUserPerMinute, minute, deps.now);
  const expectedToken = Buffer.from(config.demoUserToken);

  const handleIpn = createIpnHandler({
    serviceId: config.simpay.serviceId,
    ipnKey: config.simpay.ipnKey,
    validateSourceIp: config.simpay.validateIpnSourceIp,
    orders,
    fulfil: deps.fulfil,
    log,
  });

  /** Replace with your own authentication: sessions, OAuth, JWT. */
  function authenticate(request: IncomingMessage): User | null {
    const token = bearerToken(request);
    if (!token) {
      return null;
    }
    const given = Buffer.from(token);
    if (given.length !== expectedToken.length || !timingSafeEqual(given, expectedToken)) {
      return null;
    }
    return { id: "demo-user", email: "demo@example.com" };
  }

  function clientIp(request: IncomingMessage): string | null {
    return ipResolver.resolve(request.socket.remoteAddress, request.headers["x-forwarded-for"]);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = request.method ?? "GET";

    if (method === "GET" && path === "/health") {
      return sendJson(response, 200, { status: "ok", mode: config.mode });
    }

    if (method === "POST" && path === "/ipn") {
      const result = await handleIpn(await readBody(request), clientIp(request));
      return result.kind === "invalid"
        ? sendText(response, result.httpStatus, result.reason)
        : sendText(response, 200, "OK");
    }

    if (method === "POST" && path === "/orders") {
      const user = authenticate(request);
      if (!user) {
        return sendError(response, 401, "unauthorized");
      }
      const wait = ordersPerUser.hit(user.id);
      if (wait !== null) {
        return sendError(response, 429, "rate_limited", { "Retry-After": String(wait) });
      }
      const body = parseJson(await readBody(request));
      const product = typeof body?.productId === "string" ? CATALOG.get(body.productId) : undefined;
      if (!product) {
        return sendError(response, 400, "unknown_product");
      }
      const order = orders.create(user.id, user.email, product);
      log.info("order.created", { order: order.id });
      return sendJson(response, 201, presentOrder(order, config.simpay.serviceId));
    }

    const orderMatch = /^\/orders\/([^/]+)(\/mobile-session)?$/.exec(path);
    if (orderMatch) {
      const [, orderId, sessionSuffix] = orderMatch;
      if (sessionSuffix && method === "POST") {
        return createSession(request, response, orderId as string);
      }
      if (!sessionSuffix && method === "GET") {
        const user = authenticate(request);
        if (!user) {
          return sendError(response, 401, "unauthorized");
        }
        const order = orders.get(orderId as string);
        // Someone else's order looks exactly like a missing one.
        if (!order || order.userId !== user.id) {
          return sendError(response, 404, "order_not_found");
        }
        return sendJson(response, 200, presentOrder(order, config.simpay.serviceId));
      }
    }

    return sendError(response, 404, "not_found");
  }

  async function createSession(request: IncomingMessage, response: ServerResponse, orderId: string): Promise<void> {
    const ip = clientIp(request);
    if (!ip) {
      return sendError(response, 400, "client_ip_unknown");
    }
    // Per IP first, so a flood of bad tokens is limited too.
    const ipWait = sessionPerIp.hit(ip);
    if (ipWait !== null) {
      return sendError(response, 429, "rate_limited", { "Retry-After": String(ipWait) });
    }

    const user = authenticate(request);
    if (!user) {
      return sendError(response, 401, "unauthorized");
    }
    const userWait = sessionPerUser.hit(user.id);
    if (userWait !== null) {
      return sendError(response, 429, "rate_limited", { "Retry-After": String(userWait) });
    }

    const order = orders.get(orderId);
    if (!order || order.userId !== user.id) {
      return sendError(response, 404, "order_not_found");
    }
    if (order.status !== "awaiting_payment") {
      return sendError(response, 409, "order_not_payable");
    }

    let session: MobileSession;
    try {
      session = await deps.issueSession();
    } catch (error) {
      if (error instanceof SessionUnavailableError) {
        log.warn("session.unavailable", { order: order.id, reason: error.message });
        return sendError(response, 502, "session_unavailable");
      }
      throw error;
    }

    // The token is returned, never logged.
    log.info("session.issued", { order: order.id });
    return sendJson(response, 200, { token: session.token, expiresAt: session.expiresAt, payerIp: ip });
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (error instanceof BodyTooLargeError) {
        return sendError(response, 413, "body_too_large");
      }
      log.warn("request.failed", { error: error instanceof Error ? error.name : "unknown" });
      if (!response.headersSent) {
        sendError(response, 500, "internal_error");
      }
    });
  });
}

/** `serviceId` is public: the app needs it for the SDK URLs, never the keys. */
function presentOrder(order: Order, serviceId: string) {
  return {
    orderId: order.id,
    serviceId,
    status: order.status,
    description: order.description,
    amount: formatMinorUnits(order.amount),
    currency: order.currency,
    customerEmail: order.customerEmail,
  };
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
