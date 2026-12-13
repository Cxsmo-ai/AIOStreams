import type { Addon, Option, UserData } from '../db/index.js';
import { constants } from '../utils/index.js';
import { Preset } from './preset.js';
import { CustomPreset } from './custom.js';
import { TorznabPreset } from './torznab.js';

const SCRAPIST_ORIGIN = 'https://scrapist.tv';
const logo = SCRAPIST_ORIGIN + '/icon.png';
const torznabEndpoint = SCRAPIST_ORIGIN + '/api/torznab/api';

export class ScrapistPreset extends TorznabPreset {
  static override get METADATA() {
    const base = super.METADATA;
    const options: Option[] = base.OPTIONS.map((option) => {
      if (option.id === 'name') return { ...option, default: 'Scrapist' };
      if (option.id !== 'api') return option;
      return {
        id: 'apiKey',
        name: 'Scrapist API key',
        type: 'password',
        required: true,
        description: 'Use your Scrapist search API key, not the Stremio link.',
      };
    });
    return {
      ...base,
      ID: 'scrapist',
      NAME: 'Scrapist',
      LOGO: logo,
      OPTIONS: options,
      DESCRIPTION:
        'Search movies and episodes through Scrapist and resolve torrents with your AIOStreams services. For channels add Scrapist TV.',
    };
  }

  static override async generateAddons(
    userData: UserData,
    options: Record<string, any>
  ) {
    const { apiKey: input, ...searchOptions } = options;
    const apiKey = String(input ?? '').trim();
    if (!/^sk_[a-zA-Z0-9_-]+$/.test(apiKey))
      throw new Error('Enter a Scrapist search API key.');
    return super.generateAddons(userData, {
      ...searchOptions,
      api: { url: torznabEndpoint, apiKey },
    });
  }
}

export class ScrapistTVPreset extends Preset {
  static override get METADATA() {
    const base = CustomPreset.METADATA;
    const options: Option[] = [
      {
        id: 'name',
        name: 'Name',
        type: 'string',
        required: true,
        default: 'Scrapist TV',
        description: 'Channel source label',
      },
      {
        id: 'manifestUrl',
        name: 'Private Scrapist manifest',
        type: 'password',
        required: true,
        description:
          'Paste your HTTPS Stremio link. Refresh Catalogs after saving and enable your channel rows.',
      },
      {
        id: 'iptv',
        name: 'IPTV channels',
        type: 'boolean',
        required: false,
        default: false,
        description:
          'Show Scrapist groups in Live TV with programme guides where available. Refresh catalogs after changing this.',
      },
      {
        id: 'guideUrl',
        name: 'Optional IPTV XMLTV guide',
        type: 'password',
        required: false,
        description:
          'HTTPS XMLTV URL for channels missing programme data. Matched by TV guide ID or channel name.',
      },
      ...base.OPTIONS.filter((o) => o.id === 'timeout'),
    ];
    return {
      ...base,
      ID: 'scrapist-tv',
      NAME: 'Scrapist TV',
      LOGO: logo,
      OPTIONS: options,
      CATEGORY: constants.PresetCategory.STREAMS,
      DESCRIPTION:
        'Live TV from your Scrapist account. Select channel groups in Scrapist. No debrid required.',
      SUPPORTED_STREAM_TYPES: [
        constants.LIVE_STREAM_TYPE,
        constants.HTTP_STREAM_TYPE,
      ],
      SUPPORTED_RESOURCES: [
        constants.CATALOG_RESOURCE,
        constants.META_RESOURCE,
        constants.STREAM_RESOURCE,
      ],
    };
  }

  static override async generateAddons(
    userData: UserData,
    options: Record<string, any>
  ): Promise<Addon[]> {
    const manifestUrl = String(options.manifestUrl ?? '').trim();
    if (
      !/^https:\/\/scrapist\.tv\/stremio\/[a-zA-Z0-9_-]+\/manifest\.json$/.test(
        manifestUrl
      )
    )
      throw new Error('Enter the private HTTPS manifest from Scrapist.');
    const iptv = options.iptv === true;
    const guideUrl = iptv ? String(options.guideUrl ?? '').trim() : '';
    if (guideUrl && URL.parse(guideUrl)?.protocol !== 'https:')
      throw new Error('Use an HTTPS XMLTV guide URL.');
    const addons = await CustomPreset.generateAddons(userData, {
      iptv,
      guideUrl,
      resultPassthrough: iptv,
      manifestUrl,
      name: options.name || this.METADATA.NAME,
      timeout: options.timeout,
      resources: this.METADATA.SUPPORTED_RESOURCES,
    });
    return addons.map((addon) => ({
      ...addon,
      preset: { ...addon.preset, type: this.METADATA.ID },
    }));
  }
}
