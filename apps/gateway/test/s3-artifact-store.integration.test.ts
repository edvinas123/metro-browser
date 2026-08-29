import { describe, it, expect } from "vitest";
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
