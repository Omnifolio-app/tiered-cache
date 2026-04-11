/**
 * @omnifolio/tiered-cache — L1/L2 Shared Cache
 *
 * Two-tier cache that solves the multi-instance problem:
 *   L1: In-memory Map per instance (5min TTL, ultra-fast)
 *   L2: Redis shared across all instances (configurable TTL)
 *
 * Without shared cache, N instances make N× API calls.
 * With tiered-cache, the first instance fetches and writes to Redis,
 * all others read from Redis — zero redundant external calls.
 *
 * Graceful degradation:
 *   No Redis → per-instance Map (dev mode)
 *   Redis down → per-instance Map (resilient)
 *   Redis slow → L1 acts as buffer
 *
 * Built by OmniFolio — https://omnifolio.app
 */

import type { CacheAdapter, CircuitBreakerState } from './types';

// ── L1: Local in-memory cache ────────────────────────────────────

const localCache = new Map<string, { data: string; expiresAt: number }>();
const DEFAULT_L1_TTL_MS = 300_000; // 5 minutes
const MAX_LOCAL_SIZE = 5_000;

let l1TtlMs = DEFAULT_L1_TTL_MS;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

function ensureCleanup() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of localCache) {
      if (now > entry.expiresAt) localCache.delete(key);
    }
    // Emergency eviction
    if (localCache.size > MAX_LOCAL_SIZE) {
      const entries = [...localCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      const toRemove = entries.slice(0, localCache.size - MAX_LOCAL_SIZE);
      for (const [key] of toRemove) localCache.delete(key);
    }
  }, 30_000);
  if (cleanupTimer && typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
    cleanupTimer.unref();
  }
}

// ── Module-level adapter (optional) ──────────────────────────────

let redisAdapter: CacheAdapter | null = null;

/**
 * Configure the L2 (Redis) adapter.
 *
 * Call this once at app startup. If never called, the cache operates
 * in L1-only mode (in-memory per instance).
 *
 * ```ts
 * import { Redis } from '@upstash/redis';
 * import { configureL2 } from '@omnifolio/tiered-cache';
 *
 * const redis = new Redis({ url: '...', token: '...' });
 * configureL2({
 *   get: (key) => redis.get(key),
 *   set: (key, value, ttl) => redis.set(key, value, { ex: ttl }),
 *   del: (key) => redis.del(key).then(() => {}),
 *   ping: () => redis.ping().then(() => {}),
 * });
 * ```
 */
export function configureL2(adapter: CacheAdapter, l1Ttl?: number): void {
  redisAdapter = adapter;
  if (l1Ttl) l1TtlMs = l1Ttl;
}

/** Check whether an L2 adapter has been configured */
export function isL2Configured(): boolean {
  return redisAdapter !== null;
}

// ── Core operations ──────────────────────────────────────────────

/**
 * Get a value from the tiered cache (L1 → L2).
 *
 * Returns `null` if not found in either layer.
 */
export async function cacheGet<T>(key: string): Promise<T | null> {
  ensureCleanup();

  // L1
  const local = localCache.get(key);
  if (local && Date.now() < local.expiresAt) {
    try {
      return JSON.parse(local.data) as T;
    } catch {
      localCache.delete(key);
    }
  }

  // L2
  if (!redisAdapter) return null;

  try {
    const data = await redisAdapter.get<T>(key);
    if (data === null || data === undefined) return null;

    // Promote to L1
    localCache.set(key, {
      data: JSON.stringify(data),
      expiresAt: Date.now() + l1TtlMs,
    });

    return data;
  } catch (error) {
    console.error(`[TieredCache] L2 GET error for ${key}:`, error);
    return null;
  }
}

/**
 * Set a value in both L1 and L2.
 *
 * Always writes to L1 (even if L2 fails).
 */
export async function cacheSet<T>(
  key: string,
  value: T,
  ttlSeconds: number,
): Promise<boolean> {
  ensureCleanup();

  // L1
  localCache.set(key, {
    data: JSON.stringify(value),
    expiresAt: Date.now() + l1TtlMs,
  });

  // L2
  if (!redisAdapter) return false;

  try {
    await redisAdapter.set(key, value, ttlSeconds);
    return true;
  } catch (error) {
    console.error(`[TieredCache] L2 SET error for ${key}:`, error);
    return false;
  }
}

/**
 * Delete a value from both L1 and L2.
 */
export async function cacheDel(key: string): Promise<boolean> {
  localCache.delete(key);
  if (!redisAdapter) return false;

  try {
    await redisAdapter.del(key);
    return true;
  } catch (error) {
    console.error(`[TieredCache] L2 DEL error for ${key}:`, error);
    return false;
  }
}

// ── Circuit breaker (shared state via L2) ────────────────────────

const CB_TTL_SECONDS = 120;

/**
 * Get circuit breaker state from the shared cache.
 */
export async function getCircuitBreakerState(
  provider: string,
): Promise<CircuitBreakerState> {
  const defaults: CircuitBreakerState = { open: false, openedAt: 0, consecutiveErrors: 0 };
  const state = await cacheGet<CircuitBreakerState>(`cb:${provider}`);
  return state || defaults;
}

/**
 * Update circuit breaker state in the shared cache.
 */
export async function setCircuitBreakerState(
  provider: string,
  state: CircuitBreakerState,
): Promise<void> {
  await cacheSet(`cb:${provider}`, state, CB_TTL_SECONDS);
}

// ── Health check ─────────────────────────────────────────────────

/**
 * Check the health of both cache tiers.
 */
export async function healthCheck(): Promise<{
  configured: boolean;
  connected: boolean;
  latencyMs: number;
}> {
  if (!redisAdapter) {
    return { configured: false, connected: false, latencyMs: -1 };
  }

  try {
    const start = Date.now();
    await redisAdapter.ping();
    return { configured: true, connected: true, latencyMs: Date.now() - start };
  } catch {
    return { configured: true, connected: false, latencyMs: -1 };
  }
}

/**
 * Clear the L1 cache entirely. Useful for tests.
 */
export function clearL1(): void {
  localCache.clear();
}

/**
 * Get L1 cache size.
 */
export function getL1Size(): number {
  return localCache.size;
}
