import { createHash } from "node:crypto";

/**
 * Signs a payment notification the way SimPay does: SHA-256 of every scalar value
 * (depth first, in payload order, `signature` left out) joined with `|`, followed by
 * the IPN key. Scalars are converted as PHP's implode() does.
 *
 * Written independently of `@simpay/typescript` on purpose: the backend verifies with
 * the SDK, so a stub notification that passes proves both sides agree.
 */
export function signNotification(payload: Record<string, unknown>, ipnKey: string): string {
  const values: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(walk);
    } else {
      values.push(phpScalar(value));
    }
  };
  const { signature: _ignored, ...rest } = payload;
  walk(rest);
  values.push(ipnKey);
  return createHash("sha256").update(values.join("|")).digest("hex");
}

function phpScalar(value: unknown): string {
  if (value === null || value === undefined || value === false) {
    return "";
  }
  return value === true ? "1" : String(value);
}
