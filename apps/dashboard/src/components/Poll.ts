import { useEffect, useState, useCallback, useRef } from "react";

export function usePoll<T>(fn: () => Promise<T>, intervalMs: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<Error | undefined>();
  // Guard against setState after unmount: an in-flight fn() can resolve after
  // the component is gone (the interval clear alone doesn't cancel a pending call).
  const mounted = useRef(true);
  const run = useCallback(async () => {
    try {
      const next = await fn();
      if (mounted.current) {
        setData(next);
        setError(undefined);
      }
    } catch (e) {
      if (mounted.current) setError(e as Error);
    }
  }, [fn]);
  useEffect(() => {
    mounted.current = true;
    void run();
    const t = setInterval(() => void run(), intervalMs);
    return () => {
      mounted.current = false;
      clearInterval(t);
    };
  }, [run, intervalMs]);
  return { data, error, refresh: run };
}
