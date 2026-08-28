import { describe, it, expect } from "vitest";
import { SHARED_VERSION } from "@metro/shared";

describe("smoke", () => {
  it("imports shared package", () => {
    expect(SHARED_VERSION).toBe("0.0.0");
  });
});
