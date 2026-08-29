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
