import { createHash } from 'node:crypto';
import type { Meta, MetaPreview, Stream } from '../../db/index.js';
import { parseExtras } from '../livetv/index.js';
import { XtreamClient, XtreamError } from './api.js';

type Kind = 'movie' | 'series';
type Row = Record<string, unknown>;
const row = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
const rows = (v: unknown) => (Array.isArray(v) ? v.map(row) : []);
const str = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
const text = (value: unknown) =>
  str(value)
    .replace(/(?:\w+:\/\/|www\.|(?:token|password|username|api_key)=)\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

function sourceCard(meta: Meta, id: string, file: Row, ext: string) {
  const episode = meta.videos?.find((v) => v.id === id);
  const info = episode ? row(file.info) : file;
  const video = row(info.video),
    audio = row(info.audio);
  const height = Number(video.height);
  const resolution =
    Number.isInteger(height) && height >= 144 && height <= 8640
      ? height + 'p'
      : '';
  const year = str(meta.releaseInfo);
  const name = text(meta.name) || 'Xtream';
  const title = year && !name.includes(year) ? name + ' (' + year + ')' : name;
  const pad = (v: number) => String(v).padStart(2, '0');
  const code = episode
    ? 'S' + pad(episode.season!) + 'E' + pad(episode.episode!)
    : '';
  const episodeName = text(episode?.title);
  const episodeLine =
    episodeName.toUpperCase().includes(code) && code
      ? episodeName
      : [code, episodeName].filter(Boolean).join(' · ');
  const codecs: Record<string, string> = {
    h264: 'H.264',
    hevc: 'HEVC',
    av1: 'AV1',
    aac: 'AAC',
    ac3: 'Dolby Digital',
    eac3: 'Dolby Digital Plus',
    dts: 'DTS',
    truehd: 'TrueHD',
    opus: 'Opus',
    flac: 'FLAC',
  };
  const codec = (value: unknown) => {
    const key = str(value).toLowerCase();
    return Object.hasOwn(codecs, key)
      ? codecs[key]
      : /^[a-z0-9]{2,9}$/.test(key)
        ? key.toUpperCase()
        : '';
  };
  const layout = str(audio.channel_layout);
  const sound = [
    codec(audio.codec_name),
    /^(?:mono|stereo|\d\.\d)(?:\(side\))?$/i.test(layout) ? layout : '',
  ]
    .filter(Boolean)
    .join(' ');
  const seconds = Number(info.duration_secs);
  const minutes =
    Number.isFinite(seconds) && seconds >= 60 ? Math.round(seconds / 60) : 0;
  const runtime = minutes
    ? [
        minutes >= 60 ? Math.floor(minutes / 60) + 'h' : '',
        minutes % 60 ? (minutes % 60) + 'm' : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  const details = [runtime, codec(video.codec_name), sound, ext.toUpperCase()]
    .filter(Boolean)
    .join(' · ');
  return {
    name: ['Xtream VOD', resolution].filter(Boolean).join('  •  '),
    description: [title, episodeLine, details].filter(Boolean).join('\n'),
  };
}

const image = (v: unknown) =>
  /^https?:\/\//i.test(str(v)) ? str(v) : undefined;
const split = (v: unknown) =>
  str(v)
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter(Boolean);
const mediaId = (r: Row, type: Kind) =>
  str(type === 'movie' ? r.stream_id : r.series_id);
const norm = (v: string) =>
  v
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// Builtin instances are request-scoped. Share short-lived loads only within one login.
const loads = new Map<string, { until: number; value: Promise<unknown> }>();
export class Vod {
  readonly prefix: string;
  private readonly key: string;
  constructor(
    private readonly client: XtreamClient,
    username: string
  ) {
    this.key = createHash('sha256').update(client.cacheKey).digest('hex');
    this.prefix =
      'xtreamvod.' +
      createHash('sha256')
        .update(JSON.stringify([client.base, username]))
        .digest('hex')
        .slice(0, 24) +
      ':';
  }
  private load(type: Kind, kind: 'categories' | 'list' | 'info', id = '') {
    const key = [this.key, type, kind, id].join(':');
    const hit = loads.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    for (const [k, v] of loads) if (v.until <= Date.now()) loads.delete(k);
    if (loads.size >= 32) loads.delete(loads.keys().next().value!);
    const value = this.client
      .library(type, kind, id || undefined)
      .then((data) => {
        if (kind !== 'info' && !Array.isArray(data))
          throw new XtreamError('Invalid Xtream library');
        return data;
      })
      .catch((err) => {
        if (loads.get(key)?.value === value) loads.delete(key);
        throw err;
      });
    loads.set(key, { until: Date.now() + 300000, value });
    return value;
  }
  async catalog(type: Kind) {
    const categories = rows(
      await this.load(type, 'categories').catch(() => [])
    );
    const options = [
      ...new Set(categories.map((r) => str(r.category_name)).filter(Boolean)),
    ];
    return {
      type,
      id: 'xtream-' + type,
      name: type === 'movie' ? 'Xtream Movies' : 'Xtream Series',
      extra: [
        ...(options.length ? [{ name: 'genre', options }] : []),
        { name: 'skip' },
        { name: 'search' },
      ],
    };
  }
  private preview(type: Kind, r: Row, id: string): MetaPreview {
    return {
      id: this.prefix + type + ':' + id,
      type,
      name: str(r.name) || str(r.title),
      poster: image(r.cover) || image(r.stream_icon) || image(r.movie_image),
      background: image(
        Array.isArray(r.backdrop_path) ? r.backdrop_path[0] : r.backdrop_path
      ),
      description: str(r.plot) || str(r.description) || undefined,
      genres: split(r.genre),
      cast: split(r.cast),
      director: split(r.director),
      releaseInfo: str(
        r.year || r.releaseDate || r.releasedate || r.release_date
      ).match(/\d{4}/)?.[0],
      imdbRating: str(r.rating) || undefined,
    };
  }
  async page(type: Kind, extras?: string) {
    const { search, genre, skip } = parseExtras(extras);
    const words = norm(search || '')
      .split(' ')
      .filter(Boolean);
    const groups = genre
      ? rows(await this.load(type, 'categories'))
          .filter((c) => str(c.category_name) === genre)
          .map((c) => str(c.category_id))
      : null;
    const metas: MetaPreview[] = [];
    const seen = new Set<string>();
    let offset = Math.max(0, Math.floor(Number(skip) || 0));
    for (const r of rows(await this.load(type, 'list'))) {
      const id = mediaId(r, type);
      const name = str(r.name) || str(r.title);
      if (!/^\d+$/.test(id) || !name || seen.has(id)) continue;
      if (
        groups &&
        ![
          r.category_id,
          ...(Array.isArray(r.category_ids) ? r.category_ids : []),
        ].some((g) => groups.includes(str(g)))
      )
        continue;
      if (words.length) {
        const title = norm(name);
        if (!words.every((w) => title.includes(w))) continue;
      }
      seen.add(id);
      if (offset-- > 0) continue;
      metas.push(this.preview(type, r, id));
      if (metas.length === 100) break;
    }
    return { metas };
  }
  private async details(type: Kind, id: string) {
    const item = rows(await this.load(type, 'list')).find(
      (r) => mediaId(r, type) === id
    );
    if (!item) throw new XtreamError('Unknown Xtream title');
    const data = row(
      await this.load(type, 'info', id).catch((err) => {
        if (type === 'series') throw err;
        return {};
      })
    );
    const info = { ...item, ...row(data.movie_data), ...row(data.info) };
    const meta: Meta = this.preview(type, info, id);
    const files = new Map<string, Row>();
    if (type === 'movie') files.set(meta.id, info);
    else {
      const videos: NonNullable<Meta['videos']> = [];
      for (const [key, group] of Object.entries(
        Array.isArray(data.episodes) ? data.episodes : row(data.episodes)
      )) {
        for (const ep of Array.isArray(group) ? rows(group) : [row(group)]) {
          const file = str(ep.id ?? ep.stream_id);
          const season = Number(ep.season ?? key),
            episode = Number(ep.episode_num ?? ep.episode);
          if (
            !/^\d+$/.test(file) ||
            ![season, episode].every((n) => Number.isSafeInteger(n) && n >= 0)
          )
            continue;
          // Keep season and episode as the last two fields for Stremio clients.
          const videoId = meta.id + ':' + season + ':' + episode;
          if (files.has(videoId)) continue;
          files.set(videoId, ep);
          const detail = row(ep.info);
          const date = Date.parse(
            str(detail.releasedate || detail.release_date)
          );
          const title =
            str(ep.title) || str(detail.name) || 'Episode ' + episode;
          videos.push({
            id: videoId,
            season,
            episode,
            title,
            name: title,
            available: true,
            released: Number.isFinite(date)
              ? new Date(date).toISOString()
              : undefined,
            thumbnail: image(detail.movie_image) || image(detail.cover_big),
            overview: str(detail.plot) || undefined,
          });
        }
      }
      meta.videos = videos.sort(
        (a, b) => a.season! - b.season! || a.episode! - b.episode!
      );
    }
    return { meta, files };
  }
  private root(type: Kind, id: string) {
    const prefix = this.prefix + type + ':';
    return id.startsWith(prefix) ? id.slice(prefix.length).split(':')[0] : '';
  }
  async meta(type: Kind, id: string) {
    const root = this.root(type, id);
    if (!/^\d+$/.test(root)) throw new XtreamError('Unknown Xtream title');
    return (await this.details(type, root)).meta;
  }
  async streams(type: Kind, id: string): Promise<Stream[]> {
    const root = this.root(type, id);
    if (!/^\d+$/.test(root)) return [];
    const { meta, files } = await this.details(type, root);
    const file = files.get(id);
    if (!file) return [];
    const ext =
      str(file.container_extension).replace(/^\./, '').toLowerCase() || 'mp4';
    const fileId = type === 'movie' ? root : str(file.id ?? file.stream_id);
    const url = this.client.mediaUrl(type, fileId, ext);
    return [
      {
        ...sourceCard(meta, id, file, ext),
        url,
        behaviorHints: { notWebReady: true },
      },
    ];
  }
}
