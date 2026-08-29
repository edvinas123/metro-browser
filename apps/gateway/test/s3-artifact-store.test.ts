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

  it("get rethrows non-not-found errors (e.g. AccessDenied)", async () => {
    const client = new StubClient(() => Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    await expect(store.get("44444444-4444-4444-4444-444444444444")).rejects.toThrow(/denied/);
  });

  it("ensureBucket rethrows a non-not-found HeadBucket error", async () => {
    const client = new StubClient((name) =>
      name === "HeadBucketCommand" ? Object.assign(new Error("forbidden"), { name: "Forbidden", $metadata: { httpStatusCode: 403 } }) : {},
    );
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    await expect(store.ensureBucket()).rejects.toThrow(/forbidden/);
    expect(client.sent.map((c) => c.name)).toEqual(["HeadBucketCommand"]); // no create attempted
  });

  it("get converts a plain Uint8Array body (not a Buffer)", async () => {
    const client = new StubClient(() => ({ Body: Uint8Array.from([120, 121]), ContentType: "text/plain" }));
    const store = new S3ArtifactStore({ client, bucket: "arts", baseUrl: "http://gw" });
    const art = await store.get("55555555-5555-5555-5555-555555555555");
    expect(art).toEqual({ bytes: Buffer.from("xy"), contentType: "text/plain" });
  });
});
