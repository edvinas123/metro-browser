import { useCallback, useState } from "react";
import { listSessions, killSession, AuthError } from "../api";
import { usePoll } from "./Poll";

const fmt = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

export function Sessions() {
  const fn = useCallback(() => listSessions(), []);
  const { data, error, refresh } = usePoll(fn, 3000);
  const [busy, setBusy] = useState<string | undefined>();

  const kill = async (id: string) => {
    setBusy(id);
    try { await killSession(id); await refresh(); }
    finally { setBusy(undefined); }
  };

  if (error instanceof AuthError)
    return <p className="note auth-hint">Enter an API key with the <code>admin</code> capability.</p>;
  if (error) return <p className="note error">{error.message}</p>;
  if (!data) return <p className="note muted">Reading the board…</p>;
  if (data.length === 0) return <p className="note muted">Nothing in service.</p>;

  return (
    <div className="board">
      <table>
        <thead>
          <tr><th>Session</th><th>Worker</th><th>Owner</th><th>Age</th><th>Expires</th><th /></tr>
        </thead>
        <tbody>
          {data.map((s) => (
            <tr key={s.id}>
              <td>{s.id.slice(0, 8)}</td>
              <td className="count">{s.workerId}</td>
              <td>{s.owner ?? "—"}</td>
              <td className="muted">{fmt(s.ageMs)}</td>
              <td className={`expiry${s.expiresInMs < 15000 ? " soon" : ""}`}>{fmt(s.expiresInMs)}</td>
              <td style={{ textAlign: "right" }}>
                <button className="kill" disabled={busy === s.id} onClick={() => kill(s.id)}>Kill</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
