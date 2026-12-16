import { randomUUID } from "node:crypto";

/**
 * Orders, held in memory for the example. A real shop keeps them in its database and
 * performs [OrderStore.markPaid] as one conditional update (or a transaction with a
 * unique constraint), so two concurrent notifications cannot both release the goods.
 */

export interface Product {
  id: string;
  description: string;
  /** Minor units (grosze). */
  amount: bigint;
  currency: string;
}

/** Prices live on the server. The app only names a product. */
export const CATALOG: ReadonlyMap<string, Product> = new Map([
  ["headphones", { id: "headphones", description: "Słuchawki bezprzewodowe", amount: 100n, currency: "PLN" }],
]);

export type OrderStatus = "awaiting_payment" | "paid";

export interface Order {
  /** Sent to SimPay as `control`; the IPN carries it back. Max 128 characters. */
  id: string;
  userId: string;
  customerEmail: string;
  productId: string;
  description: string;
  amount: bigint;
  currency: string;
  status: OrderStatus;
  /** SimPay transaction that paid the order. */
  paidBy?: string;
  createdAt: Date;
}

export type MarkPaidResult =
  | { kind: "paid"; order: Order }
  | { kind: "duplicate"; order: Order }
  | { kind: "already_paid_by_other"; order: Order };

export class OrderStore {
  private readonly orders = new Map<string, Order>();

  create(userId: string, customerEmail: string, product: Product): Order {
    const order: Order = {
      id: `ord_${randomUUID()}`,
      userId,
      customerEmail,
      productId: product.id,
      description: product.description,
      amount: product.amount,
      currency: product.currency,
      status: "awaiting_payment",
      createdAt: new Date(),
    };
    this.orders.set(order.id, order);
    return order;
  }

  get(id: string): Order | undefined {
    return this.orders.get(id);
  }

  /**
   * The only transition into `paid`. Check and update happen together: in this
   * single threaded store synchronously, in a database as
   * `UPDATE orders SET status='paid', paid_by=? WHERE id=? AND status='awaiting_payment'`.
   */
  markPaid(id: string, transactionId: string): MarkPaidResult | null {
    const order = this.orders.get(id);
    if (!order) {
      return null;
    }
    if (order.status === "paid") {
      return order.paidBy === transactionId ? { kind: "duplicate", order } : { kind: "already_paid_by_other", order };
    }
    order.status = "paid";
    order.paidBy = transactionId;
    return { kind: "paid", order };
  }
}
