import { useCallback, useState } from "react";
import { listSessions, killSession, AuthError } from "../api";
import { usePoll } from "./Poll";

const secs = (ms: number) => `${Math.round(ms / 1000)}s`;

export function Sessions() {
  const fn = useCallback(() => listSessions(), []);
  const { data, error, refresh } = usePoll(fn, 3000);
  const [busy, setBusy] = useState<string | undefined>();

  const kill = async (id: string) => {
    setBusy(id);
    try { await killSession(id); await refresh(); }
    finally { setBusy(undefined); }
  };

  if (error instanceof AuthError) return <p className="auth-hint">Enter an API key with the <code>admin</code> capability.</p>;
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  if (data.length === 0) return <p className="muted">No active sessions.</p>;

  return (
    <table>
      <thead><tr><th>Session</th><th>Worker</th><th>Owner</th><th>Age</th><th>Expires in</th><th /></tr></thead>
      <tbody>
        {data.map((s) => (
          <tr key={s.id}>
            <td><code>{s.id.slice(0, 8)}</code></td>
            <td>{s.workerId}</td>
            <td>{s.owner ?? "—"}</td>
            <td>{secs(s.ageMs)}</td>
            <td>{secs(s.expiresInMs)}</td>
            <td><button className="primary" disabled={busy === s.id} onClick={() => kill(s.id)}>Kill</button></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
