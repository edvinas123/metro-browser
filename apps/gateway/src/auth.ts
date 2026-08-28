import { jwtVerify } from "jose";
import type { KeyStore, Principal } from "./key-store.js";
import { hashKey } from "./key-store.js";

export interface Authenticator {
  authenticate(authHeader: string | undefined): Promise<Principal | undefined>;
}

export interface DefaultLimits {
  maxConcurrent: number;
  rps: number;
}

function bearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, value] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !value) return undefined;
  return value;
}

function looksLikeJwt(token: string): boolean {
  return token.split(".").length === 3;
}

export class JwtVerifier implements Authenticator {
  private readonly secret: Uint8Array;
  constructor(secret: string, private limits: DefaultLimits) {
    this.secret = new TextEncoder().encode(secret);
  }

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token || !looksLikeJwt(token)) return undefined;
    try {
      const { payload } = await jwtVerify(token, this.secret, { algorithms: ["HS256"] });
      if (!payload.sub) return undefined;
      const caps = Array.isArray(payload.caps)
        ? (payload.caps as unknown[]).filter((c): c is string => typeof c === "string")
        : [];
      return {
        id: payload.sub,
        maxConcurrent: this.limits.maxConcurrent,
        rps: this.limits.rps,
        capabilities: caps,
        tenant: typeof payload.tenant === "string" ? payload.tenant : undefined,
      };
    } catch {
      return undefined;
    }
  }
}

export class ApiKeyAuthenticator implements Authenticator {
  constructor(private store: KeyStore) {}

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token) return undefined;
    return this.store.lookup(hashKey(token));
  }
}

export class CompositeAuthenticator implements Authenticator {
  constructor(private jwt: JwtVerifier, private apiKey: ApiKeyAuthenticator) {}

  async authenticate(header: string | undefined): Promise<Principal | undefined> {
    const token = bearer(header);
    if (!token) return undefined;
    return looksLikeJwt(token)
      ? this.jwt.authenticate(header)
      : this.apiKey.authenticate(header);
  }
}
