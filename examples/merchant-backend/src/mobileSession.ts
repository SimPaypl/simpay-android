/**
 * Exchanges the merchant API key for a short lived mobile SDK token.
 *
 * A plain `fetch` on purpose: `@simpay/typescript` has no method for this endpoint
 * yet, and the example does not extend it.
 *
 * Response, as returned by the API:
 *   { "success": true,
 *     "data": { "token": "mobsdk_…", "token_type": "Bearer", "expires_at": "2026-08-12T13:28:16+02:00" } }
 *
 * `token_type` is ignored: the Android SDK always sends `Bearer`. The API does not
 * report the caller's IP, so the payer IP comes from our own connection to the app.
 */

export interface MobileSession {
  token: string;
  expiresAt: string;
}

export class SessionUnavailableError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

export interface SessionClientOptions {
  apiBaseUrl: string;
  serviceId: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export function createSessionClient(options: SessionClientOptions): () => Promise<MobileSession> {
  const doFetch = options.fetch ?? fetch;
  const url = `${options.apiBaseUrl.replace(/\/+$/, "")}/payment/${encodeURIComponent(options.serviceId)}/mobile-sdk/session`;

  return async () => {
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: "{}",
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
    } catch {
      throw new SessionUnavailableError("SimPay session endpoint unreachable");
    }

    // The body is never logged or forwarded: it may echo request details.
    const body: unknown = await response.json().catch(() => null);

    if (!response.ok) {
      throw new SessionUnavailableError(
        `SimPay session endpoint responded with HTTP ${response.status}`,
        response.status,
      );
    }

    const data = isRecord(body) && body.success === true && isRecord(body.data) ? body.data : null;
    const token = data?.token;
    const expiresAt = data?.expires_at;

    if (typeof token !== "string" || !token.startsWith("mobsdk_")) {
      throw new SessionUnavailableError("SimPay session response has no mobsdk_ token");
    }
    if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
      throw new SessionUnavailableError("SimPay session response has no valid expires_at");
    }

    return { token, expiresAt };
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
