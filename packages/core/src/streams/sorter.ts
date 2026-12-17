import { ParsedStream, SortCriterion, UserData } from '../db/schemas.js';
import { createLogger, constants } from '../utils/index.js';
import { StreamContext } from './index.js';

const logger = createLogger('sorter');

function isTorrentClawStream(stream: ParsedStream): boolean {
  const addon = stream.addon;
  const addonName = addon.name?.toLowerCase() || '';
  const addonIdentifier = addon.identifier?.toLowerCase() || '';
  const manifestHost = (() => {
    try {
      return new URL(addon.manifestUrl).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();

  return (
    /torrent[\s_-]*claw/i.test(stream.indexer ?? '') ||
    addon.preset?.type === 'torrentclaw' ||
    addonIdentifier.includes('torrentclaw') ||
    addonName.includes('torrentclaw') ||
    manifestHost === 'torrentclaw.com' ||
    manifestHost.endsWith('.torrentclaw.com')
  );
}

/**
 * Explicit provider tiers used by the deployment's source-card ordering.
 * Cache state is intentionally handled as the outer tier so every known
 * uncached result remains below every cached/unknown-cache result.
 */
function preferredSourceTier(stream: ParsedStream): number {
  const addonName = stream.addon.name?.toLowerCase() || '';
  const addonIdentifier = stream.addon.identifier?.toLowerCase() || '';
  const presetType = stream.addon.preset?.type?.toLowerCase() || '';
  const isTorrentClaw = isTorrentClawStream(stream);
  const isTorrentClawUsenet =
    isTorrentClaw &&
    (Boolean(stream.nzbUrl) ||
      stream.type === 'usenet' ||
      /usenet|nzb/i.test(
        [addonName, addonIdentifier, stream.indexer].join(' ')
      ) ||
      presetType === 'deepbrid-usenet');

  if (
    /harbrr/i.test(
      [addonName, addonIdentifier, presetType, stream.indexer].join(' ')
    )
  ) {
    return 0;
  }
  if (isTorrentClaw && !isTorrentClawUsenet) return 1;
  if (isTorrentClawUsenet) return 2;
  return 3;
}

/**
 * Enforce the requested source order without disturbing configured ordering
 * inside each source/cache bucket. Unknown cache state follows the existing
 * convention and is treated as cached; explicit uncached results go last.
 */
export function orderPreferredSources(streams: ParsedStream[]): ParsedStream[] {
  const buckets = new Map<string, ParsedStream[]>();
  for (const stream of streams) {
    const cacheTier = stream.service?.cached === false ? 1 : 0;
    const key = `${cacheTier}:${preferredSourceTier(stream)}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push(stream);
    buckets.set(key, bucket);
  }

  const ordered: ParsedStream[] = [];
  for (let cacheTier = 0; cacheTier <= 1; cacheTier++) {
    for (let sourceTier = 0; sourceTier <= 3; sourceTier++) {
      ordered.push(...(buckets.get(`${cacheTier}:${sourceTier}`) ?? []));
    }
  }
  // Keep each native Library disc ahead of ordinary streams in its cache tier.
  return ordered.sort(
    (a, b) =>
      Number(a.service?.cached === false) -
        Number(b.service?.cached === false) ||
      Number(b.extra?.bdmvDisc === true) - Number(a.extra?.bdmvDisc === true) ||
      (a.extra?.bdmvDisc === true
        ? (a.originalName ?? '').localeCompare(b.originalName ?? '', 'en', {
            numeric: true,
          })
        : 0)
  );
}

/**
 * Apply TorrentClaw's resolution/size preference only within groups already
 * established by higher-priority configured criteria. This prevents, for
 * example, an uncached TorrentClaw result from leapfrogging cached results.
 */
export function orderTorrentClawStreams(
  streams: ParsedStream[],
  userData: UserData,
  resolutionDirection: 'asc' | 'desc',
  groupKeyFor: (stream: ParsedStream) => string = () => ''
): ParsedStream[] {
  const groups = new Map<
    string,
    { positions: number[]; streams: ParsedStream[] }
  >();
  streams.forEach((stream, index) => {
    if (!isTorrentClawStream(stream)) return;
    const key = groupKeyFor(stream);
    const group = groups.get(key) ?? { positions: [], streams: [] };
    group.positions.push(index);
    group.streams.push(stream);
    groups.set(key, group);
  });

  const reordered = [...streams];
  const preferred = userData.preferredResolutions || [];
  const defaultOrder = constants.RESOLUTIONS;
  const resolutionRank = (stream: ParsedStream) => {
    const resolution = stream.parsedFile?.resolution || 'Unknown';
    const preferredIndex = preferred.indexOf(resolution as any);
    if (preferredIndex !== -1) return preferredIndex;
    const defaultIndex = defaultOrder.indexOf(resolution as any);
    return (
      preferred.length +
      (defaultIndex === -1 ? defaultOrder.length : defaultIndex)
    );
  };

  for (const { positions, streams: torrentClawStreams } of groups.values()) {
    if (torrentClawStreams.length < 2) continue;
    torrentClawStreams.sort((left, right) => {
      const rankDifference = resolutionRank(left) - resolutionRank(right);
      if (rankDifference !== 0) {
        return resolutionDirection === 'desc'
          ? rankDifference
          : -rankDifference;
      }
      return (right.size ?? 0) - (left.size ?? 0);
    });
    positions.forEach((position, index) => {
      reordered[position] = torrentClawStreams[index]!;
    });
  }
  return reordered;
}

class StreamSorter {
  private userData: UserData;

  constructor(userData: UserData) {
    this.userData = userData;
  }

  public async sort(
    allStreams: ParsedStream[],
    context: StreamContext
  ): Promise<ParsedStream[]> {
    const type = context.isAnime ? 'anime' : context.type;
    const pinnedToTopStreams = allStreams.filter(
      (stream) => stream.addon.pinPosition === 'top'
    );
    const pinnedToBottomStreams = allStreams.filter(
      (stream) => stream.addon.pinPosition === 'bottom'
    );
    const streams = allStreams.filter((stream) => !stream.addon.pinPosition);

    let primarySortCriteria = this.userData.sortCriteria.global;
    let cachedSortCriteria = this.userData.sortCriteria.cached;
    let uncachedSortCriteria = this.userData.sortCriteria.uncached;

    const start = Date.now();

    if (type === 'movie') {
      if (this.userData.sortCriteria?.movies?.length) {
        primarySortCriteria = this.userData.sortCriteria?.movies;
      }
      if (this.userData.sortCriteria?.cachedMovies?.length) {
        cachedSortCriteria = this.userData.sortCriteria?.cachedMovies;
      }
      if (this.userData.sortCriteria?.uncachedMovies?.length) {
        uncachedSortCriteria = this.userData.sortCriteria?.uncachedMovies;
      }
    }

    if (type === 'series') {
      if (this.userData.sortCriteria?.series?.length) {
        primarySortCriteria = this.userData.sortCriteria?.series;
      }
      if (this.userData.sortCriteria?.cachedSeries?.length) {
        cachedSortCriteria = this.userData.sortCriteria?.cachedSeries;
      }
      if (this.userData.sortCriteria?.uncachedSeries?.length) {
        uncachedSortCriteria = this.userData.sortCriteria?.uncachedSeries;
      }
    }

    if (type === 'anime') {
      if (this.userData.sortCriteria?.anime?.length) {
        primarySortCriteria = this.userData.sortCriteria?.anime;
      }
      if (this.userData.sortCriteria?.cachedAnime?.length) {
        cachedSortCriteria = this.userData.sortCriteria?.cachedAnime;
      }
      if (this.userData.sortCriteria?.uncachedAnime?.length) {
        uncachedSortCriteria = this.userData.sortCriteria?.uncachedAnime;
      }
    }

    // Cache each key once instead of recalculating it on every comparison.
    const sortGroup = (items: ParsedStream[], criteria: SortCriterion[]) => {
      const keys = new Map(
        items.map((item) => [item, this.dynamicSortKey(item, criteria, type)])
      );
      const sorted = items.slice().sort((a, b) => {
        const left = keys.get(a)!;
        const right = keys.get(b)!;
        for (let i = 0; i < left.length; i++) {
          if (left[i] < right[i]) return -1;
          if (left[i] > right[i]) return 1;
        }
        return 0;
      });
      const index = criteria.findIndex((rule) => rule.key === 'resolution');
      if (index < 0) return sorted;
      return orderTorrentClawStreams(
        sorted,
        this.userData,
        criteria[index].direction,
        (item) =>
          JSON.stringify(keys.get(item)!.slice(0, index), (_, value) =>
            typeof value === 'number' && !Number.isFinite(value)
              ? String(value)
              : value
          )
      );
    };

    const ranked =
      cachedSortCriteria?.length &&
      uncachedSortCriteria?.length &&
      primarySortCriteria[0]?.key === 'cached'
        ? [
            ...sortGroup(
              streams.filter((s) => s.service?.cached !== false),
              cachedSortCriteria
            ),
            ...sortGroup(
              streams.filter((s) => s.service?.cached === false),
              uncachedSortCriteria
            ),
          ]
        : sortGroup(streams, primarySortCriteria);
    const sortedStreams = orderPreferredSources([
      ...pinnedToTopStreams,
      ...ranked,
      ...pinnedToBottomStreams,
    ]);
    logger.debug(
      {
        sorted: sortedStreams.length,
        pinnedTop: pinnedToTopStreams.length,
        pinnedBottom: pinnedToBottomStreams.length,
        took: Date.now() - start,
      },
      'sort complete'
    );
    return sortedStreams;
  }

  private dynamicSortKey(
    stream: ParsedStream,
    sortCriteria: SortCriterion[],
    _type: string
  ): any[] {
    function keyValue(sortCriterion: SortCriterion, userData: UserData) {
      const { key, direction } = sortCriterion;
      const multiplier = direction === 'asc' ? 1 : -1;
      switch (key) {
        case 'cached':
          return multiplier * (stream.service?.cached !== false ? 1 : 0);

        case 'library':
          return multiplier * (stream.library ? 1 : 0);
        case 'size':
          return multiplier * (stream.size ?? 0);
        case 'bitrate':
          return multiplier * (stream.bitrate ?? 0);
        case 'seeders':
          return multiplier * (stream.torrent?.seeders ?? 0);
        case 'private':
          return multiplier * (stream.torrent?.private ? 1 : 0);
        case 'age':
          return multiplier * (stream.age ?? 0);
        case 'encode': {
          if (!userData.preferredEncodes) {
            return 0;
          }

          const index = userData.preferredEncodes?.findIndex(
            (encode) => encode === (stream.parsedFile?.encode || 'Unknown')
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        case 'addon':
          // find the first occurence of the stream.addon.id in the addons array
          if (!userData.presets) {
            return 0;
          }

          const idx = userData.presets.findIndex(
            (p) => p.instanceId === stream.addon.preset.id
          );
          return multiplier * -(idx === -1 ? Infinity : idx);

        case 'resolution': {
          if (!userData.preferredResolutions) {
            return 0;
          }

          const index = userData.preferredResolutions?.findIndex(
            (resolution) =>
              resolution === (stream.parsedFile?.resolution || 'Unknown')
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        case 'quality': {
          if (!userData.preferredQualities) {
            return 0;
          }

          const index = userData.preferredQualities.findIndex(
            (quality) => quality === (stream.parsedFile?.quality || 'Unknown')
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        case 'visualTag': {
          if (!userData.preferredVisualTags) {
            return 0;
          }

          const effectiveVisualTags = stream.parsedFile?.visualTags.length
            ? stream.parsedFile.visualTags
            : ['Unknown'];

          if (
            effectiveVisualTags.every(
              (tag) => !userData.preferredVisualTags!.includes(tag as any)
            )
          ) {
            return multiplier * -Infinity;
          }

          let minIndex = userData.preferredVisualTags?.length;

          for (const tag of effectiveVisualTags) {
            if (constants.VISUAL_TAGS.includes(tag as any)) {
              const idx = userData.preferredVisualTags?.indexOf(tag as any);
              if (idx !== undefined && idx !== -1 && idx < minIndex) {
                minIndex = idx;
              }
            }
          }
          return multiplier * -minIndex;
        }
        case 'audioTag': {
          if (!userData.preferredAudioTags) {
            return 0;
          }

          const effectiveAudioTags = stream.parsedFile?.audioTags.length
            ? stream.parsedFile.audioTags
            : ['Unknown'];

          if (
            effectiveAudioTags.every(
              (tag) => !userData.preferredAudioTags!.includes(tag as any)
            )
          ) {
            return multiplier * -Infinity;
          }
          let minAudioIndex = userData.preferredAudioTags.length;

          for (const tag of effectiveAudioTags) {
            if (constants.AUDIO_TAGS.includes(tag as any)) {
              const idx = userData.preferredAudioTags?.indexOf(tag as any);
              if (idx !== undefined && idx !== -1 && idx < minAudioIndex) {
                minAudioIndex = idx;
              }
            }
          }
          return multiplier * -minAudioIndex;
        }
        case 'audioChannel': {
          const preferred = userData.preferredAudioChannels;
          if (!preferred) {
            return 0;
          }
          const channels = stream.parsedFile?.audioChannels?.length
            ? stream.parsedFile.audioChannels
            : ['Unknown'];
          const indexes = channels
            .map((channel) => preferred.indexOf(channel as any))
            .filter((idx) => idx !== -1);
          return (
            multiplier * -(indexes.length ? Math.min(...indexes) : Infinity)
          );
        }
        case 'streamType': {
          if (!userData.preferredStreamTypes) {
            return 0;
          }
          const index = userData.preferredStreamTypes?.findIndex(
            (type) => type === stream.type
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        case 'language': {
          let minLanguageIndex = userData.preferredLanguages?.length;
          if (minLanguageIndex === undefined) {
            return 0;
          }
          const effectiveLanguages = stream.parsedFile?.languages?.length
            ? stream.parsedFile.languages
            : ['Unknown'];
          for (const language of effectiveLanguages) {
            const idx = userData.preferredLanguages?.indexOf(language as any);
            if (idx !== undefined && idx !== -1 && idx < minLanguageIndex) {
              minLanguageIndex = idx;
            }
          }
          return multiplier * -minLanguageIndex;
        }
        case 'subtitle': {
          let minSubtitleIndex = userData.preferredSubtitles?.length;
          if (minSubtitleIndex === undefined) {
            return 0;
          }
          const effectiveSubtitles = stream.parsedFile?.subtitles?.length
            ? stream.parsedFile.subtitles
            : ['Unknown'];
          for (const subtitle of effectiveSubtitles) {
            const idx = userData.preferredSubtitles?.indexOf(subtitle as any);
            if (idx !== undefined && idx !== -1 && idx < minSubtitleIndex) {
              minSubtitleIndex = idx;
            }
          }
          return multiplier * -minSubtitleIndex;
        }
        case 'regexPatterns':
          return (
            multiplier *
            -(stream.regexMatched ? stream.regexMatched.index : Infinity)
          );
        case 'streamExpressionMatched':
          return (
            multiplier * -(stream.streamExpressionMatched?.index ?? Infinity)
          );
        case 'streamExpressionScore':
          return multiplier * (stream.streamExpressionScore ?? 0);
        case 'regexScore':
          return multiplier * (stream.regexScore ?? 0);
        case 'keyword':
          return multiplier * (stream.keywordMatched ? 1 : 0);

        case 'service': {
          if (!userData.services) {
            return 0;
          }

          const index = userData.services.findIndex(
            (service) => service.id === stream.service?.id
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        case 'seadex': {
          // SeaDex sorting: Best (2) > On SeaDex (1) > Not on SeaDex (0)
          if (!stream.seadex) {
            return multiplier * 0;
          }
          if (stream.seadex.isBest) {
            return multiplier * 2;
          }
          if (stream.seadex.isSeadex) {
            return multiplier * 1;
          }
          return multiplier * 0;
        }
        case 'releaseGroup': {
          if (!userData.preferredReleaseGroups?.length) {
            return 0;
          }
          const releaseGroup = stream.parsedFile?.releaseGroup || 'Unknown';
          const index = userData.preferredReleaseGroups.findIndex(
            (group) => group.toLowerCase() === releaseGroup.toLowerCase()
          );
          return multiplier * -(index === -1 ? Infinity : index);
        }
        default:
          return 0;
      }
    }

    return (
      sortCriteria.map((sortCriterion) =>
        keyValue(sortCriterion, this.userData)
      ) ?? []
    );
  }
}

export default StreamSorter;
