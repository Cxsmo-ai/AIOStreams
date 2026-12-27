import { createHash } from 'node:crypto';
import type { ParsedStream } from '../db/schemas.js';

/**
 * Identity of a stream that survives re-ranking, re-formatting and URL
 * re-proxying, so progressive clients can keep a row (and its focus) in place.
 * The addon is left out when the release is known: deduplication may switch
 * which addon's copy wins, and that is the same row to a viewer.
 * Hashed because manifest, NZB and playback URLs can carry credentials.
 */
export function progressiveStreamKey(stream: ParsedStream): string {
  const release =
    (stream.torrent?.infoHash &&
      `${stream.torrent.infoHash.toLowerCase()}:${stream.torrent.fileIdx ?? 0}`) ||
    (stream.releaseKey ? JSON.stringify(stream.releaseKey) : '') ||
    stream.nzbUrl ||
    stream.externalUrl ||
    stream.ytId ||
    '';
  const identity = release
    ? [release]
    : [
        stream.addon.instanceId ?? stream.addon.manifestUrl,
        stream.filename,
        stream.folderName,
        stream.size,
        stream.indexer,
        // Nothing else tells two such streams apart.
        stream.filename ? '' : (stream.url ?? stream.id),
      ];
  return shortHash(
    [stream.type, stream.service?.id, ...identity].join('\u0000')
  );
}

export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 14);
}
