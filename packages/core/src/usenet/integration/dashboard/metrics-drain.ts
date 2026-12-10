import type { UsenetMetricDelta } from '../../../db/index.js';
import type {
  EngineProviderStatus,
  UsenetEngineStats,
} from '../../engine/index.js';

type Dependencies = {
  getStats: () => Promise<UsenetEngineStats | undefined>;
  persist: (deltas: UsenetMetricDelta[]) => Promise<unknown>;
};

/** Creates a serialized, retry-safe counter drainer. */
export function createUsenetMetricsDrainer({
  getStats,
  persist,
}: Dependencies) {
  let drained = new Map<string, EngineProviderStatus>();
  let running: Promise<number> | undefined;

  return function drain(): Promise<number> {
    if (running) return running;
    running = drainOnce().finally(() => {
      running = undefined;
    });
    return running;
  };

  async function drainOnce(): Promise<number> {
    const stats = await getStats();
    if (!stats) return 0;

    const deltas: UsenetMetricDelta[] = [];
    const next = new Map<string, EngineProviderStatus>();
    for (const provider of stats.providers) {
      next.set(provider.id, provider);
      let before = drained.get(provider.id);
      if (
        before &&
        (provider.articles < before.articles ||
          provider.bytes < before.bytes ||
          provider.errors < before.errors ||
          provider.missing < before.missing ||
          provider.undecodable < before.undecodable ||
          provider.fetchMs < before.fetchMs ||
          provider.busyMs < before.busyMs ||
          provider.ttfbMs < before.ttfbMs ||
          provider.ttfbSamples < before.ttfbSamples)
      ) {
        before = undefined;
      }
      const delta: UsenetMetricDelta = {
        providerId: provider.id,
        articles: provider.articles - (before?.articles ?? 0),
        bytes: provider.bytes - (before?.bytes ?? 0),
        errors: provider.errors - (before?.errors ?? 0),
        missing: provider.missing - (before?.missing ?? 0),
        undecodable: provider.undecodable - (before?.undecodable ?? 0),
        sumDurationMs: provider.fetchMs - (before?.fetchMs ?? 0),
        wallClockMs: provider.busyMs - (before?.busyMs ?? 0),
        sumTtfbMs: provider.ttfbMs - (before?.ttfbMs ?? 0),
        ttfbSamples: provider.ttfbSamples - (before?.ttfbSamples ?? 0),
      };
      if (
        delta.articles ||
        delta.errors ||
        delta.missing ||
        delta.undecodable
      ) {
        deltas.push(delta);
      }
    }

    if (deltas.length) await persist(deltas);
    // Advance only after persistence succeeds; failed writes are retried intact.
    drained = next;
    return deltas.length;
  }
}
