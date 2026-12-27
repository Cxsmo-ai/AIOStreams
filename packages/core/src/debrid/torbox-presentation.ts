import { discLabel, isDiscImage } from './discs.js';
import type { ParsedStream, UserData } from '../db/schemas.js';
import { languageToCode } from '../utils/languages.js';
import { getTorboxRouteConfig } from './torbox-config.js';
import type { TorboxPlaybackQuality } from './torbox-client.js';

export interface TorboxPresentation {
  service: 'TB';
  mode: 'native' | 'stream';
  target: TorboxPlaybackQuality;
  cacheState: 'cached' | 'uncached' | 'unknown';
  cacheAndPlay: boolean;
  audio: string;
  subtitle: string;
  nativeFallback: boolean;
}

const PLAYBACK_PATH = '/api/v1/debrid/playback/';

/**
 * Label each TorBox stream with how it will play. Only our own playback links
 * can be transcoded; another addon's link plays whatever that addon serves.
 */
export function decorateTorboxStreams(
  streams: ParsedStream[],
  userData: UserData
): ParsedStream[] {
  const route = getTorboxRouteConfig(userData);
  const globalCacheAndPlay = userData.cacheAndPlay;
  return streams.map((stream) => {
    if (stream.service?.id !== 'torbox') return stream;
    const type = stream.type === 'usenet' ? 'usenet' : 'torrent';
    const accountEnabled =
      type === 'torrent' ? route.torrentCacheAndPlay : route.usenetCacheAndPlay;
    const inheritedCacheAndPlay =
      globalCacheAndPlay?.enabled === true &&
      globalCacheAndPlay.streamTypes?.includes(type) === true;
    const cacheAndPlay = accountEnabled ?? inheritedCacheAndPlay;
    const disc =
      type === 'torrent' &&
      (isDiscImage(stream.filename) ||
        stream.url?.includes('/api/v1/debrid/disc/') === true);
    const quality =
      !disc && stream.url?.includes(PLAYBACK_PATH) ? route.quality : 'native';
    stream.torbox = {
      service: 'TB',
      mode: quality === 'native' ? 'native' : 'stream',
      target: quality,
      cacheState:
        stream.service.cached === true
          ? 'cached'
          : stream.service.cached === false
            ? 'uncached'
            : 'unknown',
      cacheAndPlay,
      audio: route.audioLanguage,
      subtitle: route.subtitleLanguage,
      nativeFallback: false,
    };
    return stream;
  });
}

function preferenceCode(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'auto') return 'AUTO';
  if (lower === 'off') return 'OFF';
  return languageToCode(value) ?? value.toUpperCase();
}

function versionLabel(target: TorboxPlaybackQuality): string {
  if (target === 'native' || target === 'original') return target.toUpperCase();
  return `${target.toUpperCase()} MAX`;
}

export function torboxPresentationLines(
  presentation: TorboxPresentation
): string[] {
  let header: string;
  const target = versionLabel(presentation.target);
  if (presentation.cacheState === 'cached') {
    header =
      presentation.mode === 'native'
        ? '⚡ TB · NATIVE'
        : `⚡ TB · TRANSCODE · ${target}`;
  } else if (
    presentation.cacheState === 'uncached' &&
    presentation.cacheAndPlay
  ) {
    header = `⬇ TB · CACHE & PLAY ${
      presentation.mode === 'native' ? '·' : '→'
    } ${target}`;
  } else if (presentation.cacheState === 'uncached') {
    header = `⬇ TB · DOWNLOAD · ${target}`;
  } else {
    header = `TB · ${presentation.mode === 'native' ? 'NATIVE' : `TRANSCODE · ${target}`}`;
  }

  if (presentation.mode === 'native') return [header];
  const tracks = `🔊 ${preferenceCode(presentation.audio)} · 💬 ${preferenceCode(
    presentation.subtitle
  )}`;
  return [header, tracks];
}

export function applyTorboxPresentation(
  stream: ParsedStream,
  formatted: { name: string; description?: string }
): { name: string; description: string } {
  const label = discLabel(
    stream.filename,
    stream.folderName || stream.originalDescription
  );
  const lines = stream.torbox ? torboxPresentationLines(stream.torbox) : [];
  if (label) lines.unshift('💿 ' + label);
  if (!lines.length)
    return { name: formatted.name, description: formatted.description ?? '' };
  const existing = formatted.description ?? '';
  const description = existing.startsWith(lines[0])
    ? existing
    : [...lines, existing].filter(Boolean).join('\n');
  const isTorrentClawUnarr =
    stream.addon?.preset?.type === 'torrentclaw' &&
    stream.type === 'usenet' &&
    /unarr/i.test(stream.indexer ?? '');
  const name = isTorrentClawUnarr
    ? formatted.name.replace(/\bAIO\b/g, 'TB')
    : formatted.name;
  // Many players show only the name, so say there that it is a transcode.
  const target = stream.torbox?.mode === 'stream' && stream.torbox.target;
  const suffix = target
    ? `▶ ${target === 'original' ? 'Original' : target}`
    : '';
  return {
    name: suffix && !name.includes(suffix) ? `${name}\n${suffix}` : name,
    description,
  };
}
