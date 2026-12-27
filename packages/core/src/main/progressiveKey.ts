import { createHash } from 'node:crypto';
import type { ParsedStream } from '../db/schemas.js';

/**
 * Identity of a stream that survives re-ranking, re-formatting and URL
 * re-proxying, so progressive clients can keep a row (and its focus) in place.
 * Hashed because manifest, NZB and playback URLs can carry credentials.
 */
export function progressiveStreamKey(stream: ParsedStream): string {
  const release =
    (stream.torrent?.infoHash &&
      `${stream.torrent.infoHash}:${stream.torrent.fileIdx ?? ''}`) ||
    (stream.releaseKey ? JSON.stringify(stream.releaseKey) : '') ||
    stream.nzbUrl ||
    stream.externalUrl ||
    stream.ytId ||
    '';
  const file = [
    stream.filename,
    stream.folderName,
    stream.size,
    stream.indexer,
  ].join('|');
  return shortHash(
    [
      stream.addon.instanceId ?? stream.addon.manifestUrl,
      stream.type,
      stream.service?.id,
      release,
      file,
      // Nothing else tells two streams apart, so fall back to their own ids.
      release || stream.filename ? '' : (stream.url ?? stream.id),
    ].join('\u0000')
  );
}

export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 14);
}
