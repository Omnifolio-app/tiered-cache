/**
 * @omnifolio/tiered-cache
 *
 * Two-tier caching (L1 in-memory + L2 Redis) with SWR,
 * circuit breaker state, and LRU eviction.
 *
 * Built by OmniFolio — https://omnifolio.app
 */

// Shared cache (L1 + L2)
export {
  configureL2,
  isL2Configured,
  cacheGet,
  cacheSet,
  cacheDel,
  getCircuitBreakerState,
  setCircuitBreakerState,
  healthCheck,
  clearL1,
  getL1Size,
} from './shared-cache';

// SWR cache
export { SWRCache, SWRPresets } from './swr-cache';

// Types
export type {
  CacheAdapter,
  SWROptions,
  CircuitBreakerState,
  CacheHealthResult,
  CacheStats,
} from './types';
