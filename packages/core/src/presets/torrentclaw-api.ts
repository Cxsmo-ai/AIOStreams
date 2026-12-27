import { Stream, UserData } from '../db/index.js';
import {
  constants,
  createLogger,
  getSimpleTextHash,
  makeRequest,
} from '../utils/index.js';

const API_BASE_URL = 'https://torrentclaw.com';
const LIVE_TTL_MS = 90_000;
const STATIC_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1_000;
const logger = createLogger('torrentclaw-api');

export type TorrentClawApiTorrent = {
  infoHash?: string | null;
  rawTitle?: string | null;
  quality?: string | null;
  codec?: string | null;
  sourceType?: string | null;
  sizeBytes?: string | number | null;
  seeders?: number | null;
  leechers?: number | null;
  source?: string | null;
  qualityScore?: number | null;
  uploadedAt?: string | null;
  languages?: string[] | null;
  audioCodec?: string | null;
  audioTracks?: Array<Record<string, unknown>> | null;
  subtitleTracks?: Array<Record<string, unknown>> | null;
  videoInfo?: Record<string, unknown> | null;
  scanStatus?: string | null;
  threatLevel?: string | null;
  torrentFiles?: Array<Record<string, unknown>> | null;
  hdrType?: string | null;
  audioChannels?: string | number | null;
  releaseGroup?: string | null;
  isProper?: boolean | null;
  isRepack?: boolean | null;
  isRemastered?: boolean | null;
  season?: number | null;
  episode?: number | null;
  /** Episode numbers/identifiers actually present in a season-pack torrent. */
  packEpisodes?: unknown;
  /** Title-level season metadata returned by search with include=seasons. */
  seasons?: TorrentClawSeason[];
  subtitleLanguages?: string[] | null;
};

export type TorrentClawEpisode = {
  episode: number;
  name?: string;
  overview?: string | null;
  stillUrl?: string | null;
  airDate?: string | null;
  runtime?: number | null;
  voteAverage?: number | null;
};

export type TorrentClawSeason = {
  season: number;
  episodeCount: number;
  posterUrl?: string | null;
  /** Returned only by exact-title lookups that explicitly request episodes. */
  episodes?: TorrentClawEpisode[];
};

export type TorrentClawServiceConfig = {
  apiKey: string;
  unarrUrl: string;
};

/** Preserve only TorrentClaw's own credential for its internal P2P wrapper. */
export function getTorrentClawServiceWrapEntries(
  userData: UserData,
  presetType: string
): NonNullable<UserData['services']> {
  if (presetType !== 'torrentclaw') return [];
  return (userData.services || []).filter(
    (service) =>
      service.id === constants.TORRENTCLAW_SERVICE && service.enabled !== false
  );
}

type CacheEntry<T> = { value: T; expires: number };

const liveCache = new Map<string, CacheEntry<TorrentClawApiTorrent[]>>();
const staticCache = new Map<string, CacheEntry<TorrentClawApiTorrent[]>>();
const inFlight = new Map<string, Promise<TorrentClawApiTorrent[]>>();
const seasonMetadataCache = new Map<
  string,
  CacheEntry<TorrentClawSeason[] | null>
>();

function setBounded<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  ttl: number
): void {
  cache.delete(key);
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    cache.delete(oldest);
  }
  cache.set(key, { value, expires: Date.now() + ttl });
}

function getFresh<T>(cache: Map<string, CacheEntry<T>>, key: string) {
  const entry = cache.get(key);
  if (!entry || entry.expires <= Date.now()) return undefined;
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function staticTorrent(torrent: TorrentClawApiTorrent): TorrentClawApiTorrent {
  const { seeders: _seeders, leechers: _leechers, ...metadata } = torrent;
  return metadata;
}

function torrentIdentity(torrent: TorrentClawApiTorrent): string {
  return [
    String(torrent.infoHash || '').toLowerCase(),
    normaliseRelease(torrent.rawTitle),
    String(torrent.source || '').toLowerCase(),
    String(torrent.sizeBytes || ''),
  ].join('|');
}

function mergeLayers(
  staticItems: TorrentClawApiTorrent[],
  liveItems: TorrentClawApiTorrent[]
): TorrentClawApiTorrent[] {
  const liveByIdentity = new Map(
    liveItems.map((item) => [torrentIdentity(item), item])
  );
  const merged = staticItems.map((item) => ({
    ...item,
    ...(liveByIdentity.get(torrentIdentity(item)) || {}),
  }));
  const seen = new Set(merged.map(torrentIdentity));
  for (const item of liveItems) {
    if (!seen.has(torrentIdentity(item))) merged.push(item);
  }
  return merged;
}

function positiveNumber(value: unknown): number | undefined {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    typeof value === 'boolean'
  ) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Convert authenticated TorrentClaw search results into ordinary P2P streams.
 * The API intentionally omits info hashes without an account key, so only
 * complete, valid hashes are exposed to AIOStreams' existing service wrapper.
 */
export function createTorrentClawApiStreams(
  torrents: TorrentClawApiTorrent[],
  existingStreams: Stream[] = []
): Stream[] {
  const seen = new Set(
    existingStreams
      .map((stream) => String(stream.infoHash || '').toLowerCase())
      .filter(Boolean)
  );
  const streams: Stream[] = [];

  for (const torrent of torrents) {
    const infoHash = String(torrent.infoHash || '')
      .trim()
      .toLowerCase();
    const filename = String(torrent.rawTitle || '').trim();
    if (!/^[a-f0-9]{40}$/.test(infoHash) || !filename || seen.has(infoHash)) {
      continue;
    }
    seen.add(infoHash);

    const size = positiveNumber(torrent.sizeBytes);
    const seeders = positiveNumber(torrent.seeders);
    const quality = String(torrent.quality || '').trim();
    const score = positiveNumber(torrent.qualityScore);
    const title = [
      filename,
      seeders !== undefined ? `👤 ${seeders}` : undefined,
      score !== undefined ? `🟢 ${score}/100` : undefined,
    ]
      .filter(Boolean)
      .join('\n');

    streams.push({
      infoHash,
      name: `TorrentClaw${quality ? ` ${quality}` : ''}`,
      title,
      behaviorHints: {
        filename,
        ...(size !== undefined && size > 0 ? { videoSize: size } : {}),
        ...(seeders !== undefined ? { seeders } : {}),
        tcMetadata: torrent,
      },
    } as Stream);
  }

  return streams;
}

export function normaliseRelease(value: unknown): string {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

export function getTorrentClawServiceConfig(
  userData: UserData
): TorrentClawServiceConfig | undefined {
  const service = userData.services?.find(
    (candidate) =>
      candidate.id === constants.TORRENTCLAW_SERVICE &&
      candidate.enabled !== false
  );
  const apiKey =
    typeof service?.credentials?.apiKey === 'string'
      ? service.credentials.apiKey.trim()
      : undefined;
  if (!apiKey) return undefined;
  const configuredUrl =
    typeof service?.credentials?.unarrUrl === 'string'
      ? service.credentials.unarrUrl.trim()
      : undefined;
  return {
    apiKey,
    unarrUrl: configuredUrl || 'https://unarr.app',
  };
}

export function isTrustedTorrentClawUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'torrentclaw.com' ||
        url.hostname.endsWith('.torrentclaw.com'))
    );
  } catch {
    return false;
  }
}

/**
 * Account-linked TorrentClaw manifests can explicitly disable P2P in a
 * base64url-encoded options segment. Respect that choice when deciding
 * whether AIOStreams should create its separate internal P2P/service-wrap
 * addon. Public/default manifests retain the existing auto-wrap behavior.
 */
export function isTorrentClawP2PDisabledManifest(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      (url.hostname !== 'torrentclaw.com' &&
        !url.hostname.endsWith('.torrentclaw.com'))
    ) {
      return false;
    }

    for (const segment of url.pathname.split('/').filter(Boolean)) {
      if (segment.length > 8_192) continue;
      try {
        const decoded = Buffer.from(segment, 'base64url').toString('utf8');
        const options: unknown = JSON.parse(decoded);
        if (
          typeof options === 'object' &&
          options !== null &&
          'noP2P' in options &&
          options.noP2P === true
        ) {
          return true;
        }
      } catch {
        // Most path segments are route names or opaque account tokens.
      }
    }
  } catch {
    return false;
  }

  return false;
}

export function buildTorrentClawHeaders(options: {
  manifestUrl: string;
  userAgent: string;
  apiKey?: string;
}): Record<string, string> {
  return {
    'User-Agent': options.userAgent,
    'X-Search-Source': 'aiostreams',
    ...(options.apiKey && isTrustedTorrentClawUrl(options.manifestUrl)
      ? { Authorization: `Bearer ${options.apiKey}` }
      : {}),
  };
}

export function torrentClawAuthScope(apiKey?: string): string {
  return apiKey ? getSimpleTextHash(apiKey).slice(0, 16) : 'anonymous';
}

function streamText(stream: Stream): string {
  return [stream.name, stream.title, stream.description]
    .filter(Boolean)
    .join('\n');
}

function hintedMetadata(stream: Stream): TorrentClawApiTorrent | undefined {
  const value = (stream.behaviorHints as Record<string, unknown> | undefined)
    ?.tcMetadata;
  return value && typeof value === 'object'
    ? (value as TorrentClawApiTorrent)
    : undefined;
}

function streamScore(stream: Stream): number | undefined {
  const hinted = positiveNumber(hintedMetadata(stream)?.qualityScore);
  if (hinted !== undefined) return hinted;
  const match = streamText(stream).match(/\b(\d{1,3})\/100\b/);
  return match ? Number(match[1]) : undefined;
}

function streamSeeders(stream: Stream): number | undefined {
  const hints = stream.behaviorHints as Record<string, unknown> | undefined;
  const hinted = positiveNumber(
    hintedMetadata(stream)?.seeders ?? hints?.seeders
  );
  if (hinted !== undefined) return hinted;
  const match = streamText(stream).match(/[👥👤]\s*(\d+)/u);
  return match ? Number(match[1]) : undefined;
}

function streamSize(stream: Stream): number | undefined {
  return positiveNumber(
    stream.behaviorHints?.videoSize ??
      (stream as Record<string, unknown>).sizeBytes ??
      (stream as Record<string, unknown>).size
  );
}

function candidateNames(stream: Stream): string[] {
  return [
    stream.behaviorHints?.filename,
    (stream.behaviorHints as Record<string, unknown> | undefined)?.folderName,
    stream.name,
  ]
    .map(normaliseRelease)
    .filter(Boolean);
}

export function matchTorrentClawTorrent(
  stream: Stream,
  torrents: TorrentClawApiTorrent[]
): TorrentClawApiTorrent | undefined {
  const hash = String(stream.infoHash || '').toLowerCase();
  if (hash) {
    const byHash = torrents.filter(
      (torrent) => String(torrent.infoHash || '').toLowerCase() === hash
    );
    if (byHash.length === 1) return byHash[0];
  }

  const score = streamScore(stream);
  const seeders = streamSeeders(stream);
  if (score !== undefined && seeders !== undefined) {
    const exact = torrents.filter(
      (torrent) =>
        positiveNumber(torrent.qualityScore) === score &&
        positiveNumber(torrent.seeders) === seeders
    );
    if (exact.length === 1) return exact[0];
  }

  const names = candidateNames(stream);
  const exactTitle = torrents.filter((torrent) =>
    names.includes(normaliseRelease(torrent.rawTitle))
  );
  if (exactTitle.length === 1) return exactTitle[0];

  const size = streamSize(stream);
  if (size) {
    const sameSize = torrents.filter((torrent) => {
      const candidateSize = positiveNumber(torrent.sizeBytes);
      return (
        candidateSize !== undefined &&
        Math.abs(candidateSize - size) / Math.max(candidateSize, size) <= 0.01
      );
    });
    if (sameSize.length === 1) return sameSize[0];
    if (score !== undefined) {
      const sameSizeAndScore = sameSize.filter(
        (torrent) => positiveNumber(torrent.qualityScore) === score
      );
      if (sameSizeAndScore.length === 1) return sameSizeAndScore[0];
    }
  }

  return undefined;
}

async function requestTorrentClawTorrents(options: {
  id: string;
  type: string;
  apiKey?: string;
  timeout: number;
}): Promise<TorrentClawApiTorrent[]> {
  const parts = options.id.split(':');
  const url = new URL('/api/v1/search', API_BASE_URL);
  // Exact IMDb lookup avoids fuzzy-title collisions (especially long-running
  // shows). Keep the previous query mode for non-IMDb identifiers.
  if (/^tt\d+$/i.test(parts[0])) url.searchParams.set('imdbid', parts[0]);
  else url.searchParams.set('q', parts[0]);
  url.searchParams.set('type', options.type === 'series' ? 'show' : 'movie');
  // Request the maximum documented page size. For an exact ID, TorrentClaw
  // returns the title's available torrents together in its result object.
  url.searchParams.set('limit', '50');
  if (options.type === 'series') url.searchParams.set('include', 'seasons');
  if (options.type === 'series' && parts[1]) {
    url.searchParams.set('season', parts[1]);
  }
  if (options.type === 'series' && parts[2]) {
    url.searchParams.set('episode', parts[2]);
  }
  const response = await makeRequest(url.toString(), {
    timeout: options.timeout,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'AIOStreams TorrentClaw metadata enrichment',
      'X-Search-Source': 'aiostreams',
      ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    },
  });
  if (!response.ok) {
    throw new Error(`TorrentClaw enrichment failed (${response.status})`);
  }
  const payload = (await response.json()) as {
    results?: Array<{
      imdbId?: string | null;
      torrents?: unknown;
      seasons?: TorrentClawSeason[];
    }>;
  };
  const requestedId = parts[0].toLowerCase();
  const result = (payload.results || []).find(
    (item) => String(item.imdbId || '').toLowerCase() === requestedId
  );
  if (!Array.isArray(result?.torrents)) return [];
  const seasons = Array.isArray(result.seasons) ? result.seasons : undefined;
  return (result.torrents as TorrentClawApiTorrent[]).map((torrent) => ({
    ...torrent,
    ...(seasons ? { seasons } : {}),
  }));
}

export async function getTorrentClawTorrents(options: {
  id: string;
  type: string;
  apiKey?: string;
  timeout?: number;
  maxWait?: number;
}): Promise<TorrentClawApiTorrent[]> {
  // Without a key the search API returns no hashes, and its very small quota
  // puts all of torrentclaw.com, stream feed included, into cooldown.
  if (!options.apiKey) return [];
  const cacheKey = [
    options.type,
    options.id.toLowerCase(),
    torrentClawAuthScope(options.apiKey),
  ].join(':');
  const live = getFresh(liveCache, cacheKey);
  const staticItems = getFresh(staticCache, cacheKey);
  if (live) return mergeLayers(staticItems || [], live);
  const existing = inFlight.get(cacheKey);
  if (existing) {
    if (!options.maxWait) return existing;
    return Promise.race([
      existing,
      new Promise<TorrentClawApiTorrent[]>((resolve) =>
        setTimeout(() => resolve(staticItems || []), options.maxWait)
      ),
    ]);
  }

  const request = (async () => {
    try {
      const fresh = await requestTorrentClawTorrents({
        ...options,
        timeout: Math.min(8_000, Math.max(1_500, options.timeout ?? 3_500)),
      });
      if (fresh.length) {
        setBounded(liveCache, cacheKey, fresh, LIVE_TTL_MS);
        setBounded(
          staticCache,
          cacheKey,
          fresh.map(staticTorrent),
          STATIC_TTL_MS
        );
      }
      return fresh.length ? fresh : staticItems || [];
    } catch (error) {
      logger.debug(
        { error: error instanceof Error ? error.message : String(error) },
        'TorrentClaw enrichment unavailable; preserving upstream streams'
      );
      return staticItems || [];
    }
  })();
  inFlight.set(cacheKey, request);
  request.finally(() => {
    inFlight.delete(cacheKey);
  });
  if (!options.maxWait) return request;
  return Promise.race([
    request,
    new Promise<TorrentClawApiTorrent[]>((resolve) =>
      setTimeout(() => resolve(staticItems || []), options.maxWait)
    ),
  ]);
}

/** Fetch optional episode metadata for the metadata-only Cinemeta companion. */
export async function getTorrentClawSeasonMetadata(options: {
  id: string;
  apiKey: string;
  timeout?: number;
}): Promise<TorrentClawSeason[] | undefined> {
  const imdbId = options.id.split(':')[0];
  if (!/^tt\d+$/i.test(imdbId)) return undefined;

  const cacheKey = `${imdbId.toLowerCase()}:${torrentClawAuthScope(options.apiKey)}`;
  const cached = getFresh(seasonMetadataCache, cacheKey);
  if (cached !== undefined) return cached || undefined;

  const url = new URL('/api/v1/search', API_BASE_URL);
  url.searchParams.set('imdbid', imdbId);
  url.searchParams.set('type', 'show');
  url.searchParams.set('include', 'episodes');
  url.searchParams.set('limit', '1');
  try {
    const response = await makeRequest(url.toString(), {
      timeout: Math.min(8_000, Math.max(1_500, options.timeout ?? 5_000)),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'AIOStreams Enhanced Cinemeta metadata',
        'X-Search-Source': 'aiostreams',
        Authorization: `Bearer ${options.apiKey}`,
      },
    });
    if (!response.ok)
      throw new Error(`TorrentClaw metadata failed (${response.status})`);
    const payload = (await response.json()) as {
      results?: Array<{
        imdbId?: string | null;
        seasons?: TorrentClawSeason[];
      }>;
    };
    const result = payload.results?.find(
      (item) => String(item.imdbId || '').toLowerCase() === imdbId.toLowerCase()
    );
    const seasons = Array.isArray(result?.seasons) ? result.seasons : undefined;
    setBounded(
      seasonMetadataCache,
      cacheKey,
      seasons || null,
      6 * 60 * 60 * 1000
    );
    return seasons;
  } catch (error) {
    logger.debug(
      {
        id: imdbId,
        error: error instanceof Error ? error.message : String(error),
      },
      'TorrentClaw episode metadata unavailable'
    );
    // Avoid repeatedly paying the timeout when the optional endpoint is down.
    setBounded(seasonMetadataCache, cacheKey, null, 60_000);
    return undefined;
  }
}

export async function enrichTorrentClawStreams(options: {
  streams: Stream[];
  id: string;
  type: string;
  apiKey?: string;
  timeout?: number;
  maxWait?: number;
}): Promise<Stream[]> {
  if (!/^tt\d+/i.test(options.id)) return options.streams;
  const torrents = await getTorrentClawTorrents(options);
  return enrichTorrentClawStreamsWithMetadata(options.streams, torrents);
}

export function enrichTorrentClawStreamsWithMetadata(
  streams: Stream[],
  torrents: TorrentClawApiTorrent[]
): Stream[] {
  if (!torrents.length) return streams;
  return streams.flatMap((stream) => {
    const metadata = matchTorrentClawTorrent(stream, torrents);
    if (!metadata) return [stream];
    return [
      {
        ...stream,
        behaviorHints: {
          ...(stream.behaviorHints || {}),
          tcMetadata: metadata,
        },
      } as Stream,
    ];
  });
}

export function getTorrentClawMetadata(
  stream: Stream
): TorrentClawApiTorrent | undefined {
  return hintedMetadata(stream);
}

export function torrentClawThreatLevel(stream: Stream): string | undefined {
  const value = getTorrentClawMetadata(stream)?.threatLevel;
  return typeof value === 'string' && value.trim()
    ? value.trim().toLowerCase()
    : undefined;
}

export function isUnsafeTorrentClawStream(stream: Stream): boolean {
  const threat = torrentClawThreatLevel(stream);
  return Boolean(
    threat && !['clean', 'safe', 'none', 'unknown'].includes(threat)
  );
}
