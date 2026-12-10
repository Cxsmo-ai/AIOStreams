/**
 * Compatibility-only provider shape for the retained Usenet settings and
 * SABnzbd translation layer. The streaming engine itself now lives in the
 * bundled Rust engine; this module intentionally contains no engine runtime.
 */
import { createHmac } from 'node:crypto';

export interface ProviderConfig {
  id: string;
  name?: string;
  host: string;
  port: number;
  tls: boolean;
  tlsSkipVerify?: boolean;
  username?: string;
  password?: string;
  maxConnections: number;
  priority: number;
  backupTier?: number;
  isBackup?: boolean;
  enabled?: boolean;
  pipelineDepth?: number;
}

/** Resolve numeric backup tiers while retaining legacy boolean configs. */
export function providerBackupTier(provider: ProviderConfig): number {
  const configured = provider.backupTier;
  if (configured !== undefined && Number.isFinite(configured)) {
    return Math.max(0, Math.floor(configured));
  }
  return provider.isBackup ? 1 : 0;
}

/** Stable secret-safe fingerprint for settings cache invalidation only. */
export function providerSetFingerprint(
  providers: ProviderConfig[],
  secret: string
): string {
  const normalized = providers
    .filter((provider) => provider.enabled !== false)
    .map((provider) => ({
      host: provider.host,
      port: provider.port,
      tls: provider.tls,
      tlsSkipVerify: provider.tlsSkipVerify === true,
      username: provider.username ?? '',
      credential: createHmac('sha256', secret)
        .update(provider.password ?? '')
        .digest('hex'),
      maxConnections: provider.maxConnections,
      priority: provider.priority,
      backupTier: providerBackupTier(provider),
      pipelineDepth: provider.pipelineDepth ?? 2,
    }))
    .sort((a, b) =>
      `${a.host}:${a.port}:${a.username}`.localeCompare(
        `${b.host}:${b.port}:${b.username}`
      )
    );
  return JSON.stringify(normalized);
}
