import { createHash } from "node:crypto";

export interface Principal {
  id: string;
  maxConcurrent: number;
  rps: number;
  capabilities: string[];
  tenant?: string;
}

export interface KeyStore {
  lookup(hashedKey: string): Promise<Principal | undefined>;
}

export interface ApiKeySeed {
  key: string;
  principal: string;
  maxConcurrent: number;
  rps: number;
  capabilities?: string[];
  tenant?: string;
}

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export class InMemoryKeyStore implements KeyStore {
  private byHash = new Map<string, Principal>();

  constructor(seeds: ApiKeySeed[]) {
    for (const s of seeds) {
      this.byHash.set(hashKey(s.key), {
        id: s.principal,
        maxConcurrent: s.maxConcurrent,
        rps: s.rps,
        capabilities: s.capabilities ?? [],
        tenant: s.tenant,
      });
    }
  }

  async lookup(hashedKey: string): Promise<Principal | undefined> {
    return this.byHash.get(hashedKey);
  }
}
