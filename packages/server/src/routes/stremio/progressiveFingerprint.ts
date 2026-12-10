import { createHash } from 'node:crypto';

/**
 * Fingerprint the full client-visible snapshot without retaining signed URLs
 * or other sensitive fields in the long-lived duplicate-suppression key.
 */
export function fingerprintProgressiveStreams(
  streams: readonly unknown[]
): string {
  return createHash('sha256')
    .update(JSON.stringify(streams), 'utf8')
    .digest('hex');
}
