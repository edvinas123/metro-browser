import { useCallback } from "react";
import { overview, AuthError } from "../api";
import { usePoll } from "./Poll";
import { WorkerCard } from "./WorkerCard";

export function Overview() {
  const fn = useCallback(() => overview(), []);
  const { data, error } = usePoll(fn, 3000);

  if (error instanceof AuthError) return <p className="auth-hint">Enter an API key with the <code>admin</code> capability.</p>;
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <p className="muted">Loading…</p>;

  return (
    <div>
      <div className="totals">
        <Stat label="Workers" value={data.workers.length} />
        <Stat label="Active sessions" value={data.sessions.total} />
        <Stat label="Jobs queued" value={data.jobsQueued} />
      </div>
      <div className="grid">
        {data.workers.map((w) => <WorkerCard key={w.id} w={w} />)}
        {data.workers.length === 0 && <p className="muted">No workers registered.</p>}
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return <div className="stat"><div className="stat-value">{value}</div><div className="muted">{label}</div></div>;
}
