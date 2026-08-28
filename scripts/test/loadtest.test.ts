import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

describe("loadtest.mjs", () => {
  it("prints usage and exits 0 on --help (no network)", async () => {
    const { stdout } = await run("node", ["scripts/loadtest.mjs", "--help"]);
    expect(stdout).toContain("Metro Browser load test");
    expect(stdout).toContain("--conc");
  }, 15_000);
});
