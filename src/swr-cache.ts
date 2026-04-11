/**
 * @omnifolio/tiered-cache — SWR Cache
 *
 * In-memory cache with stale-while-revalidate pattern,
 * request deduplication, background refresh, and LRU eviction.
 *
 * Ideal for client-side or server-side scenarios where you want
 * instant responses with automatic background freshness.
 *
 * Built by OmniFolio — https://omnifolio.app
 */

import type { SWROptions, CacheStats } from './types';

// ── Internal types ───────────────────────────────────────────────

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  expiresAt: number;
  staleAt: number;
  isRevalidating: boolean;
}

interface PendingRequest<T> {
  promise: Promise<T>;
  timestamp: number;
}

const DEFAULT_OPTIONS: Required<SWROptions> = {
  ttl: 30_000,
  maxAge: 300_000,
  dedupingInterval: 2_000,
};

// ── SWR Cache class ──────────────────────────────────────────────

export class SWRCache {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private cache: Map<string, CacheEntry<any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pending: Map<string, PendingRequest<any>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private subscribers: Map<string, Set<(data: any) => void>>;
  private maxSize: number;

  constructor(maxSize = 500) {
    this.cache = new Map();
    this.pending = new Map();
    this.subscribers = new Map();
    this.maxSize = maxSize;
  }

  /**
   * Get data with stale-while-revalidate semantics.
   *
   * - Fresh data: returned immediately
   * - Stale data: returned immediately, revalidated in background
   * - Expired/missing: fetched with request deduplication
   */
  async swr<T>(
    key: string,
    fetcher: () => Promise<T>,
    options?: SWROptions,
  ): Promise<T> {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const now = Date.now();

    const cached = this.cache.get(key);

    if (cached) {
      // Fresh
      if (now < cached.staleAt) {
        return cached.data as T;
      }
      // Stale but not expired — serve stale, refresh in background
      if (now < cached.expiresAt) {
        this.revalidateInBackground(key, fetcher, opts);
        return cached.data as T;
      }
    }

    // Expired or missing — fetch with dedup
    return this.fetchWithDedup(key, fetcher, opts);
  }

  /** Set a value directly (bypassing SWR fetch logic) */
  set<T>(key: string, data: T, options?: SWROptions): void {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const now = Date.now();

    // LRU eviction
    if (this.cache.size >= this.maxSize) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }

    this.cache.set(key, {
      data,
      timestamp: now,
      staleAt: now + opts.ttl,
      expiresAt: now + opts.maxAge,
      isRevalidating: false,
    });
  }

  /** Get a value without triggering revalidation */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    return entry ? (entry.data as T) : null;
  }

  /** Check if a key's data is fresh (not stale) */
  isFresh(key: string): boolean {
    const entry = this.cache.get(key);
    return entry ? Date.now() < entry.staleAt : false;
  }

  /** Check if a key's data is stale (but not expired) */
  isStale(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return true;
    const now = Date.now();
    return now >= entry.staleAt && now < entry.expiresAt;
  }

  /** Check if a key's data is expired */
  isExpired(key: string): boolean {
    const entry = this.cache.get(key);
    return !entry || Date.now() >= entry.expiresAt;
  }

  /** Subscribe to updates for a key. Returns an unsubscribe function. */
  subscribe<T>(key: string, callback: (data: T) => void): () => void {
    if (!this.subscribers.has(key)) {
      this.subscribers.set(key, new Set());
    }
    this.subscribers.get(key)!.add(callback);
    return () => {
      this.subscribers.get(key)?.delete(callback);
    };
  }

  /** Invalidate a single key */
  invalidate(key: string): void {
    this.cache.delete(key);
  }

  /** Invalidate all keys matching a glob-like pattern (uses `*` as wildcard) */
  invalidatePattern(pattern: string): void {
    const regex = new RegExp(pattern.replace(/\*/g, '.*'));
    for (const key of this.cache.keys()) {
      if (regex.test(key)) this.cache.delete(key);
    }
  }

  /** Optimistic mutation: update cache and notify subscribers immediately */
  mutate<T>(key: string, mutator: (current: T | null) => T): void {
    const current = this.get<T>(key);
    const newData = mutator(current);
    this.set(key, newData);
    this.notifySubscribers(key, newData);
  }

  /** Clear all entries */
  clear(): void {
    this.cache.clear();
  }

  /** Get cache statistics */
  getStats(): CacheStats {
    let fresh = 0, stale = 0, expired = 0;
    const now = Date.now();

    for (const entry of this.cache.values()) {
      if (now < entry.staleAt) fresh++;
      else if (now < entry.expiresAt) stale++;
      else expired++;
    }

    return { total: this.cache.size, fresh, stale, expired };
  }

  // ── Internals ────────────────────────────────────────────────

  private async fetchWithDedup<T>(
    key: string,
    fetcher: () => Promise<T>,
    opts: Required<SWROptions>,
  ): Promise<T> {
    const now = Date.now();

    const existing = this.pending.get(key);
    if (existing && now - existing.timestamp < opts.dedupingInterval) {
      return existing.promise as Promise<T>;
    }

    const promise = fetcher()
      .then((data) => {
        this.set(key, data, opts);
        this.pending.delete(key);
        this.notifySubscribers(key, data);
        return data;
      })
      .catch((error) => {
        this.pending.delete(key);
        throw error;
      });

    this.pending.set(key, { promise, timestamp: now });
    return promise;
  }

  private async revalidateInBackground<T>(
    key: string,
    fetcher: () => Promise<T>,
    opts: Required<SWROptions>,
  ): Promise<void> {
    const cached = this.cache.get(key);
    if (!cached || cached.isRevalidating) return;

    cached.isRevalidating = true;

    try {
      const data = await fetcher();
      this.set(key, data, opts);
      this.notifySubscribers(key, data);
    } catch (error) {
      console.error(`[SWRCache] Background revalidation failed for ${key}:`, error);
    } finally {
      const entry = this.cache.get(key);
      if (entry) entry.isRevalidating = false;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private notifySubscribers(key: string, data: any): void {
    this.subscribers.get(key)?.forEach((cb) => cb(data));
  }
}

// ── Preset configurations ────────────────────────────────────────

export const SWRPresets: Record<string, SWROptions> = {
  /** 15s fresh, 1min max — real-time data */
  realtime: { ttl: 15_000, maxAge: 60_000 },
  /** 30s fresh, 5min max — frequent updates */
  frequent: { ttl: 30_000, maxAge: 300_000 },
  /** 1min fresh, 10min max — standard */
  standard: { ttl: 60_000, maxAge: 600_000 },
  /** 5min fresh, 1hr max — slow-changing data */
  slow: { ttl: 300_000, maxAge: 3_600_000 },
  /** 1hr fresh, 24hr max — nearly static data */
  static: { ttl: 3_600_000, maxAge: 86_400_000 },
};
