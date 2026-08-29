import type { WorkerRow } from "../api";

export function WorkerCard({ w }: { w: WorkerRow }) {
  const used = w.poolSize - w.poolAvailable;
  const pct = w.poolSize > 0 ? Math.round((used / w.poolSize) * 100) : 0;
  const dot = w.poolAvailable === 0 ? "amber" : "green";
  return (
    <div className="card">
      <div className="card-head">
        <span className={`dot ${dot}`} />
        <strong>{w.id}</strong>
        <span className="badge">{w.tenant}</span>
      </div>
      <div className="muted">{w.address}</div>
      <div className="bar"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
      <div className="muted">{used}/{w.poolSize} in use</div>
    </div>
  );
}
