import type { WorkerRow } from "../api";

export function WorkerCard({ w }: { w: WorkerRow }) {
  const used = Math.max(0, w.poolSize - w.poolAvailable);
  const full = w.poolAvailable === 0;
  const status = full ? "hold" : "go";
  return (
    <div className="card">
      <div className="card-head">
        <span className={`dot ${status}`} aria-hidden="true" />
        <span className="card-id">{w.id}</span>
        <span className="badge">{w.tenant}</span>
      </div>
      <div className="addr">{w.address}</div>
      <div className="slots" role="img" aria-label={`${used} of ${w.poolSize} slots in use`}>
        {Array.from({ length: w.poolSize }, (_, i) => (
          <span key={i} className={`slot${i < used ? " used" : ""}${i < used && full ? " full" : ""}`} />
        ))}
      </div>
      <div className="slot-label">
        {full ? <>FULL · hold</> : <><b>{used}</b>/{w.poolSize} in service</>}
      </div>
    </div>
  );
}
