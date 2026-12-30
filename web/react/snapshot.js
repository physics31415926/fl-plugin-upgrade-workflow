// JSON responses are immutable. Reuse unchanged subtrees so memoized rows
// also survive a poll in which a different row changes.
export function shareJson(previous, next) {
  if (previous === next || !previous || !next ||
      typeof previous !== 'object' || typeof next !== 'object' ||
      Array.isArray(previous) !== Array.isArray(next)) return next;
  const keys = Object.keys(next), oldKeys = Object.keys(previous);
  // Start with the old object when the shape matches. A fully unchanged
  // response then needs no object or array copies, even for nested lists.
  const sameShape = keys.length === oldKeys.length && keys.every((key, i) => key === oldKeys[i]);
  let result = sameShape ? previous : next;
  for (const key of keys) {
    const value = shareJson(previous[key], next[key]);
    if (value === result[key]) continue;
    if (result === previous || result === next) {
      result = Array.isArray(result) ? result.slice() : { ...result };
    }
    result[key] = value;
  }
  return result;
}

// Small independently subscribed values, e.g. the time of the last good poll.
export function createStore(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}
