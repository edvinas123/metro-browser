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
      <h1>Metro Browser — Console</h1>
      <KeyBar onChange={() => setRev((r) => r + 1)} />
      <nav className="tabs">
        {(["overview", "sessions", "playground"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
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
