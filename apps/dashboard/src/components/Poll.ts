import { useEffect, useState, useCallback } from "react";

export function usePoll<T>(fn: () => Promise<T>, intervalMs: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<Error | undefined>();
  const run = useCallback(async () => {
    try {
      setData(await fn());
      setError(undefined);
    } catch (e) {
      setError(e as Error);
    }
  }, [fn]);
  useEffect(() => {
    let alive = true;
    void run();
    const t = setInterval(() => { if (alive) void run(); }, intervalMs);
    return () => { alive = false; clearInterval(t); };
  }, [run, intervalMs]);
  return { data, error, refresh: run };
}
