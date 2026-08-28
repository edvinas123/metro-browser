import { randomUUID } from "node:crypto";

export interface PutResult {
  id: string;
  url: string;
}

export interface StoredArtifact {
  bytes: Buffer;
  contentType: string;
}

export interface ArtifactStore {
  put(bytes: Buffer, contentType: string): Promise<PutResult>;
  // Optional: present when the gateway itself serves the bytes (local store).
  get?(id: string): Promise<StoredArtifact | undefined>;
}

export class LocalArtifactStore implements ArtifactStore {
  private items = new Map<string, StoredArtifact>();

  constructor(private baseUrl: string) {}

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl;
  }

  async put(bytes: Buffer, contentType: string): Promise<PutResult> {
    const id = randomUUID();
    this.items.set(id, { bytes, contentType });
    return { id, url: `${this.baseUrl}/artifacts/${id}` };
  }

  async get(id: string): Promise<StoredArtifact | undefined> {
    return this.items.get(id);
  }
}
