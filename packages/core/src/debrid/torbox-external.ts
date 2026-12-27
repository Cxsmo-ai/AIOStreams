import type { ParsedStream } from '../db/schemas.js';

/** Addons whose TorBox resolve links carry the torrent's info hash. */
const HASH_IN_PATH_PRESETS = ['meteor', 'torrentclaw', 'torrentio', 'comet'];

/**
 * The info hash behind another addon's TorBox torrent link, or undefined when
 * it can't be told for certain.
 */
export function externalTorboxHash(stream: ParsedStream): string | undefined {
  if (stream.torrent?.infoHash) return stream.torrent.infoHash.toLowerCase();
  if (!HASH_IN_PATH_PRESETS.includes(stream.addon?.preset?.type)) return;
  let path: string;
  try {
    path = new URL(stream.url!).pathname;
  } catch {
    return;
  }
  const hashes = path
    .split('/')
    .filter((segment) => /^[a-f0-9]{40}$/i.test(segment));
  return hashes.length === 1 ? hashes[0].toLowerCase() : undefined;
}
