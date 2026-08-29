# S3 ArtifactStore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a concrete S3/MinIO-backed `ArtifactStore` behind the existing gateway `ArtifactStore` interface, selected by config, so screenshot artifacts persist to object storage while the default stays the in-memory `LocalArtifactStore`.

**Architecture:** New `S3ArtifactStore` in the gateway, depending only on a minimal `S3ClientLike` structural interface (the real `@aws-sdk/client-s3` client is constructed in `server.ts` via dynamic import when `ARTIFACT_STORE=s3`). Gateway-served URL model — `put` uploads, `get(id)` streams bytes back — so the existing `GET /artifacts/:id` route and URL shape are unchanged. Offline unit tests use a hand-rolled stub client; a real-MinIO integration test is gated on `S3_ENDPOINT`.

**Tech Stack:** TypeScript, `@aws-sdk/client-s3` v3, vitest.

**Spec:** `docs/superpowers/specs/2026-08-27-s3-artifact-store-design.md`

---

## Task 1: Gateway config — S3 fields + validation

**Files:**
- Modify: `apps/gateway/src/config.ts`
- Test: `apps/gateway/test/config.test.ts` (append)

- [ ] **Step 1: Write the failing tests**

Append to `apps/gateway/test/config.test.ts` (reuse the existing `loadGatewayConfig` import; add it if the file imports specific symbols):

```ts
import { describe, it, expect } from "vitest";
import { loadGatewayConfig } from "../src/config.js";

describe("S3 artifact store config", () => {
  it("defaults to the local store", () => {
    const c = loadGatewayConfig({});
    expect(c.artifactStore).toBe("local");
    expect(c.s3Bucket).toBe("metro-artifacts");
    expect(c.s3ForcePathStyle).toBe(false);
  });

  it("selects s3 and defaults path-style on when an endpoint is set", () => {
    const c = loadGatewayConfig({
      ARTIFACT_STORE: "s3",
      S3_ENDPOINT: "http://minio:9000",
      S3_ACCESS_KEY_ID: "k",
      S3_SECRET_ACCESS_KEY: "s",
    });
    expect(c.artifactStore).toBe("s3");
    expect(c.s3Endpoint).toBe("http://minio:9000");
    expect(c.s3ForcePathStyle).toBe(true);
  });

  it("allows explicit S3_FORCE_PATH_STYLE override", () => {
    const c = loadGatewayConfig({ ARTIFACT_STORE: "s3", S3_FORCE_PATH_STYLE: "false" });
    expect(c.s3ForcePathStyle).toBe(false);
  });

  it("throws when s3 selected but bucket is empty", () => {
    expect(() => loadGatewayConfig({ ARTIFACT_STORE: "s3", S3_BUCKET: "" })).toThrow(/S3_BUCKET/);
  });

  it("throws when an endpoint is set without credentials", () => {
    expect(() => loadGatewayConfig({ ARTIFACT_STORE: "s3", S3_ENDPOINT: "http://minio:9000" })).toThrow(/credential/i);
  });

  it("allows s3 with no endpoint and no creds (AWS default chain)", () => {
    const c = loadGatewayConfig({ ARTIFACT_STORE: "s3" });
    expect(c.artifactStore).toBe("s3");
    expect(c.s3Endpoint).toBe("");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- config`
Expected: FAIL — `artifactStore`/`s3*` undefined.

- [ ] **Step 3: Implement**

In `apps/gateway/src/config.ts`, add fields to the `GatewayConfig` interface:
```ts
  artifactStore: "local" | "s3";
  s3Bucket: string;
  s3Endpoint: string;
  s3Region: string;
  s3AccessKeyId: string;
  s3SecretAccessKey: string;
  s3ForcePathStyle: boolean;
```
In `loadGatewayConfig`, before the `return`, compute and validate:
```ts
  const artifactStore = env.ARTIFACT_STORE === "s3" ? "s3" : "local";
  const s3Bucket = env.S3_BUCKET ?? "metro-artifacts";
  const s3Endpoint = env.S3_ENDPOINT ?? "";
  const s3AccessKeyId = env.S3_ACCESS_KEY_ID ?? "";
  const s3SecretAccessKey = env.S3_SECRET_ACCESS_KEY ?? "";
  const s3ForcePathStyle =
    env.S3_FORCE_PATH_STYLE !== undefined && env.S3_FORCE_PATH_STYLE !== ""
      ? env.S3_FORCE_PATH_STYLE === "true"
      : s3Endpoint !== "";
  if (artifactStore === "s3") {
    if (!s3Bucket) throw new Error("ARTIFACT_STORE=s3 requires S3_BUCKET");
    if (s3Endpoint && (!s3AccessKeyId || !s3SecretAccessKey)) {
      throw new Error("S3_ENDPOINT requires S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (credentials)");
    }
  }
```
Add to the returned object:
```ts
    artifactStore,
    s3Bucket,
    s3Endpoint,
    s3Region: env.S3_REGION ?? "us-east-1",
    s3AccessKeyId,
    s3SecretAccessKey,
    s3ForcePathStyle,
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- config`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/gateway/src/config.ts apps/gateway/test/config.test.ts
git commit -m "feat(gateway): S3 artifact-store config fields + validation"
```

---

## Task 2: `S3ArtifactStore` module + offline unit tests

**Files:**
- Modify: `apps/gateway/package.json` (add `@aws-sdk/client-s3`)
- Create: `apps/gateway/src/s3-artifact-store.ts`
- Test: `apps/gateway/test/s3-artifact-store.test.ts`

- [ ] **Step 1: Add the dependency**

Run: `npm install --workspace @metro/gateway @aws-sdk/client-s3@^3`
Expected: `@aws-sdk/client-s3` added to `apps/gateway/package.json` dependencies.

- [ ] **Step 2: Write the failing tests**

Create `apps/gateway/test/s3-artifact-store.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { S3ArtifactStore, type S3ClientLike } from "../src/s3-artifact-store.js";

// Records commands and returns queued/scripted responses.
class StubClient implements S3ClientLike {
  sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  constructor(private responder: (name: string) => unknown = () => ({})) {}
  async send(command: unknown): Promise<unknown> {
    const c = command as { constructor: { name: string }; input: Record<string, unknown> };
    this.sent.push({ name: c.constructor.name, input: c.input });
    const result = this.responder(c.constructor.name);
    if (result instanceof Error) throw result;
    return result;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("S3ArtifactStore", () => {
  it("put uploads with the right bucket/key/body/content-type and returns a gateway url", async () => {
    const client = new StubClient();
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    const bytes = Buffer.from("hello");
    const { id, url } = await store.put(bytes, "image/png");
    expect(id).toMatch(UUID);
    expect(url).toBe(`http://gw/artifacts/${id}`);
    const put = client.sent.find((c) => c.name === "PutObjectCommand")!;
    expect(put.input).toMatchObject({ Bucket: "arts", Key: `artifacts/${id}`, ContentType: "image/png" });
    expect(put.input.Body).toBe(bytes);
  });

  it("get returns bytes + content-type for a stored object (Readable body)", async () => {
    const id = "11111111-1111-1111-1111-111111111111";
    const client = new StubClient((name) =>
      name === "GetObjectCommand" ? { Body: Readable.from([Buffer.from("ab"), Buffer.from("cd")]), ContentType: "image/png" } : {},
    );
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    const art = await store.get(id);
    expect(art).toEqual({ bytes: Buffer.from("abcd"), contentType: "image/png" });
    expect(client.sent[0].input).toMatchObject({ Bucket: "arts", Key: `artifacts/${id}` });
  });

  it("get returns undefined on NoSuchKey", async () => {
    const client = new StubClient(() => Object.assign(new Error("nope"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }));
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    expect(await store.get("22222222-2222-2222-2222-222222222222")).toBeUndefined();
  });

  it("get rejects non-UUID ids without calling S3", async () => {
    const client = new StubClient();
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    expect(await store.get("../etc/passwd")).toBeUndefined();
    expect(client.sent).toHaveLength(0);
  });

  it("get accepts a raw Buffer/Uint8Array body (test-friendly)", async () => {
    const client = new StubClient(() => ({ Body: Buffer.from("xy"), ContentType: "text/plain" }));
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    const art = await store.get("33333333-3333-3333-3333-333333333333");
    expect(art).toEqual({ bytes: Buffer.from("xy"), contentType: "text/plain" });
  });

  it("ensureBucket creates the bucket when HeadBucket reports not-found", async () => {
    const client = new StubClient((name) =>
      name === "HeadBucketCommand" ? Object.assign(new Error("nf"), { name: "NotFound", $metadata: { httpStatusCode: 404 } }) : {},
    );
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    await store.ensureBucket();
    expect(client.sent.map((c) => c.name)).toEqual(["HeadBucketCommand", "CreateBucketCommand"]);
  });

  it("ensureBucket does not create when the bucket already exists", async () => {
    const client = new StubClient(() => ({}));
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    await store.ensureBucket();
    expect(client.sent.map((c) => c.name)).toEqual(["HeadBucketCommand"]);
  });

  it("ensureBucket tolerates BucketAlreadyOwnedByYou on create", async () => {
    const client = new StubClient((name) => {
      if (name === "HeadBucketCommand") return Object.assign(new Error("nf"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      if (name === "CreateBucketCommand") return Object.assign(new Error("owned"), { name: "BucketAlreadyOwnedByYou" });
      return {};
    });
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    await expect(store.ensureBucket()).resolves.toBeUndefined();
  });

  it("setBaseUrl changes the url returned by a subsequent put", async () => {
    const store = new S3ArtifactStore({ client: new StubClient(), bucket: "arts", baseUrl: "http://old" });
    store.setBaseUrl("http://new");
    const { id, url } = await store.put(Buffer.from("z"), "text/plain");
    expect(url).toBe(`http://new/artifacts/${id}`);
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm test -- s3-artifact-store`
Expected: FAIL — module does not exist.

- [ ] **Step 4: Implement**

Create `apps/gateway/src/s3-artifact-store.ts`:

```ts
import { randomUUID } from "node:crypto";
import {
  PutObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  CreateBucketCommand,
} from "@aws-sdk/client-s3";
import type { ArtifactStore, PutResult, StoredArtifact } from "./artifact-store.js";

// Minimal structural interface over the AWS SDK v3 S3 client — only `send`.
// Lets tests inject a stub and keeps the concrete client an implementation
// detail constructed in server.ts.
export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

export interface S3ArtifactStoreOptions {
  client: S3ClientLike;
  bucket: string;
  baseUrl: string;
  keyPrefix?: string; // default "artifacts/"
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errName(err: unknown): string {
  return (err as { name?: string })?.name ?? "";
}
function httpStatus(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
}
function isNotFound(err: unknown): boolean {
  return ["NotFound", "NoSuchKey", "NoSuchBucket"].includes(errName(err)) || httpStatus(err) === 404;
}
function isAlreadyOwned(err: unknown): boolean {
  return ["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes(errName(err));
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer | Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

export class S3ArtifactStore implements ArtifactStore {
  private baseUrl: string;
  private readonly keyPrefix: string;

  constructor(private readonly opts: S3ArtifactStoreOptions) {
    this.baseUrl = opts.baseUrl;
    this.keyPrefix = opts.keyPrefix ?? "artifacts/";
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl;
  }

  async put(bytes: Buffer, contentType: string): Promise<PutResult> {
    const id = randomUUID();
    await this.opts.client.send(
      new PutObjectCommand({
        Bucket: this.opts.bucket,
        Key: this.keyPrefix + id,
        Body: bytes,
        ContentType: contentType,
      }),
    );
    return { id, url: `${this.baseUrl}/artifacts/${id}` };
  }

  async get(id: string): Promise<StoredArtifact | undefined> {
    if (!UUID_RE.test(id)) return undefined;
    try {
      const res = (await this.opts.client.send(
        new GetObjectCommand({ Bucket: this.opts.bucket, Key: this.keyPrefix + id }),
      )) as { Body?: unknown; ContentType?: string };
      const bytes = await streamToBuffer(res.Body);
      return { bytes, contentType: res.ContentType ?? "application/octet-stream" };
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.opts.client.send(new HeadBucketCommand({ Bucket: this.opts.bucket }));
      return;
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    try {
      await this.opts.client.send(new CreateBucketCommand({ Bucket: this.opts.bucket }));
    } catch (err) {
      if (!isAlreadyOwned(err)) throw err;
    }
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test -- s3-artifact-store`
Expected: PASS (9 tests).

- [ ] **Step 6: Commit**

```bash
git add apps/gateway/src/s3-artifact-store.ts apps/gateway/test/s3-artifact-store.test.ts apps/gateway/package.json package-lock.json
git commit -m "feat(gateway): S3ArtifactStore (put/get/ensureBucket) + unit tests"
```

---

## Task 3: Wire `server.ts` to select the store by config

**Files:**
- Modify: `apps/gateway/src/server.ts`

- [ ] **Step 1: Implement**

In `apps/gateway/src/server.ts`, replace the current artifact-store construction:
```ts
  const provisionalBase = config.publicBaseUrl || `http://127.0.0.1:${config.port}`;
  const artifactStore = new LocalArtifactStore(provisionalBase);
```
with a config-selected store. Change the import line
```ts
import { LocalArtifactStore } from "./artifact-store.js";
```
to also import the type and the S3 store:
```ts
import { LocalArtifactStore, type ArtifactStore } from "./artifact-store.js";
import { S3ArtifactStore } from "./s3-artifact-store.js";
```
Then:
```ts
  const provisionalBase = config.publicBaseUrl || `http://127.0.0.1:${config.port}`;
  const artifactStore: ArtifactStore & { setBaseUrl(u: string): void } =
    config.artifactStore === "s3"
      ? await (async () => {
          const { S3Client } = await import("@aws-sdk/client-s3");
          const client = new S3Client({
            region: config.s3Region,
            endpoint: config.s3Endpoint || undefined,
            forcePathStyle: config.s3ForcePathStyle,
            credentials: config.s3AccessKeyId
              ? { accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey }
              : undefined,
          });
          const store = new S3ArtifactStore({ client, bucket: config.s3Bucket, baseUrl: provisionalBase });
          await store.ensureBucket();
          return store;
        })()
      : new LocalArtifactStore(provisionalBase);
```
The existing ephemeral-port rebuild (`if (!config.publicBaseUrl && config.port === 0) artifactStore.setBaseUrl(...)`) stays as-is and works for either store (both expose `setBaseUrl`).

Note: `S3ArtifactStore` is imported statically for its type/class, but its only heavy dependency (`@aws-sdk/client-s3`) is imported inside `s3-artifact-store.ts` at module scope. To keep the SDK off the default (local) startup path AND out of the offline test suite, the static `import { S3ArtifactStore }` is acceptable only if importing it does not fail without the SDK — and it won't, because `@aws-sdk/client-s3` is a declared dependency and is installed. The SDK client is still only *instantiated* when `ARTIFACT_STORE=s3`. (The dynamic `import("@aws-sdk/client-s3")` for `S3Client` in server.ts is retained per the spec to avoid constructing a client on the local path.)

- [ ] **Step 2: Typecheck + full suite**

Run: `npx tsc -p apps/gateway/tsconfig.json --noEmit`
Expected: clean.

Run: `npm test`
Expected: all pass (offline; default config keeps `LocalArtifactStore`, so no S3 client is constructed and no network occurs). The existing screenshot/artifact e2e tests still pass unchanged.

- [ ] **Step 3: Commit**

```bash
git add apps/gateway/src/server.ts
git commit -m "feat(gateway): select S3 artifact store when ARTIFACT_STORE=s3"
```

---

## Task 4: Gated MinIO integration test

**Files:**
- Create: `apps/gateway/test/s3-artifact-store.integration.test.ts`

- [ ] **Step 1: Write the gated test**

Create `apps/gateway/test/s3-artifact-store.integration.test.ts`:

```ts
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";

// Real-MinIO integration. Skipped unless S3_ENDPOINT is set. Run with:
//   docker compose up -d minio
//   S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=minio \
//   S3_SECRET_ACCESS_KEY=minio123 S3_BUCKET=metro-artifacts-test npm test -- s3-artifact-store.integration
const endpoint = process.env.S3_ENDPOINT;

describe.skipIf(!endpoint)("S3ArtifactStore (integration, real MinIO)", () => {
  // Import lazily so the SDK is only loaded when the suite actually runs.
  it("round-trips a small PNG and 404s a missing key", async () => {
    const { S3Client } = await import("@aws-sdk/client-s3");
    const { S3ArtifactStore } = await import("../src/s3-artifact-store.js");
    const client = new S3Client({
      region: process.env.S3_REGION ?? "us-east-1",
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "minio",
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "minio123",
      },
    });
    const store = new S3ArtifactStore({
      client,
      bucket: process.env.S3_BUCKET ?? "metro-artifacts-test",
      baseUrl: "http://gw",
    });
    await store.ensureBucket();

    const png = Buffer.from("89504e470d0a1a0a", "hex"); // PNG signature bytes
    const { id, url } = await store.put(png, "image/png");
    expect(url).toBe(`http://gw/artifacts/${id}`);

    const got = await store.get(id);
    expect(got?.contentType).toBe("image/png");
    expect(got?.bytes.equals(png)).toBe(true);

    expect(await store.get(randomUUID())).toBeUndefined();
  }, 30_000);
});
```

- [ ] **Step 2: Verify it is skipped offline**

Run: `npm test -- s3-artifact-store.integration`
Expected: the suite is skipped (0 tests run / "skipped") because `S3_ENDPOINT` is unset. The command exits 0.

- [ ] **Step 3: Commit**

```bash
git add apps/gateway/test/s3-artifact-store.integration.test.ts
git commit -m "test(gateway): gated real-MinIO S3ArtifactStore integration test"
```

---

## Task 5: docker-compose wiring + docs

**Files:**
- Modify: `docker-compose.yml`
- Modify: `apps/gateway/README.md`
- Modify: `CLAUDE.md`

- [ ] **Step 1: docker-compose — point the gateway at MinIO**

In `docker-compose.yml`, add to the gateway service `environment` (alongside the existing entries):
```yaml
      ARTIFACT_STORE: s3
      S3_ENDPOINT: http://minio:9000
      S3_BUCKET: metro-artifacts
      S3_ACCESS_KEY_ID: minio
      S3_SECRET_ACCESS_KEY: minio123
      S3_FORCE_PATH_STYLE: "true"
```
Add `minio` to the gateway service's `depends_on` list (it currently lists `redis, worker1, worker2`).

Update the stale comment on the `minio` service — it currently says the store is unused; change it to note the gateway now uses MinIO as its artifact store (`ensureBucket` creates the bucket on startup, so no separate init container is needed).

- [ ] **Step 2: gateway README — document the artifact store config**

In `apps/gateway/README.md`, add a short "Artifact store" section: by default artifacts are held in gateway memory (`LocalArtifactStore`); set `ARTIFACT_STORE=s3` plus `S3_BUCKET`, `S3_ENDPOINT` (for MinIO), `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` to persist to an S3-compatible store. Note the URL shape is unchanged (`/artifacts/:id`, served by the gateway) and the bucket is auto-created on startup. Include the local run command:
```
docker compose up -d minio
S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=minio \
  S3_SECRET_ACCESS_KEY=minio123 S3_BUCKET=metro-artifacts-test \
  npm test -- s3-artifact-store.integration
```

- [ ] **Step 3: CLAUDE.md — move S3 store from backlog to done**

In `CLAUDE.md`, under "Deferred backlog", the first bullet is:
```
- Concrete S3 `ArtifactStore` + job-result store (Redis blob today).
```
Change it to reflect that the S3 `ArtifactStore` is now implemented, leaving the job-result store as the remaining deferred item, e.g.:
```
- Concrete job-result store (Redis blob today). (S3 `ArtifactStore` — done, gateway-served, config-selected via `ARTIFACT_STORE=s3`.)
```
Keep the presigned-direct URL and job-results-to-S3 items as remaining backlog (add them if not already present):
```
- Presigned-direct artifact URLs (S3 store is gateway-served today).
- Route async job results to S3 (worker-side `RedisJobQueue` today).
```

- [ ] **Step 4: Verify build + suite**

Run: `npm run build`
Expected: clean.

Run: `npm test`
Expected: all pass offline (integration test skipped).

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml apps/gateway/README.md CLAUDE.md
git commit -m "feat(gateway): wire docker-compose gateway to MinIO + docs"
```

---

## Notes for the executor

- Keep the default `LocalArtifactStore` behavior intact — the offline test suite must stay green with no network. Only `ARTIFACT_STORE=s3` constructs an S3 client.
- The unit tests use a hand-rolled `S3ClientLike` stub asserting `command.constructor.name` and `command.input`; do NOT add `aws-sdk-client-mock`.
- The AWS SDK command objects (`PutObjectCommand`, etc.) are inert data holders until `send()` — importing them at module scope makes no network calls, so unit tests importing `S3ArtifactStore` stay offline.
- `@aws-sdk/client-s3` is a large dependency; it is a regular (not dev) dependency of the gateway because the running gateway needs it when S3 is selected.
- After all tasks: branch `feat/s3-artifact-store`. Finish via superpowers:finishing-a-development-branch.
