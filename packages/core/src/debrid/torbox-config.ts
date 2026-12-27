import type { UserData } from '../db/schemas.js';
import {
  isTorboxPlaybackQuality,
  type TorboxPlaybackQuality,
} from './torbox-client.js';

export interface TorboxRouteConfig {
  quality: TorboxPlaybackQuality;
  audioLanguage: string;
  subtitleLanguage: string;
  appendFilename: boolean;
  torrentCacheAndPlay?: boolean;
  usenetCacheAndPlay?: boolean;
}

function parseBoolean(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

export function getTorboxRouteConfig(
  userData: Pick<UserData, 'services'>
): TorboxRouteConfig {
  const credentials =
    userData.services?.find((service) => service.id === 'torbox')
      ?.credentials ?? {};
  return {
    quality: isTorboxPlaybackQuality(credentials.playbackQuality)
      ? credentials.playbackQuality
      : 'native',
    audioLanguage: String(credentials.audioLanguage || 'auto'),
    subtitleLanguage: String(credentials.subtitleLanguage || 'off'),
    appendFilename: parseBoolean(credentials.appendFilename) === true,
    torrentCacheAndPlay: parseBoolean(credentials.torrentCacheAndPlay),
    usenetCacheAndPlay: parseBoolean(credentials.usenetCacheAndPlay),
  };
}
