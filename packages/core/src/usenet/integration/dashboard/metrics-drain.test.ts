import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UsenetMetricDelta } from '../../../db/index.js';
import type { UsenetEngineStats } from '../../engine/index.js';
import { createUsenetMetricsDrainer } from './metrics-drain.js';

function stats(articles: number): UsenetEngineStats {
  return {
    providers: [
      {
        id: 'provider',
        state: 'online',
        open: 1,
        ready: 1,
        busy: 0,
        queued: 0,
        allowed: 1,
        tripped: false,
        rate: 0,
        lastDialError: null,
        articles,
        bytes: articles * 10,
        errors: 0,
        missing: 0,
        undecodable: 0,
        zeroed: 0,
        fetchMs: articles,
        busyMs: articles,
        ttfbMs: articles,
        ttfbSamples: articles,
      },
    ],
    cache: {
      memoryHits: 0,
      diskHits: 0,
      misses: 0,
      diskBytes: 0,
      diskArticles: 0,
    },
    memory: { held: 0, budget: 0 },
    releases: 0,
    streams: 0,
  };
}

test('does not advance its checkpoint when persistence fails', async () => {
  const current = stats(4);
  let attempts = 0;
  const drainer = createUsenetMetricsDrainer({
    getStats: async () => current,
    persist: async (deltas: UsenetMetricDelta[]) => {
      attempts++;
      assert.equal(deltas[0]?.articles, 4);
      if (attempts === 1) throw new Error('temporary database failure');
    },
  });

  await assert.rejects(drainer(), /temporary database failure/);
  assert.equal(await drainer(), 1);
  assert.equal(await drainer(), 0);
});

test('serializes concurrent drains and shares one persisted batch', async () => {
  let current = stats(2);
  let persistenceCalls = 0;
  let release: (() => void) | undefined;
  const drainer = createUsenetMetricsDrainer({
    getStats: async () => current,
    persist: async () => {
      persistenceCalls++;
      if (persistenceCalls === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    },
  });

  const first = drainer();
  await new Promise((resolve) => setImmediate(resolve));
  current = stats(3);
  const second = drainer();
  assert.equal(persistenceCalls, 1);
  release?.();
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.equal(await drainer(), 1);
  assert.equal(persistenceCalls, 2);
});

test('treats a reset engine counter as a fresh generation', async () => {
  let current = stats(5);
  const batches: UsenetMetricDelta[][] = [];
  const drainer = createUsenetMetricsDrainer({
    getStats: async () => current,
    persist: async (deltas) => {
      batches.push(deltas);
    },
  });
  await drainer();
  current = stats(2);
  await drainer();
  assert.equal(batches[1]?.[0]?.articles, 2);
});
