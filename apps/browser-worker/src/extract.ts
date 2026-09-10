import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

export interface Readable {
  title: string;
  text: string;
  markdown: string;
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

// Consent/cookie-banner containers, identified by id/class token. These pollute
// Readability's main-content selection (a banner above the article can win), so
// they are removed before parsing. Conservative token list to avoid nuking real
// content; matched against id + class only.
const CONSENT_TOKENS = [
  "cookie",
  "consent",
  "gdpr",
  "onetrust",
  "cookiebanner",
  "cookie-banner",
  "cookie-consent",
  "cookie-notice",
  "cc-banner",
  "cmp-",
];

function stripConsent(document: Document): void {
  const nodes = document.querySelectorAll<HTMLElement>("[id],[class]");
  for (const el of Array.from(nodes)) {
    const hay = `${el.id} ${el.className}`.toLowerCase();
    if (CONSENT_TOKENS.some((t) => hay.includes(t))) el.remove();
  }
}

// Pure extraction: parse HTML, pull the main article via readability, and
// convert it to markdown. `url` is reserved for future base-URL resolution.
export function extractReadable(html: string, url: string): Readable {
  void url;
  const { document } = parseHTML(html);
  stripConsent(document as unknown as Document);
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
