import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createStore, shareJson } from './snapshot';

// Keep the latest response available to async callbacks, and avoid scheduling
// React updates for equal values (including clearing an already empty error).
export function useSnapshot(initial) {
  const [value, setValue] = useState(initial);
  const latest = useRef(value);
  const update = useCallback((input) => {
    const previous = latest.current;
    const result = typeof input === 'function' ? input(previous) : input;
    const next = shareJson(previous, result);
    if (next !== previous) {
      latest.current = next;
      setValue(next);
    }
  }, []);
  return [value, update];
}

export function RefreshTime({ store, prefix = '' }) {
  const time = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return time ? prefix + time : null;
}

// Stop old poll responses from painting over a mutation or a newer project.
export function usePolling(path, interval, load, errorPrefix = '') {
  const [data, setData] = useSnapshot(null),
    [error, setError] = useSnapshot('');
  const [updated] = useState(() => createStore(''));
  const revision = useRef(0),
    loading = useRef(false);
  const reload = useCallback(async () => {
    if (!path) return;
    const id = ++revision.current;
    loading.current = true;
    try {
      const result = await load(path);
      if (id === revision.current) {
        setData(result);
        updated.set(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        setError('');
      }
    } catch (e) {
      if (id === revision.current) setError(errorPrefix + e.message);
    } finally {
      if (id === revision.current) loading.current = false;
    }
  }, [path, load, errorPrefix, updated, setData, setError]);
  useEffect(() => {
    reload();
    const timer =
      interval &&
      setInterval(() => {
        if (!document.hidden && !loading.current) reload();
      }, interval);
    return () => {
      clearInterval(timer);
      revision.current++;
      loading.current = false;
    };
  }, [reload, interval]);
  return { data, error, setError, reload, updated };
}
