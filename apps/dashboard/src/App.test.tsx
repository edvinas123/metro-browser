import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { App } from "./App";
import { getKey } from "./store";

describe("App", () => {
  beforeEach(() => {
    localStorage.clear();
    // Avoid real network from the mounted Overview poll.
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ workers: [], sessions: { total: 0, byWorker: {} }, jobsQueued: 0 }), {
        headers: { "content-type": "application/json" },
      }),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("renders tabs and saves an API key", () => {
    render(<App />);
    expect(screen.getByText("Metro Browser — Console")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "mykey" } });
    fireEvent.click(screen.getByText("Save"));
    expect(getKey()).toBe("mykey");
  });
});
