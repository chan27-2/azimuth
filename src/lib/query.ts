import { useCallback, useEffect, useSyncExternalStore } from "react";

export type QueryError = { message: string; code?: string; detail?: unknown };
type Entry<T> = { data?: T; error?: QueryError; loading: boolean; at?: number; promise?: Promise<void> };
const cache = new Map<string, Entry<unknown>>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
const IDLE: Entry<never> = { loading: false };

export function fetchQuery<T>(key: string, fn: () => Promise<T>, force = false) {
  const cur = cache.get(key) as Entry<T> | undefined;
  if (cur?.promise && !force) return cur.promise;
  if (cur?.data !== undefined && !force) return Promise.resolve();
  const promise = fn().then(
    (data) => { cache.set(key, { data, loading: false, at: Date.now() }); emit(); },
    (e) => {
      cache.set(key, { ...cache.get(key), error: { message: e?.message ?? String(e), code: e?.code, detail: e?.detail }, loading: false, promise: undefined });
      emit();
    },
  );
  cache.set(key, { ...cur, loading: true, error: undefined, promise });
  emit();
  return promise;
}

// Queries on screen right now, with the latest function that loads each, so invalidate() can run them
// again. Counted, because several components can show the same key.
const active = new Map<string, { fn: () => Promise<unknown>; n: number }>();

export function useQuery<T>(key: string | null, fn: () => Promise<T>) {
  const entry = useSyncExternalStore(subscribe, () => (key ? (cache.get(key) as Entry<T>) ?? IDLE : IDLE));
  if (key && active.has(key)) active.get(key)!.fn = fn;
  useEffect(() => {
    if (!key) return;
    const a = active.get(key) ?? { fn, n: 0 };
    a.n++;
    active.set(key, a);
    fetchQuery(key, fn);
    return () => { if (--a.n <= 0) active.delete(key); };
    // fn is recreated each render; the key fully identifies the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const reload = useCallback(() => (key ? fetchQuery(key, fn, true) : Promise.resolve()), [key, fn]);
  return { data: entry.data as T | undefined, error: entry.error?.message, errorInfo: entry.error, loading: entry.loading || (!!key && !entry.data && !entry.error), at: entry.at, reload };
}

// Reads a cached result and re-renders when it changes, without ever starting a request.
export function useCached<T>(key: string) {
  return useSyncExternalStore(subscribe, () => (cache.get(key) as Entry<T> | undefined)?.data);
}

export function peekCache<T>(key: string) {
  return (cache.get(key) as Entry<T> | undefined)?.data;
}

// Shows a result before its request has finished (or updates one in place) without changing its loading state.
export function setQueryData<T>(key: string, data: T) {
  cache.set(key, { ...(cache.get(key) ?? IDLE), data, at: Date.now() });
  emit();
}

// Loads matching results again. Queries on screen re-run straight away and keep showing their previous
// data until the new data arrives; the rest are dropped and load next time they're shown. Takes a key
// prefix or a predicate.
export function invalidate(match: string | ((key: string) => boolean)) {
  const hit = typeof match === "string" ? (k: string) => k.startsWith(match) : match;
  for (const k of [...cache.keys()]) {
    if (!hit(k)) continue;
    const a = active.get(k);
    if (a) fetchQuery(k, a.fn, true);
    else cache.delete(k);
  }
  emit();
}

// True while any matching query is loading, for a refresh button's spinner.
export function useFetching(match: (key: string) => boolean) {
  return useSyncExternalStore(subscribe, () => [...cache.entries()].some(([k, e]) => e.loading && match(k)));
}
