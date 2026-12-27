import bytes from 'bytes';
import {
  Addon,
  Option,
  ParsedFile,
  ParsedStream,
  PresetMetadata,
  Stream,
  UserData,
} from '../db/index.js';
import { StreamParser } from '../parser/index.js';
import FileParser from '../parser/file.js';
import { convertFlagToLanguage } from '../parser/utils.js';
import { config as appConfig } from '../config/index.js';
import {
  constants,
  convertLangCodeToName,
  createLogger,
  getSimpleTextHash,
  makeRequest,
  mapLanguageCode,
  ServiceId,
} from '../utils/index.js';
import {
  baseOptions,
  CacheKeyRequestOptions,
  Preset,
  StreamResponseHookOptions,
} from './preset.js';
import {
  filterTorrentClawPlaybackActions,
  filterTorrentClawStreamsForExposure,
  hasTorrentClawPlayableStream,
  getTorrentClawCachedStatus,
  getTorrentClawSource,
  streamText,
  type TorrentClawPlaybackOptions,
} from './torrentclaw-cache.js';
import {
  buildTorrentClawHeaders,
  enrichTorrentClawStreams,
  enrichTorrentClawStreamsWithMetadata,
  createTorrentClawApiStreams,
  getTorrentClawTorrents,
  getTorrentClawMetadata,
  getTorrentClawServiceConfig,
  isTrustedTorrentClawUrl,
  isUnsafeTorrentClawStream,
  torrentClawAuthScope,
  torrentClawThreatLevel,
} from './torrentclaw-api.js';
import { StremThruPreset } from './stremthru.js';

export const TORRENTCLAW_SUPPORTED_SERVICES: ServiceId[] = Array.from(
  new Set<ServiceId>([
    ...StremThruPreset.supportedServices,
    constants.DEEPBRID_SERVICE,
  ])
);
const torrentClawSupportedServiceSet = new Set<ServiceId>(
  TORRENTCLAW_SUPPORTED_SERVICES
);

type TorrentClawFormattingOptions = {
  useAioFormatter?: boolean;
  showEpisodeAndPackSizes?: boolean;
  showScore?: boolean;
  showTorBoxIndicator?: boolean;
  showTrueSpec?: boolean;
  showSafety?: boolean;
  showSource?: boolean;
};

type TorrentClawSafetyOptions = {
  hideUnsafe?: boolean;
};

type TorrentClawRemappingOptions = {
  enabled?: boolean;
  mode?: 'fallback' | 'merge';
  titleMatch?: 'exact' | 'contains';
  yearTolerance?: string | number;
  searchLimit?: number;
  positiveCacheMinutes?: number;
  negativeCacheMinutes?: number;
};

type TorrentClawPresetOptions = {
  playback?: TorrentClawPlaybackOptions;
  remapping?: TorrentClawRemappingOptions;
  formatting?: TorrentClawFormattingOptions;
  safety?: TorrentClawSafetyOptions;
};

type RemapCacheEntry = {
  value: string[] | null;
  expires: number;
};

type TorrentClawSearchPage<T> = {
  total?: number;
  pageSize?: number;
  results?: T[];
};

// TorrentClaw's public API currently accepts pages through page 1000.
const TORRENTCLAW_MAX_SEARCH_PAGE = 1_000;

/**
 * ID remapping wants an exact title match, which relevance ordering puts first.
 * Walking every page of a common title got the whole instance rate-limited.
 */
const TORRENTCLAW_REMAP_SEARCH_PAGES = 2;

/** Consume API search pages up to `maxPages`; page size is not a result limit. */
export async function collectAllTorrentClawSearchPages<T>(
  firstPage: TorrentClawSearchPage<T>,
  fetchPage: (page: number) => Promise<TorrentClawSearchPage<T>>,
  maxPages = TORRENTCLAW_MAX_SEARCH_PAGE
): Promise<T[]> {
  const firstResults = Array.isArray(firstPage.results)
    ? firstPage.results
    : [];
  const pageSize = Number(firstPage.pageSize);
  const total = Number(firstPage.total);
  if (!Number.isFinite(pageSize) || pageSize <= 0 || !Number.isFinite(total)) {
    return firstResults;
  }

  const reportedPageCount = Math.ceil(total / pageSize);
  const pageCount = Math.min(
    reportedPageCount,
    maxPages,
    TORRENTCLAW_MAX_SEARCH_PAGE
  );
  const results = [...firstResults];
  const failedPages: number[] = [];
  // Fetch pages in small concurrent batches to avoid flooding TorrentClaw
  // while still collecting the entire result set instead of truncating it.
  for (let page = 2; page <= pageCount; page += 4) {
    const pages = Array.from(
      { length: Math.min(4, pageCount - page + 1) },
      (_, index) => page + index
    );
    const pageResults = await Promise.allSettled(
      pages.map(async (pageNumber) => {
        try {
          return await fetchPage(pageNumber);
        } catch (firstError) {
          // A single transient page failure should not discard already fetched
          // pages or the rest of TorrentClaw's results. Retry once, then keep
          // the successfully fetched pages from this batch.
          try {
            return await fetchPage(pageNumber);
          } catch {
            throw firstError;
          }
        }
      })
    );
    for (const [index, result] of pageResults.entries()) {
      if (
        result.status === 'fulfilled' &&
        Array.isArray(result.value.results)
      ) {
        results.push(...result.value.results);
      } else {
        failedPages.push(pages[index]);
      }
    }
  }
  if (failedPages.length) {
    logger.warn(
      { failedPages, expectedPageCount: pageCount },
      'some TorrentClaw search pages failed after retry; retaining successful results'
    );
  }
  if (reportedPageCount > TORRENTCLAW_MAX_SEARCH_PAGE) {
    logger.warn(
      { reportedPageCount, providerMaxPage: TORRENTCLAW_MAX_SEARCH_PAGE },
      'TorrentClaw reported more pages than its API supports; fetched through the provider page limit'
    );
  }
  return results;
}

async function mapTorrentClawCandidates<T, R>(
  values: T[],
  map: (value: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < values.length; start += 4) {
    results.push(
      ...(await Promise.all(values.slice(start, start + 4).map(map)))
    );
  }
  return results;
}

const logger = createLogger('torrentclaw');
const remapCache = new Map<string, RemapCacheEntry>();
const remapInFlight = new Map<string, Promise<string[] | null>>();
const episodeSizeCache = new Map<
  string,
  { value: number | null; expires: number }
>();

function parseByteValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value !== 'string') return undefined;
  const parsed = bytes.parse(value);
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed)
    : undefined;
}

function getTorrentClawReportedSize(stream: Stream): number | undefined {
  const hinted =
    parseByteValue(stream.behaviorHints?.folderSize) ||
    parseByteValue(stream.behaviorHints?.videoSize);
  if (hinted) return hinted;

  const text = `${stream.description || ''}\n${stream.title || ''}`;
  const matches = text.match(
    /\b\d+(?:\.\d+)?\s*(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|B)\b/gi
  );
  for (const match of matches || []) {
    const parsed = parseByteValue(match);
    if (parsed) return parsed;
  }
}

function isTorrentClawSeasonPack(stream: Stream): boolean {
  const filename = String(stream.behaviorHints?.filename || '');
  if (!filename) return false;

  const hasEpisode = /\bS\d{1,2}\s*E\d{1,3}\b/i.test(filename);
  return (
    /\bS\d{1,2}\s*[-–]\s*S?\d{1,2}\b/i.test(filename) ||
    /\bS\d{1,2}\s*E\d{1,3}\s*[-–]\s*(?:(?:S\d{1,2}\s*)?E)?\d{1,3}\b/i.test(
      filename
    ) ||
    /\b\d{1,2}x\d{1,3}\s*[-–]\s*\d{1,3}\b/i.test(filename) ||
    /\b(?:complete|collection|season(?:s)?|temporada)\b/i.test(filename) ||
    /\b(?:сезон|серии)\b/iu.test(filename) ||
    (!hasEpisode && /(?:^|[[(\s])S\d{1,2}(?=$|[\])\s])/i.test(filename))
  );
}

async function probeEpisodeSize(url: string): Promise<number | undefined> {
  const cached = episodeSizeCache.get(url);
  if (cached && cached.expires > Date.now()) {
    return cached.value ?? undefined;
  }

  let value: number | undefined;
  try {
    const response = await makeRequest(url, {
      method: 'HEAD',
      timeout: 8_000,
      headers: {
        'User-Agent': 'AIOStreams TorrentClaw episode-size probe',
      },
    });
    if (response.ok) {
      value = parseByteValue(response.headers.get('content-length'));
    }
  } catch {
    // Size enrichment is best-effort and must never hide a playable stream.
  }

  if (episodeSizeCache.size >= 2_000) {
    const now = Date.now();
    for (const [key, entry] of episodeSizeCache) {
      if (entry.expires <= now) episodeSizeCache.delete(key);
    }
    while (episodeSizeCache.size >= 2_000) {
      const oldest = episodeSizeCache.keys().next().value as string | undefined;
      if (!oldest) break;
      episodeSizeCache.delete(oldest);
    }
  }
  episodeSizeCache.set(url, {
    value: value ?? null,
    expires: Date.now() + (value ? 15 : 2) * 60 * 1000,
  });
  return value;
}

async function enrichSeasonPackSizes(
  streams: Stream[],
  type: string,
  formatting: TorrentClawFormattingOptions
): Promise<Stream[]> {
  if (type !== 'series' || formatting.showEpisodeAndPackSizes === false) {
    return streams;
  }

  const candidates = streams
    .map((stream, index) => ({ stream, index }))
    .filter(
      ({ stream }) =>
        Boolean(stream.url) &&
        isTorrentClawSeasonPack(stream) &&
        Boolean(getTorrentClawReportedSize(stream))
    )
    // This only bounds optional HEAD requests for size labels; every stream
    // remains in `enriched` and is returned to the client.
    .slice(0, 48);
  if (!candidates.length) return streams;

  const enriched = [...streams];
  let enrichedCount = 0;
  for (let offset = 0; offset < candidates.length; offset += 6) {
    const batch = candidates.slice(offset, offset + 6);
    await Promise.all(
      batch.map(async ({ stream, index }) => {
        const packSize = getTorrentClawReportedSize(stream);
        const episodeSize = stream.url
          ? await probeEpisodeSize(stream.url)
          : undefined;
        if (!packSize || !episodeSize || packSize <= episodeSize * 1.05) {
          return;
        }

        enriched[index] = {
          ...stream,
          behaviorHints: {
            ...(stream.behaviorHints || {}),
            videoSize: episodeSize,
            folderSize: packSize,
          },
        };
        enrichedCount += 1;
      })
    );
  }
  if (enrichedCount) {
    logger.debug(
      { enrichedCount, candidateCount: candidates.length },
      'enriched TorrentClaw season packs with episode and folder sizes'
    );
  }
  return enriched;
}

function normaliseTitle(value: unknown): string {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractYear(value: unknown): number | null {
  const match = String(value || '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : null;
}

function numberInRange(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.min(maximum, Math.max(minimum, Math.round(number)))
    : fallback;
}

function hasPlayableStream(streams: Stream[]): boolean {
  return hasTorrentClawPlayableStream(streams);
}

export function mergeTorrentClawStreams(
  original: Stream[],
  additions: Stream[][]
): Stream[] {
  const seen = new Set<string>();
  return [...original, ...additions.flat()].filter((stream) => {
    const key =
      (stream.infoHash && `hash:${stream.infoHash.toLowerCase()}`) ||
      stream.url ||
      stream.nzbUrl ||
      stream.externalUrl ||
      `${stream.name || ''}\n${stream.title || ''}\n${stream.description || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchJson(
  url: string,
  headers: Record<string, string> = {}
): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await makeRequest(url, {
      timeout: 20_000,
      headers: {
        'User-Agent': 'AIOStreams native TorrentClaw metadata remapper',
        ...headers,
      },
    });
    if (response.ok) return response.json();
    if (![429, 502, 503].includes(response.status) || attempt === 2) {
      throw new Error(`${response.status} - ${response.statusText}`);
    }
    const retryAfter = Number(response.headers.get('retry-after'));
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(
          4_000,
          Number.isFinite(retryAfter) ? retryAfter * 1000 : 500 * 2 ** attempt
        )
      )
    );
  }
}

async function discoverTorrentClawIds(
  type: string,
  requestedId: string,
  remapping: TorrentClawRemappingOptions,
  season?: number,
  episode?: number,
  apiKey?: string
): Promise<string[] | null> {
  if (!/^tt\d+$/i.test(requestedId)) return null;

  const titleMatch = remapping.titleMatch === 'contains' ? 'contains' : 'exact';
  const yearTolerance = numberInRange(remapping.yearTolerance, 1, 0, 5);
  const searchLimit = numberInRange(remapping.searchLimit, 50, 1, 50);
  const cacheKey = [
    type,
    requestedId,
    titleMatch,
    yearTolerance,
    searchLimit,
    torrentClawAuthScope(apiKey),
  ].join(':');
  const cached = remapCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;
  const inFlight = remapInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const discover = (async () => {
    const metadataUrl = new URL(
      `/meta/${type}/${requestedId}.json`,
      'https://v3-cinemeta.strem.io'
    );
    const metadata = (await fetchJson(metadataUrl.toString()))?.meta;
    if (!metadata?.name) return null;

    const expectedTitle = normaliseTitle(metadata.name);
    const expectedYear = extractYear(metadata.year || metadata.releaseInfo);
    const searchUrl = new URL('https://torrentclaw.com/api/v1/search');
    searchUrl.searchParams.set('q', metadata.name);
    searchUrl.searchParams.set('limit', String(searchLimit));
    searchUrl.searchParams.set('type', type === 'series' ? 'show' : 'movie');
    searchUrl.searchParams.set('sort', 'relevance');
    // Remapping is a title/identity lookup. Reusing it across episodes avoids
    // repeating the same public search and triggering provider rate limits.
    // The requested season and episode remain part of replacementId below.
    if (expectedYear) searchUrl.searchParams.set('year', String(expectedYear));
    const searchHeaders = {
      'X-Search-Source': 'aiostreams',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    searchUrl.searchParams.set('page', '1');
    const searchPayload = await fetchJson(searchUrl.toString(), searchHeaders);
    const candidates = await collectAllTorrentClawSearchPages(
      searchPayload,
      async (page) => {
        const pageUrl = new URL(searchUrl);
        pageUrl.searchParams.set('page', String(page));
        return fetchJson(pageUrl.toString(), searchHeaders);
      },
      TORRENTCLAW_REMAP_SEARCH_PAGES
    );

    const ranked = candidates
      .map((item: any) => {
        const matchesTitle = [
          item?.title,
          item?.titleOriginal,
          item?.originalTitle,
        ]
          .map(normaliseTitle)
          .some((candidateTitle) =>
            titleMatch === 'contains'
              ? candidateTitle.length >= 4 &&
                (candidateTitle.includes(expectedTitle) ||
                  expectedTitle.includes(candidateTitle))
              : candidateTitle === expectedTitle
          );
        const candidateYear = extractYear(item?.year);
        const yearDelta =
          expectedYear && candidateYear
            ? Math.abs(expectedYear - candidateYear)
            : null;
        const yearScore = !expectedYear
          ? 30
          : yearDelta === 0
            ? 30
            : yearDelta !== null && yearDelta <= yearTolerance
              ? 10
              : 0;
        return {
          id: item?.imdbId ?? item?.imdb_id ?? item?.imdbIdValue ?? item?.id,
          score: (matchesTitle ? 100 : 0) + yearScore,
          yearDelta,
        };
      })
      .filter(
        (item: { id?: string; score: number; yearDelta: number | null }) =>
          /^tt\d+$/i.test(item.id || '') &&
          item.id !== requestedId &&
          item.score >= 110 &&
          (!expectedYear ||
            (item.yearDelta !== null && item.yearDelta <= yearTolerance))
      )
      .sort(
        (left: { score: number }, right: { score: number }) =>
          right.score - left.score
      );

    let value: string[] | null = null;
    if (ranked.length) {
      const ids: string[] = ranked.map((item: { id?: string }) =>
        String(item.id)
      );
      value = Array.from(new Set<string>(ids));
    }
    const cacheMinutes = value
      ? numberInRange(remapping.positiveCacheMinutes, 360, 1, 1440)
      : numberInRange(remapping.negativeCacheMinutes, 10, 1, 120);
    remapCache.set(cacheKey, {
      value,
      expires: Date.now() + cacheMinutes * 60 * 1000,
    });
    return value;
  })();
  remapInFlight.set(cacheKey, discover);
  try {
    return await discover;
  } finally {
    remapInFlight.delete(cacheKey);
  }
}

export class TorrentClawStreamParser extends StreamParser {
  private get options(): TorrentClawFormattingOptions {
    return (this.addon.preset?.options?.formatting ||
      {}) as TorrentClawFormattingOptions;
  }

  private getLines(stream: Stream): string[] {
    return String(stream.description || stream.title || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  private metadata(stream: Stream) {
    return getTorrentClawMetadata(stream);
  }

  protected override getSize(
    stream: Stream,
    currentParsedStream: ParsedStream
  ): number | undefined {
    const parseSize = (value: unknown): number | undefined => {
      if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0
          ? Math.round(value)
          : undefined;
      }
      if (typeof value !== 'string' || !value.trim()) return undefined;
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric > 0) return Math.round(numeric);
      const parsed = bytes.parse(value);
      return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0
        ? Math.round(parsed)
        : undefined;
    };

    const streamSize = parseSize(
      stream.behaviorHints?.videoSize ??
        (stream as any).size ??
        (stream as any).sizeBytes ??
        (stream as any).sizebytes
    );
    if (streamSize !== undefined) return streamSize;

    const reportedSize = this.metadata(stream)?.sizeBytes;
    const metadataSize = parseSize(reportedSize);
    // Preserve playable-file size hints above. Structured TorrentClaw bytes
    // outrank display text, which can be incomplete or inconsistently rounded.
    if (metadataSize !== undefined) return metadataSize;

    return super.getSize(stream, currentParsedStream);
  }

  private language(value: unknown): string | undefined {
    const text = String(value || '').trim();
    if (!text) return undefined;
    const locale = text.toLowerCase().replace('_', '-');
    if (locale === 'es-419') return 'Spanish (Latin America)';
    if (locale === 'es-es') return 'Spanish';
    if (locale === 'pt-br') return 'Portuguese (Brazil)';
    return convertLangCodeToName(mapLanguageCode(text)) || text;
  }

  protected override getService(
    stream: Stream,
    currentParsedStream: ParsedStream
  ): ParsedStream['service'] | undefined {
    const source = getTorrentClawSource(stream);
    const providerAliases: Record<string, ServiceId> = {
      realdebrid: constants.REALDEBRID_SERVICE,
      rd: constants.REALDEBRID_SERVICE,
      alldebrid: constants.ALLDEBRID_SERVICE,
      ad: constants.ALLDEBRID_SERVICE,
      debridlink: constants.DEBRIDLINK_SERVICE,
      dl: constants.DEBRIDLINK_SERVICE,
      easydebrid: constants.EASYDEBRID_SERVICE,
      ed: constants.EASYDEBRID_SERVICE,
      debrider: constants.DEBRIDER_SERVICE,
      torbox: constants.TORBOX_SERVICE,
      tb: constants.TORBOX_SERVICE,
      premiumize: constants.PREMIUMIZE_SERVICE,
      pm: constants.PREMIUMIZE_SERVICE,
      deepbrid: constants.DEEPBRID_SERVICE,
      deepbriddb: constants.DEEPBRID_SERVICE,
      db: constants.DEEPBRID_SERVICE,
      offcloud: constants.OFFCLOUD_SERVICE,
      oc: constants.OFFCLOUD_SERVICE,
      pikpak: constants.PIKPAK_SERVICE,
      torrin: constants.TORRIN_SERVICE,
    };
    const directProvider = providerAliases[source];
    const metadataProvider = TORRENTCLAW_SUPPORTED_SERVICES.find(
      (serviceId) => {
        const details = constants.SERVICE_DETAILS[serviceId];
        return [serviceId, details?.name, details?.shortName]
          .filter((value): value is string => Boolean(value))
          .some(
            (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '') === source
          );
      }
    );
    const sourceProvider = directProvider || metadataProvider;
    if (sourceProvider && torrentClawSupportedServiceSet.has(sourceProvider)) {
      return {
        id: sourceProvider,
        cached: getTorrentClawCachedStatus(stream),
      };
    }
    const text = streamText(stream);
    const providers: Array<{ id: ServiceId; pattern: RegExp }> = [
      {
        id: constants.REALDEBRID_SERVICE,
        pattern: /(?:^|[\s·|[(])(?:RD|REAL[- ]?DEBRID)(?=$|[\s·|)\]])/i,
      },
      {
        id: constants.ALLDEBRID_SERVICE,
        pattern: /(?:^|[\s·|[(])(?:AD|ALL[- ]?DEBRID)(?=$|[\s·|)\]])/i,
      },
      {
        id: constants.TORBOX_SERVICE,
        pattern: /(?:^|[\s·|[(])(?:TB|TORBOX)(?=$|[\s·|)\]])/i,
      },
      {
        id: constants.PREMIUMIZE_SERVICE,
        pattern: /(?:^|[\s·|[(])(?:PM|PREMIUMIZE)(?=$|[\s·|)\]])/i,
      },
      {
        id: constants.DEEPBRID_SERVICE,
        pattern: /(?:^|[\s·|[(])(?:DB|DEEPBRID)(?=$|[\s·|)\]])/i,
      },
    ];
    const provider = providers.find(({ pattern }) => pattern.test(text));
    if (!provider) return super.getService(stream, currentParsedStream);
    return {
      id: provider.id,
      cached: getTorrentClawCachedStatus(stream),
    };
  }

  protected override getIndexer(stream: Stream): string {
    const source = String(this.metadata(stream)?.source || '').trim();
    if (!source) return 'TorrentClaw';
    const displaySource = source
      .split(':')
      .map((part) => part.trim())
      .filter(Boolean)
      .join(' / ');
    return displaySource ? `TorrentClaw · ${displaySource}` : 'TorrentClaw';
  }

  protected override getResolution(stream: Stream): string | undefined {
    const metadata = this.metadata(stream);
    const height = Number(metadata?.videoInfo?.height);
    if (Number.isFinite(height) && height > 0) {
      if (height >= 1800) return '2160p';
      if (height >= 1260) return '1440p';
      if (height >= 900) return '1080p';
      if (height >= 650) return '720p';
      if (height >= 520) return '576p';
      if (height >= 420) return '480p';
      if (height >= 300) return '360p';
    }
    return [metadata?.quality, metadata?.rawTitle, stream.name]
      .filter(Boolean)
      .join(' ')
      .match(/\b(2160p|1440p|1080p|720p|576p|480p|360p|240p|144p)\b/i)?.[1];
  }

  protected override getSeeders(
    stream: Stream,
    currentParsedStream: ParsedStream
  ): number | undefined {
    const structured = Number(this.metadata(stream)?.seeders);
    return Number.isFinite(structured) && structured >= 0
      ? structured
      : super.getSeeders(stream, currentParsedStream);
  }

  protected override getReleaseGroup(stream: Stream): string | undefined {
    return (
      String(this.metadata(stream)?.releaseGroup || '').trim() ||
      this.getLines(stream)
        .find((line) => /🏷️?/.test(line))
        ?.replace(/^.*?🏷️?\s*/u, '')
        .trim()
    );
  }

  protected override getParsedFileMergeOverrides(
    stream: Stream,
    _currentParsedStream: ParsedStream
  ): Partial<ParsedFile> {
    const metadata = this.metadata(stream);
    const resolvedResolution = this.getResolution(stream);
    const technicalText = [
      metadata?.rawTitle,
      metadata?.quality,
      metadata?.codec,
      metadata?.audioCodec,
      metadata?.hdrType,
      metadata?.videoInfo?.codec,
      metadata?.videoInfo?.hdr,
      ...this.getLines(stream),
      ...(metadata?.audioTracks || []).flatMap((track) =>
        [track.codec, track.channels].filter(Boolean)
      ),
    ]
      .filter(Boolean)
      .join(' ');
    const technical = technicalText ? FileParser.parse(technicalText) : null;
    const flags = this.getLines(stream)
      .join(' ')
      .match(/[\u{1F1E6}-\u{1F1FF}]{2}/gu);
    const languages = [
      ...(flags
        ?.map((flag) => convertFlagToLanguage(flag))
        .filter((language): language is string => Boolean(language)) || []),
      ...(metadata?.languages || [])
        .map((language) => this.language(language))
        .filter((language): language is string => Boolean(language)),
      ...(metadata?.audioTracks || [])
        .map((track) => this.language(track.lang))
        .filter((language): language is string => Boolean(language)),
    ];
    const subtitles = [
      ...(metadata?.subtitleLanguages || []),
      ...(metadata?.subtitleTracks || []).map((track) => track.lang),
    ]
      .map((language) => this.language(language))
      .filter((language): language is string => Boolean(language));
    const channelCount = Number(metadata?.audioChannels);
    const structuredChannel = Number.isFinite(channelCount)
      ? channelCount >= 8
        ? '7.1'
        : channelCount >= 7
          ? '6.1'
          : channelCount >= 6
            ? '5.1'
            : channelCount >= 2
              ? '2.0'
              : undefined
      : undefined;

    return {
      ...(resolvedResolution || technical?.resolution
        ? { resolution: resolvedResolution || technical?.resolution }
        : {}),
      ...(technical?.quality ? { quality: technical.quality } : {}),
      ...(technical?.encode ? { encode: technical.encode } : {}),
      ...(technical?.visualTags?.length
        ? { visualTags: technical.visualTags }
        : {}),
      ...(technical?.audioTags?.length
        ? { audioTags: technical.audioTags }
        : {}),
      ...(technical?.audioChannels?.length || structuredChannel
        ? {
            audioChannels: [
              ...(technical?.audioChannels || []),
              ...(structuredChannel ? [structuredChannel] : []),
            ].filter((value, index, all) => all.indexOf(value) === index),
          }
        : {}),
      ...(languages.length ? { languages: [...new Set(languages)] } : {}),
      ...(subtitles.length ? { subtitles: [...new Set(subtitles)] } : {}),
      ...(metadata?.isProper ? { proper: true } : {}),
      ...(metadata?.isRepack ? { repack: true } : {}),
      ...(metadata?.isRemastered ? { editions: ['Remastered'] } : {}),
      ...(metadata?.releaseGroup
        ? { releaseGroup: metadata.releaseGroup }
        : {}),
    };
  }

  protected override getExtras(
    stream: Stream,
    currentParsedStream: ParsedStream
  ): ParsedStream['extra'] {
    const lines = this.getLines(stream);
    const score = lines.find((line) => /\b\d{1,3}\/100\b/.test(line));
    const trueSpec = lines.find((line) => /\btruespec\b/i.test(line));
    const metadata = this.metadata(stream);
    const threat = torrentClawThreatLevel(stream);
    const source = String(metadata?.source || '').trim() || undefined;
    const scanStatus = String(metadata?.scanStatus || '').trim() || undefined;
    const isAction = !stream.url && Boolean(stream.externalUrl);
    const suffix: string[] = [];

    if (this.options.showScore !== false && score) {
      suffix.push(
        this.options.showTorBoxIndicator === false
          ? score.replace(/\s*·\s*TB\b/gi, '').trim()
          : score
      );
    }
    if (this.options.showTrueSpec !== false && trueSpec) suffix.push(trueSpec);
    if (this.options.showSafety !== false && threat) {
      suffix.push(
        ['clean', 'safe', 'none'].includes(threat)
          ? '🛡️ TorrentClaw Clean'
          : threat === 'unknown'
            ? '🛡️ Safety Unknown'
            : `⚠️ TorrentClaw ${threat}`
      );
    }
    if (this.options.showSource !== false && source) {
      suffix.push(`🌐 ${source.replace(/:/g, ' / ')}`);
    }

    return {
      ...(super.getExtras(stream, currentParsedStream) || {}),
      torrentClaw: {
        score:
          metadata?.qualityScore !== null &&
          metadata?.qualityScore !== undefined &&
          Number.isFinite(Number(metadata.qualityScore))
            ? Number(metadata?.qualityScore)
            : score?.match(/\b(\d{1,3})\/100\b/)?.[1]
              ? Number(score.match(/\b(\d{1,3})\/100\b/)?.[1])
              : undefined,
        torBox: /\bTB\b/.test(score || ''),
        trueSpec: Boolean(trueSpec || scanStatus === 'success'),
        scanStatus,
        source,
        sourceType: metadata?.sourceType || undefined,
        threatLevel: threat,
        safe:
          threat && threat !== 'unknown'
            ? ['clean', 'safe', 'none'].includes(threat)
            : undefined,
        leechers:
          Number.isFinite(Number(metadata?.leechers)) &&
          Number(metadata?.leechers) >= 0
            ? Number(metadata?.leechers)
            : undefined,
        // Preserve coverage as descriptive data; never suppress a candidate.
        packEpisodes: Array.isArray(metadata?.packEpisodes)
          ? metadata.packEpisodes
          : undefined,
        seasons: metadata?.seasons,
      },
      formattingPassthrough: isAction,
      formattingSuffix: suffix,
    };
  }
}

export class TorrentClawPreset extends Preset {
  static override getParser(): typeof StreamParser {
    return TorrentClawStreamParser;
  }

  static override getCacheKey(options: CacheKeyRequestOptions): string {
    const bearer = options.headers?.Authorization?.replace(/^Bearer\s+/i, '');
    return `torrentclaw:${getSimpleTextHash(
      JSON.stringify({
        resource: options.resource,
        type: options.type,
        id: options.id,
        extras: options.extras || '',
        endpoint: options.options.url || this.DEFAULT_URL,
        auth: torrentClawAuthScope(bearer),
      })
    )}`;
  }

  static override get METADATA(): PresetMetadata {
    const supportedServices = TORRENTCLAW_SUPPORTED_SERVICES;
    const supportedResources = [
      constants.STREAM_RESOURCE,
      constants.CATALOG_RESOURCE,
      constants.META_RESOURCE,
    ];
    const options: Option[] = [
      ...baseOptions(
        'TorrentClaw',
        supportedResources,
        appConfig.presets.torrentclaw.defaultTimeout ??
          appConfig.presets.defaultTimeout,
        appConfig.presets.torrentclaw.url
      ).map((option) =>
        option.id === 'url'
          ? {
              ...option,
              name: 'Account-linked manifest URL',
              description:
                'Paste the TorrentClaw install manifest URL generated after logging in to your TorrentClaw account to enable personalized catalogs such as For You. The tc_ PRO API key in Services authorizes PRO API features but does not sign in to your TorrentClaw account. Leave blank to use the public addon feed.',
            }
          : option
      ),
      {
        id: 'mediaTypes',
        name: 'Media Types',
        description:
          'Limits TorrentClaw to selected media types. Leave empty for movies and series.',
        type: 'multi-select',
        required: false,
        showInSimpleMode: false,
        default: [],
        options: [
          { label: 'Movie', value: 'movie' },
          { label: 'Series', value: 'series' },
          { label: 'Anime', value: 'anime' },
        ],
      },
      {
        id: 'playback',
        name: 'Playback Sources',
        description: 'Choose which TorrentClaw action cards are shown.',
        type: 'subsection',
        subsectionIntent: 'pill',
        subOptions: [
          {
            id: 'watchInBrowser',
            name: 'Watch in Browser',
            description:
              'Show TorrentClaw’s external browser-player source card.',
            type: 'boolean',
            default: false,
          },
          {
            id: 'downloadActions',
            name: 'Download / Cache-on-play',
            description:
              'Send non-instant results through AIOStreams as uncached streams so normal cached/uncached filtering and sorting apply.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'unavailableNotices',
            name: 'Unavailable Notices',
            description:
              'Show TorrentClaw’s “no instant streams” informational card.',
            type: 'boolean',
            default: false,
          },
        ],
      },
      {
        id: 'remapping',
        name: 'Metadata Remapping',
        description:
          'Repair IMDb IDs when TorrentClaw has a title indexed under a different ID.',
        type: 'subsection',
        subsectionIntent: 'pill',
        subOptions: [
          {
            id: 'enabled',
            name: 'Automatic Remapping',
            description:
              'Use Cinemeta title/year metadata and TorrentClaw search when IDs do not return playable streams. Needs a TorrentClaw API key.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'mode',
            name: 'Remap Mode',
            description:
              'Fallback only remaps empty results. Merge also checks alternate IDs when the requested ID works.',
            type: 'select',
            default: 'merge',
            options: [
              { label: 'Fallback when empty', value: 'fallback' },
              { label: 'Merge alternate IDs', value: 'merge' },
            ],
          },
          {
            id: 'titleMatch',
            name: 'Title Matching',
            description:
              'Exact is safest. Normalized contains can repair more aliases while still enforcing the year limit.',
            type: 'select',
            default: 'exact',
            options: [
              { label: 'Exact normalized title', value: 'exact' },
              { label: 'Normalized contains', value: 'contains' },
            ],
          },
          {
            id: 'yearTolerance',
            name: 'Year Tolerance',
            description:
              'Maximum release-year difference allowed for an automatic match.',
            type: 'select',
            default: '1',
            options: [
              { label: 'Same year only', value: '0' },
              { label: '1 year', value: '1' },
              { label: '2 years', value: '2' },
              { label: '3 years', value: '3' },
              { label: '5 years', value: '5' },
            ],
          },
          {
            id: 'searchLimit',
            name: 'Search Result Limit',
            description:
              'Search results per API page. The first two pages are searched for alternate IDs.',
            type: 'number',
            default: 50,
            constraints: { min: 1, max: 50, forceInUi: true },
            showInSimpleMode: false,
          },
          {
            id: 'positiveCacheMinutes',
            name: 'Successful Match Cache (minutes)',
            description: 'How long successful ID mappings are cached.',
            type: 'number',
            default: 360,
            constraints: { min: 1, max: 1440, forceInUi: true },
            showInSimpleMode: false,
          },
          {
            id: 'negativeCacheMinutes',
            name: 'No-match Cache (minutes)',
            description: 'How long unsuccessful mapping searches are cached.',
            type: 'number',
            default: 10,
            constraints: { min: 1, max: 120, forceInUi: true },
            showInSimpleMode: false,
          },
        ],
      },
      {
        id: 'safety',
        name: 'Safety Metadata',
        description:
          'Preserve TorrentClaw threat information without removing valid sources by default.',
        type: 'subsection',
        subsectionIntent: 'pill',
        subOptions: [
          {
            id: 'hideUnsafe',
            name: 'Hide Explicitly Unsafe Results',
            description:
              'Hide only results TorrentClaw explicitly marks unsafe. Unknown and unscanned results remain visible.',
            type: 'boolean',
            default: false,
          },
        ],
      },
      {
        id: 'formatting',
        name: 'Formatting Compatibility',
        description:
          'Use AIOStreams formatting while preserving TorrentClaw-specific verification data.',
        type: 'subsection',
        subsectionIntent: 'pill',
        subOptions: [
          {
            id: 'useAioFormatter',
            name: 'Use AIOStreams Formatter',
            description:
              'Apply your normal AIOStreams formatter to playable TorrentClaw sources.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showEpisodeAndPackSizes',
            name: 'Episode + Season Pack Sizes',
            description:
              'For season packs, show the selected episode size and full pack size, and calculate bitrate from the episode size.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showScore',
            name: 'TorrentClaw Score',
            description: 'Preserve TorrentClaw’s quality score indicator.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showTorBoxIndicator',
            name: 'TorBox Indicator',
            description:
              'Keep the TB provider badge beside TorrentClaw scores.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showTrueSpec',
            name: 'TrueSpec Indicator',
            description: 'Preserve the TrueSpec Verified indicator.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showSafety',
            name: 'Safety Indicator',
            description:
              'Show TorrentClaw’s verified safety or warning status when available.',
            type: 'boolean',
            default: true,
          },
          {
            id: 'showSource',
            name: 'Original Indexer',
            description:
              'Show the upstream source TorrentClaw used and preserve it for analytics.',
            type: 'boolean',
            default: true,
          },
        ],
      },
      {
        id: 'pinPosition',
        name: 'Pin Position',
        description: 'Optionally pin TorrentClaw sources in the final list.',
        type: 'select',
        required: false,
        default: undefined,
        options: [
          { label: 'None', value: undefined },
          { label: 'Top', value: 'top' },
          { label: 'Bottom', value: 'bottom' },
        ],
        showInSimpleMode: false,
      },
      {
        id: 'resultPassthrough',
        name: 'Always Keep Results',
        description:
          'Prevent TorrentClaw results from being removed by final result filtering.',
        type: 'boolean',
        required: false,
        default: false,
        showInSimpleMode: false,
      },
      {
        id: 'socials',
        name: '',
        description: '',
        type: 'socials',
        socials: [{ id: 'website', url: 'https://torrentclaw.com' }],
      },
    ];

    return {
      ID: 'torrentclaw',
      NAME: 'TorrentClaw',
      LOGO: 'https://torrentclaw.com/icon-512.png',
      URL: appConfig.presets.torrentclaw.url,
      TIMEOUT:
        appConfig.presets.torrentclaw.defaultTimeout ??
        appConfig.presets.defaultTimeout,
      USER_AGENT:
        appConfig.presets.torrentclaw.defaultUserAgent ??
        appConfig.http.defaultUserAgent,
      SUPPORTED_SERVICES: supportedServices,
      DESCRIPTION:
        'AI-verified torrent, Usenet, and provider streams with quality scores, TrueSpec indicators, and automatic metadata-ID repair.',
      OPTIONS: options,
      SUPPORTED_STREAM_TYPES: [
        constants.P2P_STREAM_TYPE,
        constants.DEBRID_STREAM_TYPE,
        constants.EXTERNAL_STREAM_TYPE,
        constants.STREMIO_USENET_STREAM_TYPE,
      ],
      SUPPORTED_RESOURCES: supportedResources,
      CATEGORY: constants.PresetCategory.STREAMS,
    };
  }

  static async generateAddons(
    userData: UserData,
    options: Record<string, any>
  ): Promise<Addon[]> {
    return [this.generateAddon(userData, options)];
  }

  static override async transformStreamResponse({
    addon,
    type,
    id,
    streams,
    fetchStreams,
  }: StreamResponseHookOptions): Promise<Stream[]> {
    const options = (addon.preset.options || {}) as TorrentClawPresetOptions;
    const playback = options.playback || {};
    const remapping = options.remapping || {};
    const remapMode = remapping.mode ?? 'merge';
    const apiKey = addon.headers?.Authorization?.replace(/^Bearer\s+/i, '');
    // Account-authenticated API search can return hashes that the Stremio
    // add-on omits. Wait for it when a key is configured; without a key retain
    // the existing short, best-effort metadata lookup so public searches stay
    // responsive and never fabricate an unresolvable torrent.
    const apiTorrents = await getTorrentClawTorrents({
      type,
      id,
      apiKey,
      timeout: Math.min(8_000, Math.max(1_500, addon.timeout)),
      maxWait: apiKey
        ? undefined
        : options.safety?.hideUnsafe === true
          ? undefined
          : 1_000,
    });
    const enrichedStreams = enrichTorrentClawStreamsWithMetadata(
      streams,
      apiTorrents
    );
    const apiStreams = createTorrentClawApiStreams(
      apiTorrents,
      enrichedStreams
    );
    const original = filterTorrentClawPlaybackActions(
      [...enrichedStreams, ...apiStreams],
      playback
    ).filter(
      (stream) =>
        options.safety?.hideUnsafe !== true ||
        !isUnsafeTorrentClawStream(stream)
    );
    const expose = (items: Stream[]) =>
      filterTorrentClawStreamsForExposure(items, addon.serviceWrapped === true);

    // Remapping searches the API, which is only worth its quota with a key.
    if (remapping.enabled === false || !apiKey || !/^tt\d+/i.test(id)) {
      return expose(
        await enrichSeasonPackSizes(original, type, options.formatting || {})
      );
    }
    if (remapMode !== 'merge' && hasPlayableStream(original)) {
      return expose(
        await enrichSeasonPackSizes(original, type, options.formatting || {})
      );
    }

    const parts = id.split(':');
    const requestedId = parts[0];
    const season = parts[1] !== undefined ? Number(parts[1]) : undefined;
    const episode = parts[2] !== undefined ? Number(parts[2]) : undefined;
    try {
      const alternatives = await discoverTorrentClawIds(
        type,
        requestedId,
        remapping,
        Number.isFinite(season) ? season : undefined,
        Number.isFinite(episode) ? episode : undefined,
        apiKey
      );
      const additions = await mapTorrentClawCandidates(
        alternatives || [],
        async (alternativeId) => {
          const replacementParts = [...parts];
          replacementParts[0] = alternativeId;
          const replacementId = replacementParts.join(':');
          try {
            const enrichedRetry = await enrichTorrentClawStreams({
              streams: await fetchStreams(replacementId),
              type,
              id: replacementId,
              apiKey,
              timeout: Math.min(3_500, Math.max(1_500, addon.timeout)),
              maxWait: options.safety?.hideUnsafe === true ? undefined : 1_000,
            });
            const retry = filterTorrentClawPlaybackActions(
              enrichedRetry,
              playback
            ).filter(
              (stream) =>
                options.safety?.hideUnsafe !== true ||
                !isUnsafeTorrentClawStream(stream)
            );
            if (!hasPlayableStream(retry)) return [];
            logger.info(
              { type, requestedId, replacementId: alternativeId },
              'resolved TorrentClaw metadata mismatch natively'
            );
            return retry;
          } catch (error) {
            logger.debug(
              {
                type,
                requestedId,
                replacementId: alternativeId,
                err: error instanceof Error ? error.message : String(error),
              },
              'alternate TorrentClaw ID lookup failed; continuing with remaining candidates'
            );
            return [];
          }
        }
      );
      if (remapMode !== 'merge' && additions.length) {
        return expose(
          await enrichSeasonPackSizes(
            mergeTorrentClawStreams([], additions),
            type,
            options.formatting || {}
          )
        );
      }
      return expose(
        await enrichSeasonPackSizes(
          additions.length
            ? mergeTorrentClawStreams(original, additions)
            : original,
          type,
          options.formatting || {}
        )
      );
    } catch (error) {
      logger.warn(
        {
          type,
          requestedId,
          err: error instanceof Error ? error.message : String(error),
        },
        'native TorrentClaw metadata remapping failed; using original response'
      );
      return expose(
        await enrichSeasonPackSizes(original, type, options.formatting || {})
      );
    }
  }

  private static generateAddon(
    userData: UserData,
    options: Record<string, any>
  ): Addon {
    const service = getTorrentClawServiceConfig(userData);
    const manifestUrl = this.generateManifestUrl(options);
    const trusted = isTrustedTorrentClawUrl(manifestUrl);
    return {
      name: options.name || this.METADATA.NAME,
      manifestUrl,
      enabled: true,
      mediaTypes: options.mediaTypes || [],
      resources: options.resources || this.METADATA.SUPPORTED_RESOURCES,
      timeout: options.timeout || this.METADATA.TIMEOUT,
      preset: {
        id: '',
        type: this.METADATA.ID,
        options,
      },
      formatPassthrough: options.formatting?.useAioFormatter === false,
      resultPassthrough: options.resultPassthrough ?? false,
      pinPosition: options.pinPosition || undefined,
      headers: buildTorrentClawHeaders({
        manifestUrl,
        userAgent: this.METADATA.USER_AGENT,
        apiKey: trusted ? service?.apiKey : undefined,
      }),
    };
  }

  private static generateManifestUrl(options: Record<string, any>): string {
    let url = options.url || this.DEFAULT_URL;
    if (!url) {
      throw new Error(
        'TorrentClaw is not configured on this AIOStreams instance.'
      );
    }
    url = url.replace(/\/$/, '');
    return url.endsWith('/manifest.json') ? url : `${url}/manifest.json`;
  }
}
