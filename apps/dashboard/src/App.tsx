import { useState } from "react";
import { KeyBar } from "./components/KeyBar";
import { Overview } from "./components/Overview";
import { Sessions } from "./components/Sessions";
import { Playground } from "./components/Playground";

type Tab = "overview" | "sessions" | "playground";

export function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [rev, setRev] = useState(0); // bump to remount views after key change

  return (
    <div className="wrap">
      <header className="signalbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <h1>Metro Browser — Console</h1>
        </div>
        <KeyBar onChange={() => setRev((r) => r + 1)} />
        <span className="live"><span className="beacon" aria-hidden="true" />Live</span>
      </header>

      <nav className="tabs">
        {(["overview", "sessions", "playground"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>

      <div key={rev}>
        {tab === "overview" && <Overview />}
        {tab === "sessions" && <Sessions />}
        {tab === "playground" && <Playground />}
      </div>
    </div>
  );
}
