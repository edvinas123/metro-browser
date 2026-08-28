import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

export interface Readable {
  title: string;
  text: string;
  markdown: string;
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

// Pure extraction: parse HTML, pull the main article via readability, and
// convert it to markdown. `url` is reserved for future base-URL resolution.
export function extractReadable(html: string, url: string): Readable {
  void url;
  const { document } = parseHTML(html);
  try {
    const article = new Readability(document as unknown as Document).parse();
    if (article && article.content) {
      return {
        title: (article.title ?? document.title ?? "").trim(),
        text: (article.textContent ?? "").trim(),
        markdown: turndown.turndown(article.content).trim(),
      };
    }
  } catch {
    // fall through to the body fallback
  }
  const bodyHtml = document.body?.innerHTML ?? "";
  return {
    title: (document.title ?? "").trim(),
    text: (document.body?.textContent ?? "").trim(),
    markdown: turndown.turndown(bodyHtml).trim(),
  };
}
