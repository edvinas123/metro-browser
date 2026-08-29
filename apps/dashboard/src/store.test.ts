import { describe, it, expect, beforeEach } from "vitest";
import { getKey, setKey, clearKey } from "./store";

describe("store", () => {
  beforeEach(() => localStorage.clear());
  it("round-trips the api key", () => {
    expect(getKey()).toBe("");
    setKey("abc");
    expect(getKey()).toBe("abc");
    clearKey();
    expect(getKey()).toBe("");
  });
});
