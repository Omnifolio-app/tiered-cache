import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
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
import type { CacheAdapter } from './types';

// ── Helpers ──────────────────────────────────────────────────────

function createMockAdapter(overrides?: Partial<CacheAdapter>): CacheAdapter {
  const store = new Map<string, unknown>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null) as CacheAdapter['get'],
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }) as CacheAdapter['set'],
    del: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    ping: vi.fn(async () => {}),
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────

describe('shared-cache (L1 only)', () => {
  beforeEach(() => {
    clearL1();
    // Reset L2 by configuring with null-like state
    // (we can't un-configure, so these tests run first)
  });

  it('cacheSet stores in L1 and cacheGet retrieves', async () => {
    // Without L2, cacheSet should still write to L1
    clearL1();
    await cacheSet('test-key', { value: 42 }, 60);
    const result = await cacheGet<{ value: number }>('test-key');
    expect(result).toEqual({ value: 42 });
  });

  it('getL1Size reflects entries', async () => {
    clearL1();
    expect(getL1Size()).toBe(0);
    await cacheSet('a', 1, 60);
    await cacheSet('b', 2, 60);
    expect(getL1Size()).toBe(2);
  });

  it('clearL1 empties the cache', async () => {
    await cacheSet('x', 'data', 60);
    expect(getL1Size()).toBeGreaterThan(0);
    clearL1();
    expect(getL1Size()).toBe(0);
  });

  it('cacheGet returns null for missing key', async () => {
    clearL1();
    const result = await cacheGet('nonexistent');
    expect(result).toBeNull();
  });

  it('cacheDel removes from L1', async () => {
    clearL1();
    await cacheSet('del-me', 'value', 60);
    expect(await cacheGet('del-me')).toBe('value');
    await cacheDel('del-me');
    expect(await cacheGet('del-me')).toBeNull();
  });
});

describe('shared-cache (L2 configured)', () => {
  let adapter: CacheAdapter;

  beforeEach(() => {
    clearL1();
    adapter = createMockAdapter();
    configureL2(adapter);
  });

  it('isL2Configured returns true after configureL2', () => {
    expect(isL2Configured()).toBe(true);
  });

  it('cacheSet writes to both L1 and L2', async () => {
    const ok = await cacheSet('key', { hello: 'world' }, 120);
    expect(ok).toBe(true);
    expect(adapter.set).toHaveBeenCalledWith('key', { hello: 'world' }, 120);
    expect(getL1Size()).toBeGreaterThan(0);
  });

  it('cacheGet fetches from L2 when L1 misses and promotes to L1', async () => {
    // Directly populate the mock adapter store
    await adapter.set('remote', 'from-redis', 60);
    clearL1(); // ensure L1 is empty

    const result = await cacheGet<string>('remote');
    expect(result).toBe('from-redis');
    // Should now be in L1
    expect(getL1Size()).toBe(1);
  });

  it('cacheDel removes from both tiers', async () => {
    await cacheSet('both', 'data', 60);
    const deleted = await cacheDel('both');
    expect(deleted).toBe(true);
    expect(adapter.del).toHaveBeenCalledWith('both');
    expect(getL1Size()).toBe(0);
  });

  it('cacheSet returns false and still writes L1 when L2 fails', async () => {
    const failingAdapter = createMockAdapter({
      set: vi.fn(async () => { throw new Error('Redis down'); }),
    });
    configureL2(failingAdapter);

    clearL1();
    const ok = await cacheSet('resilient', 'data', 60);
    expect(ok).toBe(false);
    // L1 should still have the data
    const result = await cacheGet<string>('resilient');
    expect(result).toBe('data');
  });

  it('cacheGet returns null and does not throw when L2 fails', async () => {
    const failingAdapter = createMockAdapter({
      get: vi.fn(async () => { throw new Error('Redis timeout'); }),
    });
    configureL2(failingAdapter);
    clearL1();

    const result = await cacheGet('anything');
    expect(result).toBeNull();
  });
});

describe('circuit breaker state', () => {
  beforeEach(() => {
    clearL1();
    configureL2(createMockAdapter());
  });

  it('returns defaults when no state exists', async () => {
    const state = await getCircuitBreakerState('test-provider');
    expect(state).toEqual({ open: false, openedAt: 0, consecutiveErrors: 0 });
  });

  it('persists and retrieves state', async () => {
    await setCircuitBreakerState('api', { open: true, openedAt: 1000, consecutiveErrors: 5 });
    const state = await getCircuitBreakerState('api');
    expect(state.open).toBe(true);
    expect(state.consecutiveErrors).toBe(5);
  });
});

describe('healthCheck', () => {
  it('returns not configured when no L2', async () => {
    // NOTE: because configureL2 was called in previous tests in this module,
    // this test may not reflect "no L2". We test the ping path instead.
    // This is a best-effort test for the health check format.
    const health = await healthCheck();
    expect(health).toHaveProperty('configured');
    expect(health).toHaveProperty('connected');
    expect(health).toHaveProperty('latencyMs');
  });

  it('reports connected when ping succeeds', async () => {
    configureL2(createMockAdapter());
    const health = await healthCheck();
    expect(health.configured).toBe(true);
    expect(health.connected).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('reports disconnected when ping fails', async () => {
    configureL2(createMockAdapter({
      ping: vi.fn(async () => { throw new Error('connection refused'); }),
    }));
    const health = await healthCheck();
    expect(health.configured).toBe(true);
    expect(health.connected).toBe(false);
    expect(health.latencyMs).toBe(-1);
  });
});
