/**
 * Amounts are kept as integer minor units, never as floating point.
 *
 * The IPN carries amounts as decimal strings such as "49.99"; comparing them as
 * numbers would let 0.1 + 0.2 style rounding decide whether an order is paid.
 */

const DECIMAL = /^(\d{1,12})(?:\.(\d{1,2}))?$/;

/** "49.99" -> 4999n. Returns null for anything that is not a plain decimal amount. */
export function parseMinorUnits(value: unknown): bigint | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = DECIMAL.exec(value.trim());
  if (!match) {
    return null;
  }
  const whole = BigInt(match[1] as string);
  const fraction = BigInt((match[2] ?? "").padEnd(2, "0"));
  return whole * 100n + fraction;
}

/** 4999n -> "49.99" */
export function formatMinorUnits(amount: bigint): string {
  const whole = amount / 100n;
  const fraction = (amount % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction}`;
}
