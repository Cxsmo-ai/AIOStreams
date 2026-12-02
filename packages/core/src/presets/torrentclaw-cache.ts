export type TorrentClawPlaybackOptions = {
  watchInBrowser?: boolean;
  downloadActions?: boolean;
  unavailableNotices?: boolean;
};

export type TorrentClawStreamShape = {
  name?: string | null;
  title?: string | null;
  description?: string | null;
  url?: string | null;
  infoHash?: string | null;
  externalUrl?: string | null;
  nzbUrl?: string | null;
  type?: string | null;
  behaviorHints?: Record<string, unknown>;
};

export function streamText(stream: TorrentClawStreamShape): string {
  return `${stream.name || ''} ${stream.title || ''} ${stream.description || ''}`;
}

/** Keep raw hashes available only to AIOStreams' service-wrap pipeline. */
export function filterTorrentClawStreamsForExposure<
  T extends TorrentClawStreamShape,
>(streams: T[], serviceWrapped: boolean): T[] {
  if (serviceWrapped) return streams;

  return streams.filter((stream) => {
    const magnetUrl = /^magnet:/i.test(String(stream.url || '').trim());
    const hashOnly =
      Boolean(stream.infoHash) && !stream.url && !stream.externalUrl;
    return !magnetUrl && !hashOnly;
  });
}

/** NZB-only Usenet streams are valid inputs to AIOStreams' Usenet pipeline. */
export function hasTorrentClawPlayableStream(
  streams: TorrentClawStreamShape[]
): boolean {
  return streams.some(
    (stream) =>
      Boolean(stream.url?.trim()) ||
      Boolean(stream.infoHash?.trim()) ||
      Boolean(stream.externalUrl?.trim()) ||
      Boolean(stream.nzbUrl?.trim())
  );
}

/**
 * Classify TorrentClaw's provider-backed streams using its explicit Stremio
 * response signals. Structured hints win, then uncached markers win over
 * cached markers so a "not cached"/"caches on play" action is never promoted
 * by a stray cache-related word.
 */
export function getTorrentClawCachedStatus(
  stream: TorrentClawStreamShape
): boolean {
  const hinted = stream.behaviorHints?.cached;
  if (typeof hinted === 'boolean') return hinted;

  const text = streamText(stream);
  if (
    /\b(?:uncached|not[\s-]*cached|no instant)\b/i.test(text) ||
    /\bcache(?:s|d)?\s+on\s+play\b/i.test(text) ||
    /[⏳☁]/u.test(text) ||
    (Boolean(stream.externalUrl) && /(?:^|\s)download\b/i.test(text))
  ) {
    return false;
  }
  if (/\b(?:instant|cached)\b/i.test(text) || /[⚡🚀🌩📫]/u.test(text)) {
    return true;
  }

  // Unknown provider-backed streams remain conservatively uncached.
  return false;
}

function isWatchInBrowser(stream: TorrentClawStreamShape): boolean {
  if (stream.behaviorHints?.tcAction === 'watch-in-browser') return true;
  return /watch in your browser/i.test(streamText(stream));
}

function isDownloadAction(stream: TorrentClawStreamShape): boolean {
  const action =
    typeof stream.behaviorHints?.tcAction === 'string'
      ? stream.behaviorHints.tcAction
      : undefined;
  if (action && ['download', 'cache-on-play', 'debrid'].includes(action)) {
    return true;
  }
  return /(?:^|\s)download\b|cache(?:s|d)? on play/i.test(streamText(stream));
}

function isUnavailableNotice(stream: TorrentClawStreamShape): boolean {
  if (stream.behaviorHints?.tcAction === 'notice') return true;
  return /debrid-only:\s*no instant|no instant streams/i.test(
    streamText(stream)
  );
}

/** Normalize TorrentClaw's current structured provider hint. */
export function getTorrentClawSource(stream: TorrentClawStreamShape): string {
  return String(stream.behaviorHints?.tcSource || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export function filterTorrentClawPlaybackActions<
  T extends TorrentClawStreamShape,
>(streams: T[], playback: TorrentClawPlaybackOptions): T[] {
  return streams.filter((stream) => {
    // A Usenet result may be represented by an NZB URL without a media URL or
    // torrent hash. Keep that candidate so AIOStreams can route it through its
    // native Usenet provider or an explicitly selected debrid resolver.
    if (
      stream.url?.trim() ||
      stream.infoHash?.trim() ||
      stream.nzbUrl?.trim()
    ) {
      return true;
    }
    if (isWatchInBrowser(stream)) return playback.watchInBrowser === true;
    if (isDownloadAction(stream)) return playback.downloadActions !== false;
    if (isUnavailableNotice(stream))
      return playback.unavailableNotices === true;
    return false;
  });
}
