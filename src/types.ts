/**
 * @omnifolio/tiered-cache — Types
 */

/** Adapter interface for plugging in any Redis client */
export interface CacheAdapter {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  ping(): Promise<void>;
}

/** Options for the SWR cache */
export interface SWROptions {
  /** Time until data is considered stale (ms). Default: 30_000 */
  ttl?: number;
  /** Time until data is completely expired (ms). Default: 300_000 */
  maxAge?: number;
  /** Deduplication interval for concurrent requests (ms). Default: 2_000 */
  dedupingInterval?: number;
}

/** Circuit breaker state (shared across instances via L2) */
export interface CircuitBreakerState {
  open: boolean;
  openedAt: number;
  consecutiveErrors: number;
}

/** Health check result */
export interface CacheHealthResult {
  l1: { size: number; fresh: number; stale: number; expired: number };
  l2: { configured: boolean; connected: boolean; latencyMs: number };
}

/** Stats about the SWR cache */
export interface CacheStats {
  total: number;
  fresh: number;
  stale: number;
  expired: number;
}
