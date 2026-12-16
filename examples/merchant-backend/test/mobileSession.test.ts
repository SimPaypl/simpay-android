import { describe, expect, it } from "vitest";
import { createSessionClient, SessionUnavailableError } from "../src/mobileSession.js";

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url);
    seen.init = init;
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const base = { apiBaseUrl: "https://api.example.test/", serviceId: "abc123", apiKey: "secret-key" };

describe("createSessionClient", () => {
  it("posts with the API key and returns token and expiry from the response", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const issue = createSessionClient({
      ...base,
      fetch: fakeFetch(
        200,
        {
          success: true,
          data: { token: "mobsdk_abc.def", token_type: "Bearer", expires_at: "2026-08-12T13:28:16+02:00" },
        },
        seen,
      ),
    });

    await expect(issue()).resolves.toEqual({ token: "mobsdk_abc.def", expiresAt: "2026-08-12T13:28:16+02:00" });
    expect(seen.url).toBe("https://api.example.test/payment/abc123/mobile-sdk/session");
    expect(seen.init?.method).toBe("POST");
    expect((seen.init?.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
  });

  it.each([
    ["HTTP 401", 401, { success: false, message: "Unauthenticated." }],
    ["HTTP 500", 500, { success: false }],
    ["success false", 200, { success: false, data: { token: "mobsdk_x", expires_at: "2026-08-12T13:28:16+02:00" } }],
    ["missing data", 200, { success: true }],
    [
      "token without mobsdk_ prefix",
      200,
      { success: true, data: { token: "abc", expires_at: "2026-08-12T13:28:16+02:00" } },
    ],
    ["invalid expiry", 200, { success: true, data: { token: "mobsdk_x", expires_at: "soon" } }],
  ])("fails on %s", async (_name, status, body) => {
    const issue = createSessionClient({ ...base, fetch: fakeFetch(status, body) });
    await expect(issue()).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("never puts the API key into the error", async () => {
    const issue = createSessionClient({ ...base, fetch: fakeFetch(403, { message: "bad key secret-key" }) });
    const error = await issue().catch((e: Error) => e);
    expect(String((error as Error).message)).not.toContain("secret-key");
  });

  it("reports a network failure as unavailable", async () => {
    const issue = createSessionClient({
      ...base,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    await expect(issue()).rejects.toBeInstanceOf(SessionUnavailableError);
  });
});
