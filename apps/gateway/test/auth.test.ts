import { describe, it, expect, beforeAll } from "vitest";
import { SignJWT } from "jose";
import {
  JwtVerifier,
  ApiKeyAuthenticator,
  CompositeAuthenticator,
} from "../src/auth.js";
import { InMemoryKeyStore } from "../src/key-store.js";

const SECRET = "test-secret";
const secretBytes = new TextEncoder().encode(SECRET);

async function makeJwt(sub: string, expDelta = "1h"): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setExpirationTime(expDelta)
    .sign(secretBytes);
}

describe("JwtVerifier", () => {
  it("accepts a valid token and maps sub to principal", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const token = await makeJwt("user-1");
    const p = await v.authenticate(`Bearer ${token}`);
    expect(p).toEqual({ id: "user-1", maxConcurrent: 3, rps: 5, capabilities: [] });
  });

  it("reads capabilities from the caps claim", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const token = await new SignJWT({ caps: ["cdp"] })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-2")
      .setExpirationTime("1h")
      .sign(secretBytes);
    const p = await v.authenticate(`Bearer ${token}`);
    expect(p?.capabilities).toEqual(["cdp"]);
  });

  it("rejects a token signed with the wrong secret", async () => {
    const v = new JwtVerifier("other-secret", { maxConcurrent: 3, rps: 5 });
    const token = await makeJwt("user-1");
    expect(await v.authenticate(`Bearer ${token}`)).toBeUndefined();
  });

  it("returns undefined without a bearer header", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    expect(await v.authenticate(undefined)).toBeUndefined();
  });

  it("reads the tenant claim from a JWT", async () => {
    const v = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const token = await new SignJWT({ tenant: "acme" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-t")
      .setExpirationTime("1h")
      .sign(secretBytes);
    expect((await v.authenticate(`Bearer ${token}`))?.tenant).toBe("acme");
  });
});

describe("ApiKeyAuthenticator", () => {
  it("resolves a known key", async () => {
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 2, rps: 4 },
    ]);
    const a = new ApiKeyAuthenticator(store);
    const p = await a.authenticate("Bearer mb_a");
    expect(p?.id).toBe("team-a");
  });

  it("rejects an unknown key", async () => {
    const a = new ApiKeyAuthenticator(new InMemoryKeyStore([]));
    expect(await a.authenticate("Bearer nope")).toBeUndefined();
  });
});

describe("CompositeAuthenticator", () => {
  let composite: CompositeAuthenticator;
  beforeAll(() => {
    const jwt = new JwtVerifier(SECRET, { maxConcurrent: 3, rps: 5 });
    const store = new InMemoryKeyStore([
      { key: "mb_a", principal: "team-a", maxConcurrent: 2, rps: 4 },
    ]);
    composite = new CompositeAuthenticator(jwt, new ApiKeyAuthenticator(store));
  });

  it("routes a JWT to the verifier", async () => {
    const token = await makeJwt("user-1");
    expect((await composite.authenticate(`Bearer ${token}`))?.id).toBe("user-1");
  });

  it("routes a non-JWT bearer to the api-key authenticator", async () => {
    expect((await composite.authenticate("Bearer mb_a"))?.id).toBe("team-a");
  });

  it("returns undefined when neither matches", async () => {
    expect(await composite.authenticate("Bearer mb_unknown")).toBeUndefined();
  });
});
