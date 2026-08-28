import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";

export interface CdpBrowserManagerOptions {
  maxBrowsers: number;
  ttlMs: number;
  discoverTimeoutMs?: number;
  now?: () => number;
}

interface CdpBrowser {
  id: string;
  proc: ChildProcess;
  wsUrl: string;
  userDataDir: string;
  lastUsedAt: number;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function discover(port: number, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        const body = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (body.webSocketDebuggerUrl) return body.webSocketDebuggerUrl;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`CDP endpoint did not come up on port ${port}: ${String(lastErr)}`);
}

export class CdpBrowserManager {
  private browsers = new Map<string, CdpBrowser>();
  private readonly opts: Required<CdpBrowserManagerOptions>;
  private pending = 0;

  constructor(opts: CdpBrowserManagerOptions) {
    this.opts = {
      discoverTimeoutMs: 15_000,
      now: Date.now,
      ...opts,
    };
  }

  count(): number {
    return this.browsers.size + this.pending;
  }

  wsUrl(id: string): string | undefined {
    return this.browsers.get(id)?.wsUrl;
  }

  touch(id: string): void {
    const b = this.browsers.get(id);
    if (b) b.lastUsedAt = this.opts.now();
  }

  async create(): Promise<{ id: string }> {
    if (this.count() >= this.opts.maxBrowsers) {
      throw new Error("CDP browser capacity reached");
    }
    this.pending++;
    let port: number;
    let userDataDir: string;
    let proc: ChildProcess | undefined;
    try {
      port = await freePort();
      userDataDir = await mkdtemp(join(tmpdir(), "metro-cdp-"));
      proc = spawn(
        chromium.executablePath(),
        [
          "--headless=new",
          "--no-sandbox",
          "--disable-dev-shm-usage",
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${userDataDir}`,
          "about:blank",
        ],
        { stdio: "ignore" },
      );
      const wsUrl = await discover(port, this.opts.discoverTimeoutMs);
      const id = randomUUID();
      this.browsers.set(id, { id, proc, wsUrl, userDataDir, lastUsedAt: this.opts.now() });
      return { id };
    } catch (err) {
      if (proc) { try { proc.kill("SIGKILL"); } catch { /* ignore */ } }
      if (userDataDir!) await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      this.pending--;
    }
  }

  async release(id: string): Promise<void> {
    const b = this.browsers.get(id);
    if (!b) return;
    this.browsers.delete(id);
    try { b.proc.kill("SIGKILL"); } catch { /* ignore */ }
    await rm(b.userDataDir, { recursive: true, force: true }).catch(() => {});
  }

  async reapExpired(): Promise<void> {
    const cutoff = this.opts.now() - this.opts.ttlMs;
    const expired = [...this.browsers.values()]
      .filter((b) => b.lastUsedAt <= cutoff)
      .map((b) => b.id);
    for (const id of expired) await this.release(id);
  }

  async close(): Promise<void> {
    for (const id of [...this.browsers.keys()]) await this.release(id);
  }
}
