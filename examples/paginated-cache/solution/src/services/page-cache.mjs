// A small cache for pages, with three properties the task asks for:
//   1. an entry is used only until its lifetime has passed;
//   2. requests for a key that is already being loaded wait for that one load;
//   3. clear() empties it, and a load that was under way when clear() ran is not kept.
// It never holds more than `maxEntries` entries: the oldest one makes room for a new one.

/**
 * @param {{ clock: { now: () => number }, ttlMs: number, maxEntries: number }} options
 */
export function createPageCache({ clock, ttlMs, maxEntries }) {
  const entries = new Map();
  const loading = new Map();
  let clearedCount = 0;

  function fresh(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (clock.now() >= entry.expiresAt) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function remember(key, value) {
    entries.delete(key);
    if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
    entries.set(key, { value, expiresAt: clock.now() + ttlMs });
  }

  return {
    /**
     * Gives the cached value for `key`, or loads it with `load()`.
     * @returns {Promise<{ value: unknown, hit: boolean }>} `hit` is false only for the caller whose request ran the load.
     */
    async get(key, load) {
      const entry = fresh(key);
      if (entry) return { value: entry.value, hit: true };

      const underWay = loading.get(key);
      if (underWay) return { value: await underWay, hit: true };

      const startedAfterClears = clearedCount;
      const pending = Promise.resolve().then(load);
      loading.set(key, pending);
      try {
        const value = await pending;
        if (clearedCount === startedAfterClears) remember(key, value);
        return { value, hit: false };
      } finally {
        if (loading.get(key) === pending) loading.delete(key);
      }
    },

    clear() {
      entries.clear();
      loading.clear();
      clearedCount += 1;
    },

    get size() {
      return entries.size;
    },
  };
}
