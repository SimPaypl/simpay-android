import { describe, expect, it } from "vitest";
import { ClientIpResolver } from "../src/clientIp.js";

describe("ClientIpResolver", () => {
  it("uses the TCP peer and ignores X-Forwarded-For when no proxy is trusted", () => {
    const resolver = new ClientIpResolver([]);
    expect(resolver.resolve("198.51.100.7", "1.2.3.4")).toBe("198.51.100.7");
  });

  it("ignores X-Forwarded-For sent by a peer that is not a trusted proxy", () => {
    const resolver = new ClientIpResolver(["10.0.0.0/8"]);
    expect(resolver.resolve("203.0.113.9", "1.2.3.4")).toBe("203.0.113.9");
  });

  it("takes the first untrusted hop from the right behind a trusted proxy", () => {
    const resolver = new ClientIpResolver(["10.0.0.0/8"]);
    // The client wrote 6.6.6.6 itself; the proxy appended the address it saw.
    expect(resolver.resolve("10.0.0.2", "6.6.6.6, 93.184.216.34")).toBe("93.184.216.34");
  });

  it("walks through a chain of trusted proxies", () => {
    const resolver = new ClientIpResolver(["10.0.0.0/8", "172.16.0.5"]);
    expect(resolver.resolve("10.0.0.2", "93.184.216.34, 172.16.0.5, 10.1.1.1")).toBe("93.184.216.34");
  });

  it("joins repeated X-Forwarded-For headers", () => {
    const resolver = new ClientIpResolver(["10.0.0.2"]);
    expect(resolver.resolve("10.0.0.2", ["6.6.6.6", "93.184.216.34"])).toBe("93.184.216.34");
  });

  it("stops at a malformed hop instead of reading past it", () => {
    const resolver = new ClientIpResolver(["10.0.0.2"]);
    expect(resolver.resolve("10.0.0.2", "93.184.216.34, not-an-ip")).toBe("10.0.0.2");
  });

  it("falls back to the proxy when the header is missing", () => {
    const resolver = new ClientIpResolver(["10.0.0.2"]);
    expect(resolver.resolve("10.0.0.2", undefined)).toBe("10.0.0.2");
  });

  it("unwraps IPv4 addresses seen through an IPv6 socket", () => {
    const resolver = new ClientIpResolver(["127.0.0.1"]);
    expect(resolver.resolve("::ffff:127.0.0.1", "93.184.216.34")).toBe("93.184.216.34");
  });

  it("rejects an invalid trusted proxy entry at startup", () => {
    expect(() => new ClientIpResolver(["proxy.local"])).toThrow();
    expect(() => new ClientIpResolver(["10.0.0.0/33"])).toThrow();
  });
});
