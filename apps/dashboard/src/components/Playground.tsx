import { useState } from "react";
import { scrape, screenshot, AuthError, type ScrapeResult } from "../api";

type Mode = "scrape" | "screenshot";

export function Playground() {
  const [mode, setMode] = useState<Mode>("scrape");
  const [url, setUrl] = useState("https://example.com");
  const [format, setFormat] = useState<"text" | "markdown">("markdown");
  const [fullPage, setFullPage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | undefined>();
  const [scrapeOut, setScrapeOut] = useState<ScrapeResult | undefined>();
  const [shotUrl, setShotUrl] = useState<string | undefined>();

  const run = async () => {
    setBusy(true); setErr(undefined); setScrapeOut(undefined); setShotUrl(undefined);
    try {
      if (mode === "scrape") setScrapeOut(await scrape(url, format));
      else setShotUrl((await screenshot(url, fullPage)).url);
    } catch (e) {
      setErr(e instanceof AuthError ? "Enter a valid API key." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dispatch">
      <div className="seg">
        <button className={mode === "scrape" ? "active" : ""} onClick={() => setMode("scrape")}>Scrape</button>
        <button className={mode === "screenshot" ? "active" : ""} onClick={() => setMode("screenshot")}>Screenshot</button>
      </div>
      <div className="form-row">
        <input className="url" type="text" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        {mode === "scrape" ? (
          <select value={format} onChange={(e) => setFormat(e.target.value as "text" | "markdown")}>
            <option value="markdown">markdown</option>
            <option value="text">text</option>
          </select>
        ) : (
          <label className="opt"><input type="checkbox" checked={fullPage} onChange={(e) => setFullPage(e.target.checked)} /> full page</label>
        )}
        <button className="primary" disabled={busy || !url} onClick={run}>{busy ? "Dispatching…" : "Run"}</button>
      </div>
      {err && <p className="note error">{err}</p>}
      {scrapeOut && <pre>{JSON.stringify(scrapeOut, null, 2)}</pre>}
      {shotUrl && <img className="shot" src={shotUrl} alt="screenshot result" />}
    </div>
  );
}
