import { chromium, type Browser, type BrowserContext } from "playwright";

export interface BrowserPoolOptions {
  poolSize: number;
}

export class BrowserPool {
  private browser: Browser | undefined;
  private launching: Promise<Browser> | undefined;
  private inUse = new Set<BrowserContext>();
  private pending = 0;
  private relaunchCount = 0;
  private readonly poolSize: number;

  constructor(opts: BrowserPoolOptions) {
    this.poolSize = opts.poolSize;
  }

  size(): number {
    return this.poolSize;
  }

  available(): number {
    return this.poolSize - this.inUse.size - this.pending;
  }

  relaunches(): number {
    return this.relaunchCount;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.browser && !this.browser.isConnected()) this.relaunchCount++;
    if (!this.launching) {
      this.launching = chromium
        .launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] })
        .then((b) => {
          this.browser = b;
          this.launching = undefined;
          return b;
        })
        .catch((err) => {
          this.launching = undefined;
          throw err;
        });
    }
    return this.launching;
  }

  async acquire(): Promise<BrowserContext> {
    if (this.available() <= 0) {
      throw new Error("Browser pool exhausted");
    }
    this.pending++;
    try {
      const browser = await this.ensureBrowser();
      const ctx = await browser.newContext();
      this.inUse.add(ctx);
      return ctx;
    } finally {
      this.pending--;
    }
  }

  async release(ctx: BrowserContext): Promise<void> {
    this.inUse.delete(ctx);
    try {
      await ctx.close();
    } catch {
      // context may already be gone after a crash; ignore
    }
  }

  async close(): Promise<void> {
    for (const ctx of this.inUse) {
      try { await ctx.close(); } catch { /* ignore */ }
    }
    this.inUse.clear();
    if (this.browser) {
      try { await this.browser.close(); } catch { /* ignore */ }
      this.browser = undefined;
    }
  }
}
