import type { Manifest, MetaPreview, Meta } from '../db/schemas.js';
import { createHash } from 'node:crypto';
// Load schedule storage only when an XMLTV fallback is requested.

type Catalog = Manifest['catalogs'][number];
const label = (s: string) =>
  'Scrapist · ' +
  s
    .replace(/^scrapist(?: tv)?\s*[·:-]?\s*/i, '')
    .trim()
    .replace(/[&/#?]/g, ' ')
    .trim()
    .replace(/^$/, 'Channels');
function groups(c: Catalog) {
  const options = c.extra?.find((e) => e.name === 'genre')?.options;
  const names = (options ?? []).filter((v): v is string => !!v);
  return new Map(
    names.length
      ? names.map((n) => [label(n), n] as const)
      : [[label(c.name || c.id), '']]
  );
}
function iptvCatalog(c: Catalog): Catalog {
  const extra = (c.extra ?? []).filter((e) => e.name !== 'genre');
  const genre = c.extra?.find((e) => e.name === 'genre');
  if (!extra.some((e) => e.name === 'date')) extra.push({ name: 'date' });
  return {
    ...c,
    name: label(c.name || c.id),
    extra: [
      { ...genre, name: 'genre', options: [...groups(c).keys()] },
      ...extra,
    ],
  };
}

export function channelQuery(c: Catalog, extras?: string) {
  const input = Object.fromEntries(new URLSearchParams(extras));
  const names = groups(c);
  const group = input.genre ? names.get(input.genre) : undefined;
  if (input.genre && group === undefined) return null;
  const params = Object.entries(input).flatMap(([key, value]) => {
    const v = key === 'genre' ? group : value;
    if (!v || !c.extra?.some((e) => e.name === key)) return [];
    return [encodeURIComponent(key) + '=' + encodeURIComponent(v)];
  });
  return {
    extras: params.join('&'),
    date: input.date,
    group: input.genre || label(c.name || c.id),
  };
}

export async function channelPage(
  items: MetaPreview[],
  group: string,
  date?: string,
  url?: string
): Promise<MetaPreview[]> {
  const channels: MetaPreview[] = items
    .filter((item) => item.type === 'tv')
    .map((item) => ({
      ...item,
      genres: [...new Set([group, ...(item.genres ?? []).map(label)])],
      posterShape: 'square' as const,
      logo: item.logo || item.poster,
      poster: item.poster || String(item.logo || '') || undefined,
    }));
  const from = Date.parse(date + 'T00:00:00Z') / 1000;
  if (!Number.isFinite(from)) return channels;
  for (const channel of channels) {
    const meta = channel as Meta;
    if (Array.isArray(meta.videos))
      meta.videos = meta.videos.filter(
        (v) =>
          !v.startTime ||
          !v.endTime ||
          (Date.parse(v.startTime) < (from + 86400) * 1000 &&
            Date.parse(v.endTime) > from * 1000)
      );
  }
  if (!url) return channels;
  const missing = channels.filter(
    (c) =>
      !Array.isArray(c.videos) ||
      !c.videos.some((v) => v?.startTime && v?.endTime)
  );
  if (!missing.length) return channels;
  const { channelIn, guideOf, idKeys, nameKey, schedulesIn } =
    await import('../builtins/m3u/guide.js');
  const { programmesOf } = await import('../builtins/livetv/schedule.js');
  const refs = missing.map((c) => ({
    id: String(c.tvgId || c['tvg-id'] || c.id),
    name: c.name || '',
  }));
  const keys = [
    ...new Set(
      refs.flatMap((r) => [
        ...idKeys(r.id).map((k) => 'i:' + k),
        'n:' + nameKey(r.name),
      ])
    ),
  ].sort();
  try {
    const guide = await guideOf(url, {
      keys,
      id: createHash('sha256').update(JSON.stringify(keys)).digest('hex'),
      daysBack: 0,
    });
    const matches = refs.map((r) => channelIn([guide], r.id, [r.name])?.[1]);
    const schedules = await schedulesIn(
      guide,
      matches.filter((m): m is string => !!m)
    );
    let n = 0;
    matches.forEach((id, i) => {
      if (!id) return;
      const channel = missing[i] as Meta;
      const videos = programmesOf(
        schedules[n++],
        channel.id,
        from,
        from + 86400
      );
      if (videos.length)
        channel.videos = videos.map((v) => ({
          ...v,
          id:
            channel.id +
            ':scrapist-live:' +
            v.id.split(':').slice(-2).join(':'),
        }));
    });
  } catch {
    /* A missing guide must not take channels offline. */
  }
  return channels;
}

// Project after cache retrieval: never mutate a manifest shared with Custom.
export function liveManifest(manifest: Manifest, iptv = false): Manifest {
  return {
    ...manifest,
    types: ['tv'],
    catalogs: manifest.catalogs
      ?.filter((row) => row.type === 'tv')
      .map((c) => (iptv ? iptvCatalog(c) : c)),
    ...(iptv && {
      behaviorHints: { ...manifest.behaviorHints, epgProvider: true },
    }),
    addonCatalogs: [],
    resources: manifest.resources.flatMap((resource) => {
      const entry =
        typeof resource === 'string'
          ? { name: resource, types: manifest.types }
          : resource;
      if (
        !['catalog', 'meta', 'stream'].includes(entry.name) ||
        !entry.types.includes('tv')
      )
        return [];
      return [{ ...entry, types: ['tv'] }];
    }),
  };
}
