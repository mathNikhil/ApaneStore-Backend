// Tiny in-process TTL cache with in-flight de-duplication.
// The backend runs as ONE pm2 process (fork mode), so a per-process cache is
// enough. If you ever switch pm2 to cluster mode / several instances, each
// instance gets its own copy (still correct, just slightly less effective).
class TTLCache {
    constructor({ max = 500 } = {}) {
        this.max = max;
        this.store = new Map();     // key -> { v, exp }
        this.inflight = new Map();  // key -> Promise
    }
    get(key) {
        const e = this.store.get(key);
        if (!e) return undefined;
        if (e.exp < Date.now()) { this.store.delete(key); return undefined; }
        return e.v;
    }
    set(key, v, ttlMs) {
        if (this.store.size >= this.max) {
            // drop the oldest entry (Map keeps insertion order)
            this.store.delete(this.store.keys().next().value);
        }
        this.store.set(key, { v, exp: Date.now() + ttlMs });
    }
    // Return cached value, or run fn() once even if 100 requests arrive together.
    async wrap(key, ttlMs, fn, ttlFor) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        if (this.inflight.has(key)) return this.inflight.get(key);
        const p = (async () => {
            try {
                const v = await fn();
                this.set(key, v, ttlFor ? ttlFor(v) : ttlMs);
                return v;
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, p);
        return p;
    }
    del(key) { this.store.delete(key); }
    clear() { this.store.clear(); }
}

// Shared caches
const storeCache = new TTLCache({ max: 150 });    // resolved store rows (full config JSON!) + stock maps - keep small for RAM
const corsCache = new TTLCache({ max: 500 });     // custom-domain CORS decisions
// Finished /catalog responses (already JSON-ified and gzipped). One shared copy per store,
// so 100 shoppers opening a store cost one build, not 100. Holds only the small gzipped bytes.
const catalogBodyCache = new TTLCache({ max: 40 });

// Drop everything store-related. Called automatically when stores /
// store_domain_config / inventory rows are written (see config/database.js).
const clearStoreCaches = () => { storeCache.clear(); corsCache.clear(); catalogBodyCache.clear(); };

module.exports = { TTLCache, storeCache, corsCache, catalogBodyCache, clearStoreCaches };
