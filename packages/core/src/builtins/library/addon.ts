import { BaseDebridAddon, BaseDebridConfigSchema } from '../base/debrid.js';
import { z } from 'zod';
import { discImages } from '../../debrid/discs.js';
import { bdmvStreams } from '../../debrid/bdmv.js';
import {
  createLogger,
  ParsedId,
  IdParser,
  BuiltinServiceId,
  ServiceCapability,
  constants,
  encryptStableString,
  getSimpleTextHash,
  usesCapability,
} from '../../utils/index.js';
import { config as appConfig } from '../../config/index.js';
import {
  NZB,
  Torrent,
  DebridFile,
  generatePlaybackUrl,
  FileInfo,
  fileInfoStore,
  metadataStore,
  TitleMetadata,
} from '../../debrid/index.js';
import { Manifest, Meta, MetaPreview, Stream } from '../../db/schemas.js';

// Sub-modules
import {
  LIBRARY_ID_PREFIX,
  buildIdPrefixes,
  buildCatalogs,
  fetchCatalog,
  parseExtras,
  preWarmLibraryCaches,
  refreshLibraryCacheForService,
} from './catalog.js';
import { parseLibraryId, fetchItem, buildMeta } from './meta.js';
import { createLibraryStream, createRefreshStream } from './streams.js';
import { searchTorrents, searchNzbs } from './matching.js';
import { cleanTitle } from '../../parser/utils.js';

const logger = createLogger('library');

const LibrarySource = z.enum(['torrent', 'nzb']);
type LibrarySource = z.infer<typeof LibrarySource>;

const SOURCE_CAPABILITY: Record<LibrarySource, ServiceCapability> = {
  torrent: 'torrents',
  nzb: 'usenet',
};

export const LibraryAddonConfigSchema = BaseDebridConfigSchema.extend({
  sources: z.array(LibrarySource).optional(),
  skipProcessing: z.boolean().optional(),
  showRefreshActions: z.array(z.enum(['catalog', 'stream'])).optional(),
  hideStreams: z.boolean().default(false).optional(),
});
export type LibraryAddonConfig = z.infer<typeof LibraryAddonConfigSchema>;

type LibraryService = LibraryAddonConfig['services'][number] & {
  sources: LibrarySource[];
};

export class LibraryAddon extends BaseDebridAddon<LibraryAddonConfig> {
  readonly id = 'library';
  readonly name = 'Library';
  readonly version = '1.0.0';
  readonly logger = logger;

  /** Each service with the configured sources it is used for. */
  private readonly services: LibraryService[];
  private discSources: Stream[] = [];

  constructor(userData: LibraryAddonConfig, clientIp?: string) {
    super(userData, LibraryAddonConfigSchema, clientIp);
    const sources = this.userData.sources?.length
      ? this.userData.sources
      : LibrarySource.options;
    this.services = this.userData.services
      .map((service) => ({
        ...service,
        sources: sources.filter((source) =>
          usesCapability(service, SOURCE_CAPABILITY[source])
        ),
      }))
      .filter((service) => service.sources.length > 0);
  }

  public override getManifest(): Manifest {
    const baseManifest = super.getManifest();

    const showRefresh = this.userData.showRefreshActions ?? ['catalog'];
    const catalogs = buildCatalogs(this.services, showRefresh);
    const idPrefixes = buildIdPrefixes(this.services);

    return {
      ...baseManifest,
      catalogs,
      resources: [
        {
          name: 'stream',
          types: ['movie', 'series', 'library', 'other'],
          idPrefixes: [
            // these id prefixes are for normal stream requests (imdb/kitsu/etc IDs)
            // if hideStreams is true, don't set these prefixes so that the addon won't receive any stream requests aside from the library catalog ones
            ...(!this.userData.hideStreams
              ? baseManifest.resources
                  .filter(
                    (r): r is Exclude<typeof r, string> => typeof r !== 'string'
                  )
                  .flatMap((r) => r.idPrefixes ?? [])
              : []),
            ...idPrefixes,
          ],
        },
        ...(catalogs.length > 0
          ? [
              {
                name: 'catalog' as const,
                types: ['library'],
                idPrefixes: [LIBRARY_ID_PREFIX],
              },
              {
                name: 'meta' as const,
                types: ['library'],
                idPrefixes,
              },
            ]
          : []),
      ],
      types: [...baseManifest.types!, 'library'],
    };
  }

  public async getCatalog(
    type: string,
    catalogId: string,
    extras?: string
  ): Promise<MetaPreview[]> {
    if (!catalogId.startsWith(LIBRARY_ID_PREFIX)) {
      throw new Error(`Unsupported catalog: ${catalogId}`);
    }

    const serviceId = catalogId.replace(
      LIBRARY_ID_PREFIX,
      ''
    ) as BuiltinServiceId;
    const service = this.services.find((s) => s.id === serviceId);
    if (!service) {
      logger.warn(
        `Received catalog request for ${serviceId} but it is not configured`
      );
      return [];
    }

    const { skip, sort, sortDirection, genre, search } = parseExtras(extras);
    return fetchCatalog(
      serviceId,
      service.credential,
      this.clientIp,
      service.sources,
      skip,
      sort,
      sortDirection,
      genre,
      search
    );
  }

  public async getMeta(type: string, id: string): Promise<Meta> {
    const { serviceId, itemType, itemId } = parseLibraryId(id);

    const service = this.services.find((s) => s.id === serviceId);
    if (!service) {
      logger.warn(
        `Received meta request for ${serviceId} but it is not configured`
      );
      return {
        id,
        name: 'Unknown',
        type: 'library',
        description: 'Service not configured',
        posterShape: 'landscape',
        videos: [],
        behaviorHints: {},
      };
    }

    // Handle action items
    if (itemType === 'action') {
      if (itemId === 'refresh') {
        logger.info(`Refreshing library cache for ${serviceId}`);
        try {
          await refreshLibraryCacheForService(
            serviceId,
            service.credential,
            this.clientIp,
            service.sources
          );
          return {
            id,
            name: '✅ Library Refreshed',
            type: 'library',
            description: `The library cache for ${constants.SERVICE_DETAILS[serviceId].name} has been refreshed successfully. Go back to the catalog to see the updated list.`,
            posterShape: 'landscape',
            videos: [],
            behaviorHints: {},
          };
        } catch (error: any) {
          logger.error(
            `Failed to refresh library cache for ${serviceId}`,
            error
          );
          return {
            id,
            name: '❌ Refresh Failed',
            type: 'library',
            description: `Failed to refresh the library cache: ${error?.message ?? 'Unknown error'}. Please try again later.`,
            posterShape: 'landscape',
            videos: [],
            behaviorHints: {},
          };
        }
      }
      // Unknown action
      return {
        id,
        name: 'Unknown Action',
        type: 'library',
        description: 'This action is not recognized.',
        posterShape: 'landscape',
        videos: [],
        behaviorHints: {},
      };
    }

    const narrowedItemType: 'torrent' | 'usenet' = itemType;

    const item = await fetchItem(
      serviceId,
      service.credential,
      narrowedItemType,
      itemId,
      this.clientIp
    );

    const meta = buildMeta(id, item, service, narrowedItemType);
    if (
      service.id === 'torbox' &&
      item.files?.some((f) => /\.(?:m2ts|bdmv|bdjo|mpls)$/i.test(f.name ?? ''))
    ) {
      const discs = await bdmvStreams(
        appConfig.bootstrap.baseUrl,
        service.credential,
        itemId,
        item.name ?? 'Blu-ray',
        narrowedItemType
      );
      if (discs.length) {
        meta.videos = [
          ...discs.map((disc, i) => ({
            id: id + ':disc-' + i,
            title: disc.name,
          })),
          ...(meta.videos ?? []),
        ];
        meta.behaviorHints = {
          ...meta.behaviorHints,
          defaultVideoId: undefined,
        };
      }
    }
    return meta;
  }

  /**
   * Override getStreams to handle both normal stream requests (imdb/kitsu/etc IDs)
   * and library catalog stream requests (${LIBRARY_ID_PREFIX}* IDs).
   *
   * For library IDs, the format is:
   *   ${LIBRARY_ID_PREFIX}<serviceId>.<itemType>.<itemId>:<fileIdentifier>
   * where fileIdentifier is either 'default' (whole item) or a file index number.
   *
   * When skipProcessing is enabled, normal stream requests bypass
   * processTorrents/processNZBs and create streams directly from
   * library search results, treating everything as cached.
   */
  public override async getStreams(
    type: string,
    id: string
  ): Promise<Stream[]> {
    this.discSources = [];
    if (!id.startsWith(LIBRARY_ID_PREFIX)) {
      if (this.userData.skipProcessing) {
        const streams = await this._getStreamsSkipProcessing(type, id);
        return [...this.discSources, ...streams];
      }
      const streams = await super.getStreams(type, id);

      // Append refresh stream action if configured
      const showRefresh = this.userData.showRefreshActions ?? ['catalog'];
      if (showRefresh.includes('stream')) {
        for (const service of this.services) {
          streams.push(
            createRefreshStream(service.id, service.credential, service.sources)
          );
        }
      }

      return [...this.discSources, ...streams];
    }

    // Library catalog stream request
    // Find the file identifier separator colon AFTER the prefix
    // (the prefix itself contains '::' which must be skipped)
    const colonAfterPrefix = id.indexOf(':', LIBRARY_ID_PREFIX.length);
    // Some clients request the catalog item's bare id instead of appending
    // the single-video `:default` identifier. Treat both forms identically;
    // rejecting the bare form causes a misleading 500 in Wako/Stremio.
    const metaId =
      colonAfterPrefix === -1 ? id : id.substring(0, colonAfterPrefix);
    const fileIdentifier =
      colonAfterPrefix === -1 ? 'default' : id.substring(colonAfterPrefix + 1);

    const { serviceId, itemType, itemId } = parseLibraryId(metaId);

    const service = this.services.find((s) => s.id === serviceId);
    if (!service) {
      logger.warn(
        `Received stream request for ${serviceId} but it is not configured`
      );
      return [];
    }

    // Action items don't have streams
    if (itemType === 'action') {
      return [];
    }

    const narrowedItemType: 'torrent' | 'usenet' = itemType;

    const item = await fetchItem(
      serviceId,
      service.credential,
      narrowedItemType,
      itemId,
      this.clientIp
    );

    if (
      service.id === 'torbox' &&
      (fileIdentifier === 'default' || /^disc-\d+$/.test(fileIdentifier))
    ) {
      const discs = await bdmvStreams(
        appConfig.bootstrap.baseUrl,
        service.credential,
        itemId,
        item.name ?? 'Blu-ray',
        narrowedItemType
      );
      if (fileIdentifier !== 'default') {
        const disc = discs[Number(fileIdentifier.slice(5))];
        return disc ? [disc] : [];
      }
      if (discs.length) return discs;
    }
    // Determine which file to resolve
    let file: DebridFile | undefined;
    let fileIndex: number | undefined;

    if (fileIdentifier !== 'default') {
      const parsedIndex = parseInt(fileIdentifier, 10);
      if (!isNaN(parsedIndex)) {
        file = item.files?.find((f: DebridFile) => f.index === parsedIndex);
        fileIndex = parsedIndex;
      } else {
        file = item.files?.find((f: DebridFile) => f.name === fileIdentifier);
        fileIndex = file?.index;
      }
    }

    const streams = [
      createLibraryStream(item, service, narrowedItemType, fileIndex, file),
    ];

    await fileInfoStore()?.flush();

    const proxied = await this._applyServiceProxying(streams, [service.id]);

    return [...proxied.streams, ...proxied.errorStreams];
  }

  /**
   * Skip processing mode: search library for matches but bypass
   * processTorrents/processNZBs entirely. Creates streams directly
   * from library results, marking everything as cached/library.
   */
  private async _getStreamsSkipProcessing(
    type: string,
    id: string
  ): Promise<Stream[]> {
    const parsedId = IdParser.parse(id, type);
    if (!parsedId) {
      throw new Error(`Unsupported ID: ${id}`);
    }

    this.logger.info(`Handling stream request (skip processing) for ${id}`);

    this._searchMetadataPromise = this._getSearchMetadata(parsedId, type).then(
      (metadata) => {
        if (metadata.primaryTitle) {
          metadata.primaryTitle = cleanTitle(
            metadata.primaryTitle,
            metadata.originalLanguage
          );
        }
        return metadata;
      }
    );
    this._searchMetadataPromise.catch(() => {});

    const [torrentResults, nzbResults] = await Promise.allSettled([
      this._searchTorrents(parsedId),
      this._searchNzbs(parsedId),
    ]);

    const torrents =
      torrentResults.status === 'fulfilled' ? torrentResults.value : [];
    const nzbs = nzbResults.status === 'fulfilled' ? nzbResults.value : [];

    // Build metadata ID for playback URLs
    let metadataId = 'library';
    try {
      const meta = await this.getSearchMetadata();
      const titleMetadata: TitleMetadata = {
        titles: meta.titles,
        year: meta.year,
        seasonYear: meta.seasonYear,
        season: meta.season,
        episode: meta.episode,
        absoluteEpisode: meta.absoluteEpisode,
        relativeAbsoluteEpisode: meta.relativeAbsoluteEpisode,
        airDates: meta.airDates,
        isDateBased: meta.isDateBased,
      };
      metadataId = getSimpleTextHash(JSON.stringify(titleMetadata));
      await metadataStore().set(
        metadataId,
        titleMetadata,
        appConfig.builtins.debrid.playbackLinkValidity,
        true
      );
    } catch {
      // metadata not critical for skip-processing
    }

    const streams: Stream[] = [];
    const streamServiceIds: Array<BuiltinServiceId | undefined> = [];

    const encryptedStoreAuths = this.userData.services.reduce(
      (acc, service) => {
        const auth = {
          id: service.id,
          credential: service.credential,
        };

        acc[service.id] = encryptStableString(JSON.stringify(auth));

        return acc;
      },
      {} as Record<BuiltinServiceId, string>
    );

    for (const torrent of torrents) {
      const serviceId = torrent.indexer as BuiltinServiceId | undefined;
      const service = serviceId
        ? this.services.find((s) => s.id === serviceId)
        : this.services[0];
      if (!service) continue;

      const serviceMeta = constants.SERVICE_DETAILS[service.id];
      const encryptedStoreAuth = encryptedStoreAuths[service.id];
      const images = service.id === 'torbox' ? discImages(torrent.files) : [];
      for (const image of images) {
        streams.push(
          createLibraryStream(
            {
              id: torrent.serviceItemId!,
              name: torrent.title,
              hash: torrent.hash,
              status: 'cached',
              size: torrent.size,
            },
            service,
            'torrent',
            image.index,
            image
          )
        );
        streamServiceIds.push(service.id);
      }
      if (
        images.length &&
        !torrent.files?.some((f) => /\.(mkv|mp4|m2ts)$/i.test(f.name ?? ''))
      )
        continue;

      const fileInfo: FileInfo = {
        type: 'torrent',
        hash: torrent.hash ?? '',
        sources: torrent.sources ?? [],
        serviceItemId: torrent.serviceItemId,
        cacheAndPlay: false,
        autoRemoveDownloads: false,
      };

      const fileName = torrent.title ?? 'unknown';
      const url = generatePlaybackUrl(
        encryptedStoreAuth,
        metadataId,
        fileInfo,
        fileName
      );

      streams.push({
        url,
        name: `🗃️ [⚡ ${serviceMeta.shortName}] Library `,
        description: torrent.title ?? '',
        type: 'torrent',
        infoHash: torrent.hash,
        behaviorHints: {
          filename: torrent.title,
          videoSize: torrent.size,
        },
      });
      streamServiceIds.push(service.id);
    }

    for (const nzb of nzbs) {
      const serviceId = nzb.indexer as BuiltinServiceId | undefined;
      const service = serviceId
        ? this.services.find((s) => s.id === serviceId)
        : this.services[0];
      if (!service) continue;

      const serviceMeta = constants.SERVICE_DETAILS[service.id];
      const encryptedStoreAuth = encryptedStoreAuths[service.id];
      const fileInfo: FileInfo = {
        type: 'usenet',
        hash: nzb.hash ?? nzb.title ?? '',
        nzb: '',
        serviceItemId: nzb.serviceItemId,
        cacheAndPlay: false,
        autoRemoveDownloads: false,
      };

      const fileName = nzb.title ?? 'unknown';
      const url = generatePlaybackUrl(
        encryptedStoreAuth,
        metadataId,
        fileInfo,
        fileName
      );

      streams.push({
        url,
        name: `🗃️ [⚡ ${serviceMeta.shortName}] Library `,
        description: nzb.title ?? '',
        type: 'usenet',
        behaviorHints: {
          filename: nzb.title,
          videoSize: nzb.size,
        },
      });
      streamServiceIds.push(service.id);
    }

    // Flush fileInfo store so all playback URLs are resolvable before any
    // preload/precache ping hits the /playback/ route.
    await fileInfoStore()?.flush();

    // Add refresh stream action if configured
    const showRefresh = this.userData.showRefreshActions ?? ['catalog'];
    if (showRefresh.includes('stream')) {
      for (const service of this.services) {
        streams.push(
          createRefreshStream(service.id, service.credential, service.sources)
        );
        streamServiceIds.push(undefined);
      }
    }

    const proxied = await this._applyServiceProxying(streams, streamServiceIds);

    return [...proxied.streams, ...proxied.errorStreams];
  }

  public preWarmCaches(): void {
    preWarmLibraryCaches(this.services, this.clientIp);
  }

  private servicesFor(source: LibrarySource): LibraryService[] {
    return this.services.filter((service) => service.sources.includes(source));
  }

  protected async _searchTorrents(parsedId: ParsedId): Promise<Torrent[]> {
    const services = this.servicesFor('torrent');
    if (services.length === 0) return [];
    const metadata = await this.getSearchMetadata();
    if (!metadata.primaryTitle) return [];
    const matches = await searchTorrents(
      services,
      metadata,
      parsedId,
      this.clientIp
    );
    await this.collectDiscs(services, matches);
    return matches;
  }

  private async collectDiscs(
    services: LibraryService[],
    matches: (Torrent | NZB)[]
  ) {
    const tb = services.find((s) => s.id === 'torbox');
    if (tb) {
      for (const match of matches) {
        if (match.indexer !== 'torbox' || !match.serviceItemId || !match.title)
          continue;
        if (
          !(
            match.type === 'torrent' &&
            match.files?.some((f) =>
              /\.(?:bdmv|m2ts|bdjo|mpls)$/i.test(f.name ?? '')
            )
          ) &&
          (!/\b(?:bdmv|blu[ ._-]?ray|bd50|bd66|bd100)\b/i.test(match.title) ||
            /\b(?:x26[45]|remux|mkv|mp4|iso)\b/i.test(match.title))
        )
          continue;
        this.discSources.push(
          ...(await bdmvStreams(
            appConfig.bootstrap.baseUrl,
            tb.credential,
            match.serviceItemId,
            match.title,
            match.type
          ))
        );
      }
    }
  }

  protected async _searchNzbs(parsedId: ParsedId): Promise<NZB[]> {
    const services = this.servicesFor('nzb');
    if (services.length === 0) return [];
    const metadata = await this.getSearchMetadata();
    if (!metadata.primaryTitle) return [];
    const matches = await searchNzbs(
      services,
      metadata,
      parsedId,
      this.clientIp
    );
    await this.collectDiscs(services, matches);
    return matches;
  }
}
