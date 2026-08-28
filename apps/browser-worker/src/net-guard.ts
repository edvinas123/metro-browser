import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

export interface SsrfPolicy {
  allowPrivate: boolean;
  denyHosts: string[];
  allowHosts: string[];
}

export interface UrlGuard {
  assertAllowed(url: string): Promise<void>;
}

export function isBlockedIp(ip: string): boolean {
  const lower = ip.toLowerCase();

  // IPv4-mapped IPv6 (::ffff:a.b.c.d or its canonical hex form ::ffff:a00:1):
  // classify by the embedded IPv4 address. Unrecognized mapped forms fail closed.
  if (lower.startsWith("::ffff:")) {
    const rest = lower.slice("::ffff:".length);
    let v4: string | undefined;
    if (rest.includes(".")) {
      v4 = rest;
    } else {
      const parts = rest.split(":");
      if (parts.length === 2) {
        const h1 = parseInt(parts[0], 16);
        const h2 = parseInt(parts[1], 16);
        if (Number.isFinite(h1) && Number.isFinite(h2)) {
          v4 = `${(h1 >> 8) & 0xff}.${h1 & 0xff}.${(h2 >> 8) & 0xff}.${h2 & 0xff}`;
        }
      }
    }
    if (v4 && isIP(v4) === 4) return isBlockedIp(v4);
    return true; // unrecognized mapped form → block
  }

  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }

  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fe80")) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  return false;
}

export async function assertHostAllowed(host: string, policy: SsrfPolicy): Promise<void> {
  const h = host.toLowerCase();
  const deny = policy.denyHosts.map((s) => s.toLowerCase());
  const allow = policy.allowHosts.map((s) => s.toLowerCase());
  if (deny.includes(h)) {
    throw new BlockedUrlError(`host is denied: ${host}`);
  }
  if (allow.includes(h)) return;
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.length === 0) {
    throw new BlockedUrlError(`host did not resolve: ${host}`);
  }
  if (!policy.allowPrivate) {
    for (const ip of addrs) {
      if (isBlockedIp(ip)) {
        throw new BlockedUrlError(`host resolves to a blocked address: ${host} -> ${ip}`);
      }
    }
  }
}

export function createUrlGuard(policy: SsrfPolicy): UrlGuard {
  return {
    async assertAllowed(url: string): Promise<void> {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new BlockedUrlError(`invalid url: ${url}`);
      }
      if (parsed.protocol === "data:" || parsed.protocol === "about:") return;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new BlockedUrlError(`scheme not allowed: ${url}`);
      }
      const host = parsed.hostname.replace(/^\[/, "").replace(/\]$/, "");
      await assertHostAllowed(host, policy);
    },
  };
}
