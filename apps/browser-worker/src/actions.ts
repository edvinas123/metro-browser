import type { BrowserContext, Page } from "playwright";
import type { Action, ActionResult } from "@metro/shared";
import { extractReadable } from "./extract.js";

export interface ActionOptions {
  navTimeoutMs: number;
  assertUrlAllowed?: (url: string) => Promise<void>;
}

async function currentPage(context: BrowserContext): Promise<Page> {
  const pages = context.pages();
  return pages.length > 0 ? pages[0] : await context.newPage();
}

export async function runAction(
  context: BrowserContext,
  action: Action,
  opts: ActionOptions,
): Promise<ActionResult> {
  try {
    const page = await currentPage(context);
    switch (action.type) {
      case "navigate": {
        if (opts.assertUrlAllowed) await opts.assertUrlAllowed(action.url);
        const resp = await page.goto(action.url, {
          waitUntil: action.waitUntil ?? "load",
          timeout: opts.navTimeoutMs,
        });
        // Surface the main-document response so callers can detect challenge
        // interstitials (status/headers are discarded by Playwright otherwise).
        return {
          ok: true,
          type: "navigate",
          data: { status: resp?.status(), headers: resp?.headers() },
        };
      }
      case "click": {
        await page.click(action.selector, { timeout: opts.navTimeoutMs });
        return { ok: true, type: "click" };
      }
      case "type": {
        await page.fill(action.selector, action.text, { timeout: opts.navTimeoutMs });
        return { ok: true, type: "type" };
      }
      case "read": {
        const data =
          action.format === "html"
            ? await page.content()
            : await page.evaluate(() => document.body.innerText);
        return { ok: true, type: "read", data };
      }
      case "screenshot": {
        const buf = await page.screenshot({ fullPage: action.fullPage ?? false });
        return { ok: true, type: "screenshot", data: buf.toString("base64") };
      }
      case "pdf": {
        const buf = await page.pdf();
        return { ok: true, type: "pdf", data: buf.toString("base64") };
      }
      case "extract": {
        const formats = action.formats ?? ["text", "markdown"];
        const readable = extractReadable(await page.content(), page.url());
        const data: {
          url: string;
          title: string;
          text?: string;
          markdown?: string;
          fields?: Record<string, string | null>;
        } = { url: page.url(), title: readable.title };
        if (formats.includes("text")) data.text = readable.text;
        if (formats.includes("markdown")) data.markdown = readable.markdown;
        if (action.selectors) {
          const fields: Record<string, string | null> = {};
          for (const [field, sel] of Object.entries(action.selectors)) {
            const loc = page.locator(sel).first();
            fields[field] = (await loc.count()) > 0 ? ((await loc.textContent())?.trim() ?? null) : null;
          }
          data.fields = fields;
        }
        return { ok: true, type: "extract", data };
      }
      default: {
        const _exhaustive: never = action;
        return { ok: false, type: (_exhaustive as Action).type, error: "unknown action" };
      }
    }
  } catch (err) {
    return {
      ok: false,
      type: action.type,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
