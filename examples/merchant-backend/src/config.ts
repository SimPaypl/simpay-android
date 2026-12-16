/**
 * Server configuration, read from the environment only.
 *
 * Two modes:
 * - `stub` (default): talks to the local SimPay stub, uses throwaway keys and moves no
 *   money. Safe for local runs and CI.
 * - `real`: talks to the real SimPay API. Every secret must be set explicitly.
 *
 * Secrets live here and nowhere else: never in the app, never in logs.
 */

export type Mode = "stub" | "real";

export interface Config {
  mode: Mode;
  host: string;
  port: number;
  stubPort: number;
  simpay: {
    apiBaseUrl: string;
    serviceId: string;
    apiKey: string;
    ipnKey: string;
    /** Check the IPN source address against the SimPay allowlist (see README: fail-open). */
    validateIpnSourceIp: boolean;
  };
  /**
   * Stand-in for your real user authentication. The app sends it as
   * `Authorization: Bearer <token>`; replace with your own sessions or JWTs.
   */
  demoUserToken: string;
  /** Proxies whose X-Forwarded-For is believed. IPs or CIDR ranges, comma separated. */
  trustedProxies: string[];
  limits: {
    sessionPerUserPerMinute: number;
    sessionPerIpPerMinute: number;
    ordersPerUserPerMinute: number;
  };
}

export const STUB_DEFAULTS = {
  serviceId: "stub0001",
  apiKey: "stub-api-key-not-a-secret",
  ipnKey: "stub-ipn-key-not-a-secret",
  demoUserToken: "demo-user-token-not-a-secret",
} as const;

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = parseMode(env.SIMPAY_MODE);
  const port = parsePort(env.PORT, 8080, "PORT");
  const stubPort = parsePort(env.STUB_PORT, 8081, "STUB_PORT");

  const common = {
    host: env.HOST?.trim() || "127.0.0.1",
    port,
    stubPort,
    trustedProxies: parseList(env.TRUSTED_PROXIES),
    limits: {
      sessionPerUserPerMinute: 5,
      sessionPerIpPerMinute: 20,
      ordersPerUserPerMinute: 20,
    },
  };

  if (mode === "stub") {
    return {
      ...common,
      mode,
      simpay: {
        apiBaseUrl: `http://127.0.0.1:${stubPort}`,
        serviceId: STUB_DEFAULTS.serviceId,
        apiKey: STUB_DEFAULTS.apiKey,
        ipnKey: STUB_DEFAULTS.ipnKey,
        validateIpnSourceIp: false,
      },
      demoUserToken: env.DEMO_USER_TOKEN?.trim() || STUB_DEFAULTS.demoUserToken,
    };
  }

  const config: Config = {
    ...common,
    mode,
    simpay: {
      apiBaseUrl: env.SIMPAY_API_BASE_URL?.trim() || "https://api.simpay.pl",
      serviceId: required(env, "SIMPAY_SERVICE_ID"),
      apiKey: required(env, "SIMPAY_API_KEY"),
      ipnKey: required(env, "SIMPAY_IPN_KEY"),
      validateIpnSourceIp: env.SIMPAY_IPN_VALIDATE_SOURCE_IP === "true",
    },
    demoUserToken: required(env, "DEMO_USER_TOKEN"),
  };

  return config;
}

function parseMode(raw: string | undefined): Mode {
  const value = raw?.trim() || "stub";
  if (value !== "stub" && value !== "real") {
    throw new ConfigError(`SIMPAY_MODE must be "stub" or "real", got "${value}"`);
  }
  return value;
}

function parsePort(raw: string | undefined, fallback: number, name: string): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`${name} must be a port number`);
  }
  return port;
}

function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    // The name only, never a value.
    throw new ConfigError(`${name} is required in real mode`);
  }
  return value;
}
