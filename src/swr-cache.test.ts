import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SWRCache, SWRPresets } from './swr-cache';

describe('SWRCache', () => {
  let cache: SWRCache;

  beforeEach(() => {
    cache = new SWRCache(100);
  });

  // ── set / get ──────────────────────────────────────────────────

  it('set and get a value', () => {
    cache.set('key', { name: 'test' });
    expect(cache.get('key')).toEqual({ name: 'test' });
  });

  it('get returns null for missing key', () => {
    expect(cache.get('nope')).toBeNull();
  });

  it('LRU eviction when maxSize is reached', () => {
    const small = new SWRCache(3);
    small.set('a', 1);
    small.set('b', 2);
    small.set('c', 3);
    small.set('d', 4); // should evict 'a'
    expect(small.get('a')).toBeNull();
    expect(small.get('d')).toBe(4);
  });

  // ── isFresh / isStale / isExpired ──────────────────────────────

  it('isFresh returns true within ttl', () => {
    cache.set('f', 1, { ttl: 60_000, maxAge: 300_000 });
    expect(cache.isFresh('f')).toBe(true);
  });

  it('isFresh returns false for missing key', () => {
    expect(cache.isFresh('missing')).toBe(false);
  });

  it('isExpired returns true for missing key', () => {
    expect(cache.isExpired('missing')).toBe(true);
  });

  it('isStale returns true for missing key', () => {
    expect(cache.isStale('missing')).toBe(true);
  });

  // ── swr ────────────────────────────────────────────────────────

  it('swr fetches data when cache is empty', async () => {
    const fetcher = vi.fn(async () => 'fresh-data');
    const result = await cache.swr('key', fetcher);
    expect(result).toBe('fresh-data');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('swr returns cached data without calling fetcher when fresh', async () => {
    const fetcher = vi.fn(async () => 'updated');
    cache.set('cached', 'original', { ttl: 60_000, maxAge: 300_000 });
    const result = await cache.swr('cached', fetcher, { ttl: 60_000, maxAge: 300_000 });
    expect(result).toBe('original');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('swr deduplicates concurrent requests', async () => {
    let callCount = 0;
    const fetcher = () => new Promise<number>((resolve) => {
      callCount++;
      setTimeout(() => resolve(callCount), 50);
    });

    const [r1, r2, r3] = await Promise.all([
      cache.swr('dedup', fetcher, { dedupingInterval: 5_000 }),
      cache.swr('dedup', fetcher, { dedupingInterval: 5_000 }),
      cache.swr('dedup', fetcher, { dedupingInterval: 5_000 }),
    ]);

    // All should get the same result
    expect(r1).toBe(r2);
    expect(r2).toBe(r3);
    // Fetcher should only be called once
    expect(callCount).toBe(1);
  });

  it('swr propagates fetcher errors', async () => {
    const fetcher = async () => { throw new Error('network error'); };
    await expect(cache.swr('err', fetcher)).rejects.toThrow('network error');
  });

  // ── invalidate / invalidatePattern ─────────────────────────────

  it('invalidate removes a key', () => {
    cache.set('temp', 'value');
    cache.invalidate('temp');
    expect(cache.get('temp')).toBeNull();
  });

  it('invalidatePattern removes matching keys', () => {
    cache.set('user:1:profile', 'p1');
    cache.set('user:2:profile', 'p2');
    cache.set('org:1:settings', 'o1');
    cache.invalidatePattern('user:*');
    expect(cache.get('user:1:profile')).toBeNull();
    expect(cache.get('user:2:profile')).toBeNull();
    expect(cache.get('org:1:settings')).toBe('o1');
  });

  // ── mutate ─────────────────────────────────────────────────────

  it('mutate updates cache optimistically', () => {
    cache.set('counter', 0);
    cache.mutate<number>('counter', (current) => (current ?? 0) + 1);
    expect(cache.get('counter')).toBe(1);
  });

  it('mutate works when key does not exist', () => {
    cache.mutate<string>('new-key', (current) => current ?? 'default');
    expect(cache.get('new-key')).toBe('default');
  });

  // ── subscribe ──────────────────────────────────────────────────

  it('subscribe receives updates from mutate', () => {
    const received: number[] = [];
    cache.subscribe<number>('sub-key', (data) => received.push(data));
    cache.mutate<number>('sub-key', () => 42);
    expect(received).toEqual([42]);
  });

  it('unsubscribe stops receiving updates', () => {
    const received: number[] = [];
    const unsub = cache.subscribe<number>('sub-key', (data) => received.push(data));
    cache.mutate<number>('sub-key', () => 1);
    unsub();
    cache.mutate<number>('sub-key', () => 2);
    expect(received).toEqual([1]);
  });

  // ── clear / getStats ──────────────────────────────────────────

  it('clear empties the cache', () => {
    cache.set('a', 1);
    cache.set('b', 2);
    cache.clear();
    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')).toBeNull();
  });

  it('getStats reports correct counts', () => {
    cache.set('fresh1', 1, { ttl: 60_000, maxAge: 300_000 });
    cache.set('fresh2', 2, { ttl: 60_000, maxAge: 300_000 });

    const stats = cache.getStats();
    expect(stats.total).toBe(2);
    expect(stats.fresh).toBe(2);
    expect(stats.stale).toBe(0);
    expect(stats.expired).toBe(0);
  });
});

describe('SWRPresets', () => {
  it('has expected preset keys', () => {
    expect(SWRPresets).toHaveProperty('realtime');
    expect(SWRPresets).toHaveProperty('frequent');
    expect(SWRPresets).toHaveProperty('standard');
    expect(SWRPresets).toHaveProperty('slow');
    expect(SWRPresets).toHaveProperty('static');
  });

  it('presets have valid ttl and maxAge', () => {
    for (const [name, preset] of Object.entries(SWRPresets)) {
      expect(preset.ttl).toBeGreaterThan(0);
      expect(preset.maxAge).toBeGreaterThan(preset.ttl!);
    }
  });
});
