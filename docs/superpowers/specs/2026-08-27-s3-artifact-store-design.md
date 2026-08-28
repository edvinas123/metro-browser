# Metro Browser — S3 ArtifactStore Design Spec

**Date:** 2026-08-27
**Status:** Approved (design), pre-implementation
**Owner:** Metro Browser maintainers
**Depends on:** P1–P5 — all merged to main
**Part of:** Deferred-infra backlog (first item). Not a roadmap phase.

## 1. Summary

Add a concrete S3/MinIO-backed `ArtifactStore` behind the existing gateway
`ArtifactStore` interface, so screenshot (and future) artifacts persist to object
storage instead of gateway process memory. Selected by config; the default stays
`LocalArtifactStore`, so the offline test suite stays green unchanged. Makes the
already-provisioned but unused docker-compose `minio` service actually used.

## 2. Goals & non-goals

**Goals**
- `S3ArtifactStore implements ArtifactStore` — `put` uploads to a bucket, `get`
  streams the object back; artifacts survive gateway restarts.
- Config-selected: `ARTIFACT_STORE=s3` picks it; anything else keeps
  `LocalArtifactStore` (default). No behavior change when unset.
- Works against MinIO (endpoint override + path-style) and real AWS S3.
- Offline-green tests: unit tests mock the S3 client; a real-MinIO integration
  test is gated (skipped unless `S3_ENDPOINT` is set).
- docker-compose gateway wired to the `minio` service.

**Non-goals (deferred, noted in CLAUDE.md backlog)**
- Presigned-direct URLs (client fetches straight from S3, bypassing the gateway).
  This design keeps the stable gateway-served `/artifacts/:id` URL. Presigned is a
  clean follow-up (add `@aws-sdk/s3-request-presigner`, return the presigned URL
  from `put`, drop `get`).
- Routing async **job results** to S3 — those live worker-side in
  `RedisJobQueue`; out of scope here.
- Artifact lifecycle/TTL/expiry policy on the bucket (rely on the object store's
  own lifecycle rules if desired; not configured by us).
- Object-store-level auth/ACLs beyond bucket credentials.

## 3. URL model (decision)

**Gateway-served**, matching `LocalArtifactStore` exactly:

- `put(bytes, contentType)` uploads to S3 under a random key `id`, returns
  `{ id, url: `${baseUrl}/artifacts/${id}` }`.
- `get(id)` fetches the object from S3, returns `{ bytes, contentType }`, or
  `undefined` when the key is missing.
- The gateway `GET /artifacts/:id` route is unchanged — it already serves via
  `store.get?.(id)` and 404s on `undefined`.

Rationale: drop-in — same URL shape, same route, same gateway auth boundary; no
new call sites. Cost (artifact bytes hop through the gateway) is acceptable at the
current medium scale; presigned-direct is the documented follow-up when that hop
matters.

## 4. Module: `S3ArtifactStore`

New file `apps/gateway/src/s3-artifact-store.ts`.

```ts
import { randomUUID } from "node:crypto";
import type { ArtifactStore, PutResult, StoredArtifact } from "./artifact-store.js";

// Minimal structural interface over the AWS SDK v3 S3 client — only the calls we
// use. Lets tests inject a mock without importing the real client, and keeps the
// SDK an implementation detail of this file.
export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

export interface S3ArtifactStoreOptions {
  client: S3ClientLike;
  bucket: string;
  baseUrl: string;
  keyPrefix?: string; // default "artifacts/"
}

export class S3ArtifactStore implements ArtifactStore {
  // put -> PutObjectCommand; get -> GetObjectCommand (NoSuchKey => undefined)
  setBaseUrl(baseUrl: string): void;
  put(bytes: Buffer, contentType: string): Promise<PutResult>;
  get(id: string): Promise<StoredArtifact | undefined>;
  ensureBucket(): Promise<void>; // HeadBucket -> on 404/NoSuchBucket, CreateBucket
}
```

- **Keys:** stored object key is `${keyPrefix}${id}` (default prefix
  `artifacts/`); the public `id` is the bare UUID. `get(id)` reconstructs the key.
  Reject ids that are not plain UUIDs before hitting S3 (defense in depth against
  key traversal; the route param is already opaque, but validate anyway).
- **put:** `PutObjectCommand({ Bucket, Key, Body: bytes, ContentType })`.
- **get:** `GetObjectCommand`; read the streamed `Body` to a Buffer, return
  `{ bytes, contentType: response.ContentType ?? "application/octet-stream" }`.
  On `NoSuchKey` (or a 404 `$metadata.httpStatusCode`) return `undefined`; other
  errors propagate.
- **ensureBucket:** `HeadBucket`; on not-found (`NotFound` /
  `NoSuchBucket` / 404) `CreateBucket`. Idempotent; tolerate
  `BucketAlreadyOwnedByYou`. Called once at startup when the S3 store is selected.
- **Body-to-Buffer helper:** AWS SDK v3 returns `Body` as a stream (Node
  `Readable`); a small `streamToBuffer` reads it. Also accept a Buffer/Uint8Array
  directly (what the mock returns) so unit tests need no stream plumbing.

The real client is constructed in `server.ts`, not here — this module depends only
on `S3ClientLike`, so it is unit-testable with a mock and carries no SDK import at
the type boundary beyond command construction.

## 5. Config

Add to `GatewayConfig` (`apps/gateway/src/config.ts`):

| Field | Env | Default | Notes |
|---|---|---|---|
| `artifactStore` | `ARTIFACT_STORE` | `"local"` | `"s3"` selects S3; any other value → local |
| `s3Bucket` | `S3_BUCKET` | `"metro-artifacts"` | |
| `s3Endpoint` | `S3_ENDPOINT` | `""` | e.g. `http://minio:9000`; empty → real AWS |
| `s3Region` | `S3_REGION` | `"us-east-1"` | MinIO ignores; SDK requires a value |
| `s3AccessKeyId` | `S3_ACCESS_KEY_ID` | `""` | |
| `s3SecretAccessKey` | `S3_SECRET_ACCESS_KEY` | `""` | |
| `s3ForcePathStyle` | `S3_FORCE_PATH_STYLE` | `true` when `S3_ENDPOINT` set, else `false` | MinIO needs path-style |

Validation: when `ARTIFACT_STORE=s3`, require `s3Bucket` non-empty; if
`s3Endpoint` is set (MinIO), require both access key + secret (fail fast with a
clear error). For real AWS (no endpoint), allow empty creds so the SDK's default
credential chain applies.

## 6. Wiring (`apps/gateway/src/server.ts`)

```
if (config.artifactStore === "s3") {
  const { S3Client } = await import("@aws-sdk/client-s3"); // dynamic — no cost when unused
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
  artifactStore = store;
} else {
  artifactStore = new LocalArtifactStore(provisionalBase);
}
```

- `artifactStore` becomes a `let: ArtifactStore & { setBaseUrl(u: string): void }`
  (both stores expose `setBaseUrl`); the existing ephemeral-port rebuild
  (`config.port === 0`) calls `setBaseUrl` on whichever store is active.
- Dynamic `import("@aws-sdk/client-s3")` keeps the SDK off the startup path for the
  default local store and out of the test suite.

## 7. Dependencies

- Add `@aws-sdk/client-s3` (v3) to `apps/gateway/package.json` dependencies.
- Add `aws-sdk-client-mock` to devDependencies for offline unit tests.
- No `@aws-sdk/s3-request-presigner` (presigned is deferred).

## 8. Testing

**Offline unit (`apps/gateway/test/s3-artifact-store.test.ts`)** — always runs:
- `put` sends a `PutObjectCommand` with the right Bucket/Key/Body/ContentType and
  returns `{ id, url }` with `url === `${baseUrl}/artifacts/${id}`` and a
  UUID-shaped id. (Mock the `S3ClientLike.send`, assert the command input.)
- `get` returns `{ bytes, contentType }` for a stored object (mock `send` resolves
  a `Body` + `ContentType`); returns `undefined` on a `NoSuchKey` error.
- `get` on a non-UUID id returns `undefined` without calling `send`.
- `ensureBucket` calls `CreateBucket` when `HeadBucket` rejects not-found; does not
  when `HeadBucket` resolves; swallows `BucketAlreadyOwnedByYou`.
- `streamToBuffer` handles both a Node `Readable` and a raw Buffer body.
- `setBaseUrl` changes the URL returned by a subsequent `put`.

Prefer a hand-rolled `S3ClientLike` stub (records the last command, returns queued
responses) over `aws-sdk-client-mock` if the stub keeps tests simpler; use
`aws-sdk-client-mock` only if we assert against real command classes. Decide in the
plan; either keeps tests offline.

**Config (`apps/gateway/test/config.test.ts` additions)**:
- Defaults: `artifactStore === "local"`, defaults populated.
- `ARTIFACT_STORE=s3` with a bucket parses; missing bucket throws; endpoint set
  with missing creds throws; `s3ForcePathStyle` defaults true iff endpoint set.

**Gated integration (`apps/gateway/test/s3-artifact-store.integration.test.ts`)** —
`describe.skipIf(!process.env.S3_ENDPOINT)`:
- Against a real MinIO: `ensureBucket`, `put` a small PNG, `get` it back, assert
  bytes + content-type round-trip; `get` of a random UUID → `undefined`. Uses
  `S3_ENDPOINT`/`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY`/`S3_BUCKET` from env.
  Documented run: `docker compose up -d minio` then
  `S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=minio S3_SECRET_ACCESS_KEY=minio123 npm test`.

The full suite must stay green offline with no new network calls.

## 9. docker-compose

Gateway service gains env so it uses MinIO:
```
ARTIFACT_STORE: s3
S3_ENDPOINT: http://minio:9000
S3_BUCKET: metro-artifacts
S3_ACCESS_KEY_ID: minio
S3_SECRET_ACCESS_KEY: minio123
S3_FORCE_PATH_STYLE: "true"
```
Add `minio` to the gateway `depends_on`. `ensureBucket` creates the bucket on
startup, so no separate `mc mb` init container is needed. Update the stale comment
on the `minio` service (it now says the store is unused).

## 10. Changes to existing code

- `apps/gateway/src/s3-artifact-store.ts` — new.
- `apps/gateway/src/config.ts` — S3 fields + validation.
- `apps/gateway/src/server.ts` — select store by config, dynamic SDK import,
  `ensureBucket`, `let artifactStore: ArtifactStore & { setBaseUrl }`.
- `apps/gateway/package.json` — `@aws-sdk/client-s3` dep, `aws-sdk-client-mock`
  dev dep.
- `docker-compose.yml` — gateway S3 env + `depends_on` + comment fix.
- `apps/gateway/README.md` — artifact-store config + local MinIO run.
- CLAUDE.md — move "S3 ArtifactStore" from Deferred backlog to done; keep
  presigned-direct + job-results-to-S3 as remaining backlog items.

## 11. Build phasing (informs the plan)

1. Config: S3 fields + validation + tests.
2. `S3ArtifactStore` (put/get/ensureBucket/streamToBuffer) + offline unit tests.
3. Wire `server.ts` (config-select, dynamic import, ensureBucket).
4. Gated MinIO integration test.
5. docker-compose env + README + CLAUDE.md; add deps.

## 12. Open items (non-blocking)

- Presigned-direct URL mode (deferred, documented above).
- Job results → S3 (deferred).
- Bucket lifecycle/expiry policy (rely on object-store config).
