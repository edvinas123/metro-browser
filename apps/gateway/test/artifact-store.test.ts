import { describe, it, expect } from "vitest";
import { LocalArtifactStore } from "../src/artifact-store.js";

describe("LocalArtifactStore", () => {
  it("stores bytes and returns an id + url under the base", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    const { id, url } = await store.put(Buffer.from("hello"), "text/plain");
    expect(id).toMatch(/.+/);
    expect(url).toBe(`http://gw.local/artifacts/${id}`);
  });

  it("serves stored bytes via get", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    const { id } = await store.put(Buffer.from([1, 2, 3]), "image/png");
    const got = await store.get(id);
    expect(got?.contentType).toBe("image/png");
    expect(Array.from(got!.bytes)).toEqual([1, 2, 3]);
  });

  it("returns undefined for an unknown id", async () => {
    const store = new LocalArtifactStore("http://gw.local");
    expect(await store.get("missing")).toBeUndefined();
  });
});
