import { BlockList, isIP } from "node:net";

/**
 * Works out the address of the client that called us.
 *
 * The TCP peer is the only address nobody can forge. `X-Forwarded-For` is just a
 * header: any client can send one. It is read only when the peer itself is one of
 * the proxies you listed in `TRUSTED_PROXIES`, and then from the right: each trusted
 * proxy appends the address it saw, so the first untrusted entry from the right is
 * the client. Anything left of it may have been written by the client and is ignored.
 */
export class ClientIpResolver {
  private readonly trusted = new BlockList();
  private readonly hasTrusted: boolean;

  constructor(trustedProxies: string[]) {
    for (const entry of trustedProxies) {
      addRule(this.trusted, entry);
    }
    this.hasTrusted = trustedProxies.length > 0;
  }

  resolve(peerAddress: string | undefined, forwardedFor: string | string[] | undefined): string | null {
    const peer = normalize(peerAddress);
    if (!peer) {
      return null;
    }
    if (!this.hasTrusted || !this.isTrusted(peer)) {
      return peer;
    }

    // Several headers are joined, as RFC 7230 allows.
    const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
    const hops = header
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);

    for (let index = hops.length - 1; index >= 0; index--) {
      const hop = normalize(hops[index]);
      if (!hop) {
        // A malformed hop means the chain cannot be trusted past this point.
        return peer;
      }
      if (!this.isTrusted(hop)) {
        return hop;
      }
    }
    // Every hop was one of our proxies: the request started inside our network.
    return peer;
  }

  private isTrusted(address: string): boolean {
    return this.trusted.check(address, family(address));
  }
}

function normalize(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  let value = raw.trim();
  // IPv4 seen through an IPv6 socket.
  if (value.toLowerCase().startsWith("::ffff:") && isIP(value.slice(7)) === 4) {
    value = value.slice(7);
  }
  return isIP(value) === 0 ? null : value;
}

function family(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 6 ? "ipv6" : "ipv4";
}

function addRule(list: BlockList, entry: string): void {
  const [address, prefix] = entry.split("/");
  const kind = isIP(address ?? "");
  if (kind === 0) {
    throw new Error(`Not an IP address or CIDR range: ${entry}`);
  }
  const type = kind === 6 ? "ipv6" : "ipv4";
  if (prefix === undefined) {
    list.addAddress(address as string, type);
    return;
  }
  const bits = Number(prefix);
  if (!Number.isInteger(bits) || bits < 0 || bits > (kind === 6 ? 128 : 32)) {
    throw new Error(`Invalid CIDR prefix: ${entry}`);
  }
  list.addSubnet(address as string, bits, type);
}
