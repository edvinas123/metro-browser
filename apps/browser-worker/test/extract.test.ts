import { describe, it, expect } from "vitest";
import { extractReadable } from "../src/extract.js";

const ARTICLE = `<!doctype html><html><head><title>The Title</title></head><body>
<article>
  <h1>Main Heading</h1>
  <p>${"This is a substantial paragraph of article content. ".repeat(20)}</p>
  <p>${"A second meaningful paragraph so readability detects an article. ".repeat(20)}</p>
</article>
</body></html>`;

describe("extractReadable", () => {
  it("extracts title, text, and markdown from an article", () => {
    const r = extractReadable(ARTICLE, "https://example.com/post");
    expect(r.title).toContain("Title");
    expect(r.text).toContain("substantial paragraph");
    expect(r.markdown).toContain("Main Heading");
    expect(r.markdown.length).toBeGreaterThan(0);
  });

  it("falls back to the body when there is no article", () => {
    const r = extractReadable("<html><head><title>T</title></head><body><div>hello world</div></body></html>", "https://x");
    expect(r.title).toBe("T");
    expect(r.text).toContain("hello world");
    expect(typeof r.markdown).toBe("string");
  });
});
