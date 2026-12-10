import { settingsStore } from '../../../config/index.js';
import { UsenetMetricsRepository } from '../../../db/index.js';
import { streamRegistry } from '../../../stream-sessions/index.js';
import {
  runningUsenetEngine,
  type UsenetEngineStats,
} from '../../engine/index.js';
import { providerBackupTier } from '../../types.js';
import { createUsenetMetricsDrainer } from './metrics-drain.js';
import type {
  CacheStats,
  LiveStreamInfo,
  LiveTiles,
  PoolInfo,
  ProviderSetting,
} from './types.js';

/** How old the snapshot may be before a read starts a fresh one. */
const FRESH_MS = 1_000;
/** The span the current rate is measured over. */
const RATE_WINDOW_MS = 3_000;
const MINUTE_MS = 60_000;

interface Sample {
  at: number;
  bytes: number;
  articles: number;
  errors: number;
}

let snapshot:
  { live: LiveTiles; pool: PoolInfo; cache: CacheStats } | undefined;
let refreshedAt = 0;
let refreshing: Promise<void> | undefined;
let samples: Sample[] = [];
let peak = 0;

function configProviders(): ProviderSetting[] {
  return settingsStore.current.usenet?.providers ?? [];
}

/**
 * Live tiles, pool and cache from the running engine, and the usenet streams
 * now. Answers from the last snapshot, starting a fresh one when it is stale,
 * so callers on a timer see figures at most a tick old.
 */
export function getUsenetLiveStats(): {
  live: LiveTiles;
  pool: PoolInfo;
  cache: CacheStats;
  streams: LiveStreamInfo[];
} {
  if (Date.now() - refreshedAt > FRESH_MS) void refresh();
  const current = (snapshot ??= build(undefined));
  const streams = liveStreams();
  return {
    ...current,
    live: { ...current.live, activeStreams: streams.length },
    streams,
  };
}

function refresh(): Promise<void> {
  refreshing ??= (async () => {
    const engine = runningUsenetEngine();
    const stats = await engine?.stats().catch(() => undefined);
    snapshot = build(stats);
    refreshedAt = Date.now();
  })().finally(() => (refreshing = undefined));
  return refreshing;
}

function build(stats: UsenetEngineStats | undefined): {
  live: LiveTiles;
  pool: PoolInfo;
  cache: CacheStats;
} {
  const byId = new Map(stats?.providers.map((p) => [p.id, p]));
  const connections = sum(
    configProviders().filter(
      (c) => c.enabled !== false && providerBackupTier(c) === 0
    ),
    (c) => byId.get(c.id)?.allowed ?? c.maxConnections
  );
  const cap = settingsStore.current.usenet?.maxConcurrentDownloads ?? 0;
  const pool: PoolInfo = {
    providers: configProviders().map((c) => {
      const p = byId.get(c.id);
      const backupTier = providerBackupTier(c);
      const acquired = Math.min(p?.busy ?? 0, p?.ready ?? 0);
      return {
        id: c.id,
        name: c.name,
        state: c.enabled === false ? 'disabled' : (p?.state ?? 'offline'),
        total: p?.open ?? 0,
        idle: (p?.ready ?? 0) - acquired,
        acquired,
        available: Math.max(0, (p?.allowed ?? c.maxConnections) - acquired),
        max: c.maxConnections,
        tripped: p?.tripped ?? false,
        throttled: p !== undefined && p.allowed < c.maxConnections,
        isBackup: backupTier > 0,
        backupTier,
        freeSlots: Math.max(
          0,
          (p?.allowed ?? c.maxConnections) - (p?.open ?? 0)
        ),
        // The engine's measure of the last transfers, kept while none run.
        throughput: acquired > 0 ? (p?.rate ?? 0) : 0,
        queued: p?.queued ?? 0,
        lastDialOkAt: ago(p?.signedInMsAgo),
        lastDialError: p?.lastDialError
          ? {
              at: ago(p.dialFailedMsAgo) ?? Date.now(),
              kind: 'dial',
              message: p.lastDialError,
            }
          : undefined,
      };
    }),
    globalDownloadsInUse: sum(stats?.providers, (p) => p.busy),
    globalDownloadMax: cap > 0 ? Math.min(cap, connections) : connections,
    globalDownloadsOnWire: sum(stats?.providers, (p) => p.busy),
    globalDownloadsWaiting: sum(stats?.providers, (p) => p.queued),
  };
  const hits = (stats?.cache.memoryHits ?? 0) + (stats?.cache.diskHits ?? 0);
  const misses = stats?.cache.misses ?? 0;
  const cache: CacheStats = {
    hits,
    misses,
    hitRate: hits + misses > 0 ? hits / (hits + misses) : 0,
    diskBytes: stats?.cache.diskBytes ?? 0,
    diskCount: stats?.cache.diskArticles ?? 0,
    diskHits: stats?.cache.diskHits ?? 0,
  };
  return { live: tiles(stats), pool, cache };
}

/** Rates and last-minute totals from the counters' history. */
function tiles(stats: UsenetEngineStats | undefined): LiveTiles {
  const now = Date.now();
  // Expire history even if the engine goes offline between dashboard polls.
  samples = samples.filter((s) => now - s.at <= MINUTE_MS + FRESH_MS * 5);
  if (stats) {
    const sample = {
      at: now,
      bytes: sum(stats.providers, (p) => p.bytes),
      articles: sum(stats.providers, (p) => p.articles),
      errors: sum(stats.providers, (p) => p.errors + p.missing),
    };
    // The engine started again: its counters began from zero.
    if (samples.length && sample.bytes < samples[samples.length - 1].bytes) {
      samples = [];
      peak = 0;
    }
    samples.push(sample);
  }
  if (!stats) {
    return {
      activeStreams: 0,
      currentBytesPerSec: 0,
      peakBytesPerSec: Math.round(peak),
      articlesLastMinute: 0,
      errorsLastMinute: 0,
      memoryHeld: 0,
      memoryBudget: 0,
      bytesLastMinute: 0,
    };
  }
  const latest = samples[samples.length - 1];
  const since = (span: number) =>
    samples.find((s) => latest && latest.at - s.at <= span) ?? latest;
  const recent = since(RATE_WINDOW_MS);
  const minute = since(MINUTE_MS);
  const elapsed = latest && recent ? (latest.at - recent.at) / 1000 : 0;
  const rate = elapsed > 0 ? (latest.bytes - recent.bytes) / elapsed : 0;
  peak = Math.max(peak, rate);
  return {
    activeStreams: 0,
    currentBytesPerSec: Math.round(rate),
    peakBytesPerSec: Math.round(peak),
    articlesLastMinute: latest ? latest.articles - minute.articles : 0,
    errorsLastMinute: latest ? latest.errors - minute.errors : 0,
    memoryHeld: stats?.memory.held ?? 0,
    memoryBudget: stats?.memory.budget ?? 0,
    bytesLastMinute: latest ? latest.bytes - minute.bytes : 0,
  };
}

function liveStreams(): LiveStreamInfo[] {
  return streamRegistry
    .snapshot()
    .filter((s) => s.transport === 'usenet' && s.activity === 'streaming')
    .map((s) => ({
      id: s.id,
      nzbHash: s.targetKey.split(':')[1] ?? '',
      filename: s.filename,
      size: s.size,
      start: s.start,
      bytesServed: s.currentBytes,
      bytesPerSec: s.bytesPerSec,
      openedAt: s.startedAt,
    }));
}

function ago(ms: number | null | undefined): number | undefined {
  return ms == null ? undefined : Date.now() - ms;
}

function sum<T>(items: T[] | undefined, value: (item: T) => number): number {
  return items?.reduce((n, item) => n + value(item), 0) ?? 0;
}

/** Counters as of the last drain, per provider; an engine start resets them. */
/** Fold provider counter changes into durable hourly metrics. */
export const drainUsenetMetrics = createUsenetMetricsDrainer({
  getStats: async () =>
    await runningUsenetEngine()
      ?.stats()
      .catch(() => undefined),
  persist: (deltas) => UsenetMetricsRepository.addDeltas(deltas),
});
