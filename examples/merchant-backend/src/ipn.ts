import { SimPayClient, SimPayIpnError } from "@simpay/typescript";
import type { Logger } from "./log.js";
import { parseMinorUnits } from "./money.js";
import type { Order, OrderStore } from "./orders.js";

/**
 * Handles SimPay payment notifications (IPN).
 *
 * This is the only place that decides an order is paid. Neither the app nor the SDK
 * result can: the amount, currency and order id in a transaction are whatever the app
 * sent, so a modified app can pay 1 PLN "for" a 500 PLN order. The notification is
 * signed by SimPay and reports what was actually paid; we compare it with our order.
 */

export interface IpnHandlerOptions {
  serviceId: string;
  ipnKey: string;
  /** Pass the source IP to `@simpay/typescript` for the allowlist check. */
  validateSourceIp: boolean;
  orders: OrderStore;
  /** Release the goods. Called exactly once per order. */
  fulfil: (order: Order) => void;
  log: Logger;
}

export type IpnResult =
  /** Not from SimPay: bad signature, shape or source. Answer with an error. */
  | { kind: "invalid"; httpStatus: 400 | 403; reason: string }
  /** Authentic. Answer `OK` whatever we decided, or SimPay keeps resending it. */
  | { kind: "acknowledged"; outcome: "fulfilled" | "duplicate" | "ignored" | "rejected"; reason?: string };

export function createIpnHandler(options: IpnHandlerOptions) {
  // Only `notifications` is used; the API key is not needed for verification.
  const simpay = new SimPayClient({
    api: { password: "unused-for-ipn-verification" },
    service: { id: options.serviceId },
    ipn: { signatureKey: options.ipnKey, validateSourceIp: options.validateSourceIp },
  });
  const { log } = options;

  return async (rawBody: string, sourceIp: string | null): Promise<IpnResult> => {
    let payload: unknown;
    try {
      // Verify exactly what arrived: the signature covers the values in their
      // original order, so no re-serialised or validated copy may be used.
      payload = JSON.parse(rawBody);
    } catch {
      return { kind: "invalid", httpStatus: 400, reason: "malformed_json" };
    }

    try {
      await simpay.notifications.payment.verify({
        payload,
        // undefined skips the allowlist check entirely.
        sourceIp: options.validateSourceIp ? (sourceIp ?? "") : undefined,
      });
    } catch (error) {
      if (error instanceof SimPayIpnError) {
        const reason = error.message;
        log.warn("ipn.invalid", { reason });
        return { kind: "invalid", httpStatus: reason === "IP_ADDRESS_NOT_WHITELISTED" ? 403 : 400, reason };
      }
      throw error;
    }

    const notification = payload as { type: string; notification_id: string; data: Record<string, unknown> };
    const ref = { notification: notification.notification_id, type: notification.type };

    if (notification.type !== "transaction:status_changed") {
      // ipn:test, refunds, BLIK ticket updates: acknowledged, nothing to release.
      log.info("ipn.ignored", { ...ref, reason: "type_not_handled" });
      return { kind: "acknowledged", outcome: "ignored", reason: "type_not_handled" };
    }

    const decision = decide(notification.data, options);
    if (decision.kind === "reject") {
      log.warn("ipn.rejected", { ...ref, reason: decision.reason, order: decision.orderId });
      return { kind: "acknowledged", outcome: "rejected", reason: decision.reason };
    }
    if (decision.kind === "ignore") {
      log.info("ipn.ignored", { ...ref, reason: decision.reason, order: decision.orderId });
      return { kind: "acknowledged", outcome: "ignored", reason: decision.reason };
    }

    const result = options.orders.markPaid(decision.order.id, decision.transactionId);
    switch (result?.kind) {
      case "paid":
        options.fulfil(result.order);
        log.info("order.paid", { ...ref, order: result.order.id, transaction: decision.transactionId });
        return { kind: "acknowledged", outcome: "fulfilled" };
      case "duplicate":
        log.info("ipn.duplicate", { ...ref, order: result.order.id, transaction: decision.transactionId });
        return { kind: "acknowledged", outcome: "duplicate" };
      case "already_paid_by_other":
        // A second, separate payment for the same order: never release twice, refund it.
        log.warn("ipn.second_payment", {
          ...ref,
          order: result.order.id,
          transaction: decision.transactionId,
          paidBy: result.order.paidBy,
        });
        return { kind: "acknowledged", outcome: "rejected", reason: "order_already_paid" };
      default:
        return { kind: "acknowledged", outcome: "rejected", reason: "unknown_order" };
    }
  };
}

type Decision =
  | { kind: "pay"; order: Order; transactionId: string }
  | { kind: "ignore"; reason: string; orderId?: string }
  | { kind: "reject"; reason: string; orderId?: string };

function decide(data: Record<string, unknown>, options: IpnHandlerOptions): Decision {
  const transactionId = typeof data.id === "string" ? data.id : null;
  const control = typeof data.control === "string" ? data.control : null;
  const orderId = control ?? undefined;

  if (data.service_id !== options.serviceId) {
    return { kind: "reject", reason: "service_mismatch", orderId };
  }
  if (data.status !== "transaction_paid") {
    // Pending, failed, expired: the order stays open, the payer may try again.
    return { kind: "ignore", reason: `status_${String(data.status)}`, orderId };
  }
  if (!transactionId) {
    return { kind: "reject", reason: "missing_transaction_id", orderId };
  }

  const order = control ? options.orders.get(control) : undefined;
  if (!order) {
    return { kind: "reject", reason: "unknown_order", orderId };
  }

  const amount = isRecord(data.amount) ? data.amount : {};
  if (amount.original_currency !== order.currency) {
    return { kind: "reject", reason: "currency_mismatch", orderId };
  }
  if (parseMinorUnits(amount.original_value) !== order.amount) {
    return { kind: "reject", reason: "amount_mismatch", orderId };
  }

  return { kind: "pay", order, transactionId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
