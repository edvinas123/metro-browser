import { describe, it, expect } from "vitest";
import { isAction, type Action } from "../src/index.js";

describe("isAction", () => {
  it("accepts a valid navigate action", () => {
    const a: Action = { type: "navigate", url: "data:text/html,<p>hi</p>" };
    expect(isAction(a)).toBe(true);
  });

  it("rejects an unknown action type", () => {
    expect(isAction({ type: "teleport" })).toBe(false);
  });

  it("rejects non-objects", () => {
    expect(isAction(null)).toBe(false);
    expect(isAction("navigate")).toBe(false);
  });
});
