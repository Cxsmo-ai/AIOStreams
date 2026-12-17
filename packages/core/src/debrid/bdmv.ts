import { randomBytes, createHash } from 'node:crypto';
import { parseTorboxCredential } from './torbox-client.js';
import type { Stream } from '../db/schemas.js';

type Entry = { id: number; size: number };
type Disc = { label: string; files: Map<string, Entry>; size: number };
type Kind = 'torrent' | 'usenet';
const api = (kind: Kind) =>
  'https://api.torbox.app/v1/api/' +
  (kind === 'usenet' ? 'usenet' : 'torrents');
type Session = {
  kind: Kind;
  disc: Disc;
  token: string;
  item: string;
  expires: number;
};
const sessions = new Map<string, Session>();
const trees = new Map<string, { expires: number; value: Promise<Disc[]> }>();
const lifetime = 6 * 3600_000;
export function discSession(key: string) {
  const session = sessions.get(key);
  if (session && session.expires > Date.now()) return session;
  sessions.delete(key);
  return undefined;
}

export function discTrees(data: unknown): Disc[] {
  if (!Array.isArray(data)) return [];
  const groups = new Map<string, Map<string, Entry>>();
  const invalid = new Set<string>();
  for (const f of data) {
    if (
      typeof f?.name !== 'string' ||
      f.id == null ||
      !Number.isSafeInteger(Number(f.id)) ||
      Number(f.id) < 0 ||
      !Number.isSafeInteger(Number(f.size)) ||
      Number(f.size) < 0
    )
      continue;
    const parts = f.name.replaceAll('\\', '/').split('/');
    if (
      parts.some(
        (p: string) => !p || p === '.' || p === '..' || /[\x00-\x1f]/.test(p)
      )
    )
      continue;
    const at = parts.findIndex((p: string) => /^(BDMV|CERTIFICATE)$/i.test(p));
    if (at < 0) continue;
    const root = parts.slice(0, at).join('/');
    const path = parts.slice(at).join('/');
    const files = groups.get(root) ?? new Map<string, Entry>();
    if (files.has(path)) invalid.add(root);
    files.set(path, { id: Number(f.id), size: Number(f.size) });
    groups.set(root, files);
  }
  const result: Disc[] = [];
  for (const [root, files] of [...groups].sort(([a], [b]) =>
    a.localeCompare(b, 'en', { numeric: true })
  )) {
    if (invalid.has(root)) continue;
    const paths = [...files.keys()].filter((p) => files.get(p)!.size > 0);
    if (
      !['BDMV/index.bdmv', 'BDMV/MovieObject.bdmv'].every((p) =>
        paths.includes(p)
      ) ||
      !['PLAYLIST/.+\\.mpls', 'CLIPINF/.+\\.clpi', 'STREAM/.+\\.m2ts'].every(
        (p) => paths.some((s) => new RegExp('^BDMV/' + p + '$', 'i').test(s))
      )
    )
      continue;
    const java =
      paths.some((p) => /^BDMV\/JAR\/.+\.jar$/i.test(p)) &&
      paths.some((p) => /^BDMV\/BDJO\/.+\.bdjo$/i.test(p));
    const num =
      root
        .split('/')
        .at(-1)
        ?.match(/(?:disc|disk|bd|d)[ _.-]*(\d{1,3})\b/i)?.[1] ??
      String(result.length + 1);
    result.push({
      label: 'Disc ' + num + ' · BDMV' + (java ? ' · BD-J files detected' : ''),
      files,
      size: paths.reduce((a, p) => a + files.get(p)!.size, 0),
    });
  }
  return result;
}

async function inventory(token: string, item: string, kind: Kind) {
  const response = await fetch(
    api(kind) + '/mylist?id=' + item + '&files=true',
    {
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    }
  );
  if (!response.ok) return [];
  type Job = {
    id: number | string;
    files: unknown;
    download_present?: boolean;
  };
  const { data } = (await response.json()) as { data: Job | Job[] };
  const job = Array.isArray(data)
    ? data.find((d) => String(d.id) === item)
    : data;
  return job && String(job.id) === item && job.download_present !== false
    ? discTrees(job.files)
    : [];
}

export async function bdmvStreams(
  base: string,
  credential: string,
  item: string,
  title: string,
  kind: Kind = 'torrent'
): Promise<Stream[]> {
  if (!/^\d+$/.test(item)) return [];
  const token = parseTorboxCredential(credential).token;
  const owner = createHash('sha256')
    .update(JSON.stringify([token, kind, item]))
    .digest('hex');
  const now = Date.now();
  for (const [key, s] of sessions) if (s.expires <= now) sessions.delete(key);
  for (const [key, t] of trees) if (t.expires <= now) trees.delete(key);
  if (!trees.has(owner)) {
    if (trees.size >= 64) trees.delete(trees.keys().next().value!);
    trees.set(owner, {
      expires: now + 300000,
      value: inventory(token, item, kind).catch(() => []),
    });
  }
  const discs = await trees.get(owner)!.value;
  return discs.flatMap((disc): Stream[] => {
    let key = [...sessions].find(
      ([, s]) =>
        s.kind === kind &&
        s.item === item &&
        s.token === token &&
        s.disc === disc
    )?.[0];
    if (!key) {
      if (sessions.size >= 512) return [];
      key = randomBytes(32).toString('hex');
      sessions.set(key, { kind, disc, item, token, expires: now + lifetime });
    }
    const root = base.replace(/\/$/, '') + '/api/v1/debrid/disc/' + key;
    const label = disc.label;
    return [
      {
        name:
          '[TB ⚡] ' +
          (/\b(?:uhd|2160p|4k)\b/i.test(title) ? 'UHD Blu-ray' : 'Blu-ray') +
          ' · ' +
          label,
        description:
          title + '\nInteractive menus · Compatible disc player required',
        type: kind,
        url: root + '/BDMV/index.bdmv',
        aioResolver: { id: 'torbox', cached: true },
        behaviorHints: {
          filename: label + ' index.bdmv',
          videoSize: disc.size,
          notWebReady: true,
        },
      },
    ];
  });
}

const links = new Map<string, { expires: number; url: Promise<string> }>();
export function discLink(session: Session, id: number, renew = false) {
  const key = createHash('sha256')
    .update(JSON.stringify([session.token, session.kind, session.item, id]))
    .digest('hex');
  const hit = links.get(key);
  if (!renew && hit && hit.expires > Date.now()) return hit.url;
  const url = (async () => {
    const params = new URLSearchParams({
      token: session.token,
      [session.kind + '_id']: session.item,
      file_id: String(id),
      redirect: 'false',
      zip_link: 'false',
    });
    const res = await fetch(api(session.kind) + '/requestdl?' + params, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      console.warn('[disc] link status', res.status);
      throw new Error('Link unavailable');
    }
    const target = new URL(((await res.json()) as { data: string }).data);
    if (
      target.protocol !== 'https:' ||
      !(
        target.hostname.endsWith('.torbox.app') ||
        target.hostname.endsWith('.tb-cdn.earth')
      ) ||
      target.username ||
      target.password ||
      target.port
    ) {
      console.warn('[disc] unrecognized CDN host');
      throw new Error('Unexpected CDN');
    }
    return target.href;
  })();
  if (links.size >= 512) links.delete(links.keys().next().value!);
  links.set(key, { expires: Date.now() + 300000, url });
  url.catch(() => {
    if (links.get(key)?.url === url) links.delete(key);
  });
  return url;
}
