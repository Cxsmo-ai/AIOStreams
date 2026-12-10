import type { DbDriver } from '../driver/types.js';
import { createLogger } from '../../logging/logger.js';
import { ConfigStartupError } from '../../config/startup-error.js';
import { MIGRATIONS, type Migration } from './index.js';

const logger = createLogger('database');

/**
 * Advisory lock key for the migration runner (Postgres).
 * Arbitrary stable 64-bit integer.
 */
const PG_ADVISORY_LOCK_KEY = 0x4149_4f53_4d49_4752n; // "AIOSMIGR" in hex-ish

async function ensureMigrationsTable(driver: DbDriver): Promise<void> {
  // Idempotent. Both dialects support the same DDL here.
  await driver.exec(
    `CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`
  );
}

async function tableExists(driver: DbDriver, table: string): Promise<boolean> {
  if (driver.dialect === 'sqlite') {
    const row = await driver.maybeOne(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      [table]
    );
    return row !== null;
  }
  const row = await driver.maybeOne(`SELECT to_regclass(?) AS reg`, [
    `public.${table}`,
  ]);
  return !!row && (row as { reg: unknown }).reg !== null;
}

async function getApplied(driver: DbDriver): Promise<Map<number, string>> {
  const rows = await driver.query<{ id: number | string; name: string }>(
    `SELECT id, name FROM _migrations`
  );
  return new Map(rows.map((r) => [Number(r.id), String(r.name)]));
}

/** A name never changes once published, so a mismatch means a foreign build. */
function assertNotForeign(applied: Map<number, string>): void {
  const knownNames = new Set(MIGRATIONS.map((m) => m.name));
  const conflicts = [...applied.entries()].filter(
    ([, name]) => !knownNames.has(name)
  );
  if (!conflicts.length) return;

  const detail = conflicts
    .map(([id, name]) => `  ${id}: unrecognized migration "${name}"`)
    .join('\n');
  throw new ConfigStartupError(
    'This database was migrated by a different build of AIOStreams and cannot ' +
      `be used with this one:\n${detail}\n` +
      'Point DATABASE_URI at a fresh database, or go back to the build that created it.'
  );
}

/**
 * Upstream migrations are assigned fork-local IDs 900012–900040 to preserve
 * IDs already published by this fork. An upstream database may therefore
 * record the same stable migration name under its original numeric ID.
 * Custom migrations retain strict ID+name identity because some historical
 * local IDs reused a name at a different ID.
 * This identity aliasing also covers renumbered upstream IDs 900043-900044.
 */
function isMigrationApplied(
  migration: Migration,
  applied: Map<number, string>
): boolean {
  if (applied.get(migration.id) === migration.name) return true;
  return (
    ((migration.id >= 900012 && migration.id <= 900040) ||
      (migration.id >= 900043 && migration.id <= 900052)) &&
    [...applied.values()].includes(migration.name)
  );
}

async function withMigrationLock<T>(
  driver: DbDriver,
  fn: () => Promise<T>
): Promise<T> {
  if (driver.dialect === 'postgres') {
    // `pg_advisory_xact_lock` is auto-released by Postgres on COMMIT or
    // ROLLBACK of the transaction's pinned connection, so its lifecycle
    // is tied to the tx and cannot leak across pool checkouts. The
    // earlier `driver.exec(pg_advisory_lock) … driver.exec(pg_advisory_unlock)`
    // pair sent lock and unlock through `pool.query()`, which checks
    // out a fresh connection per call — so the unlock no-oped on a
    // different session while the original connection returned to the
    // pool still holding the session-level lock. See #975.
    return driver.tx(async (tx) => {
      await tx.exec(`SELECT pg_advisory_xact_lock(${PG_ADVISORY_LOCK_KEY})`);
      return fn();
    });
  }
  // SQLite: the driver's internal mutex already serializes writes; in
  // practice multi-replica + SQLite is not a supported deployment.
  return fn();
}

function splitStatements(sql: string): string[] {
  // Naive but sufficient: split on `;` at statement boundaries, ignore
  // trailing whitespace-only chunks. Migration SQL is hand-written and
  // does not contain inline `;` literals in our case.
  return sql
    .split(/;\s*(?:\r?\n|$)/g)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function applyMigration(
  driver: DbDriver,
  migration: Migration
): Promise<void> {
  const sql = migration.up[driver.dialect];
  const statements = splitStatements(sql);
  await driver.tx(async (tx) => {
    for (const stmt of statements) {
      await tx.exec(stmt);
    }
    await tx.exec(`INSERT INTO _migrations (id, name) VALUES (?, ?)`, [
      migration.id,
      migration.name,
    ]);
  });
}

export async function getMigrationStatus(driver: DbDriver): Promise<{
  applied: Migration[];
  pending: Migration[];
}> {
  const appliedRows = await getApplied(driver);
  const applied = MIGRATIONS.filter((m) => isMigrationApplied(m, appliedRows));
  const pending = MIGRATIONS.filter((m) => !isMigrationApplied(m, appliedRows));
  return { applied, pending };
}

/**
 * Run all pending migrations. Idempotent — safe to call on every boot.
 *
 * Detects v2 databases (where `users` exists but `_migrations` does not)
 * and marks the baseline as applied without executing it. Subsequent
 * migrations then run normally.
 */
export async function runMigrations(driver: DbDriver): Promise<void> {
  return withMigrationLock(driver, async () => {
    await ensureMigrationsTable(driver);

    const appliedRows = await getApplied(driver);
    assertNotForeign(appliedRows);
    // Migration names are stable identities. IDs may differ between the
    // upstream project and this fork, so recognize already-applied upstream
    // migrations by name rather than re-running non-idempotent DDL (for
    // example SQLite ALTER TABLE ADD COLUMN migrations).
    const applied = new Set(appliedRows.keys());

    // v2 detection: if baseline isn't marked applied but the v2 tables
    // are already present, mark it applied without re-running.
    const baseline = MIGRATIONS[0];
    if (
      !isMigrationApplied(baseline, appliedRows) &&
      (await tableExists(driver, 'users'))
    ) {
      logger.info(
        `Detected pre-existing v2 schema; marking baseline migration as applied`
      );
      await driver.exec(`INSERT INTO _migrations (id, name) VALUES (?, ?)`, [
        baseline.id,
        baseline.name,
      ]);
      applied.add(baseline.id);
      appliedRows.set(baseline.id, baseline.name);
    }

    const pending = MIGRATIONS.filter(
      (m) => !isMigrationApplied(m, appliedRows)
    );
    if (pending.length === 0) {
      logger.debug('No pending migrations');
      return;
    }

    for (const m of pending) {
      logger.info(`Applying migration ${m.id} (${m.name})`);
      await applyMigration(driver, m);
    }
    logger.info(`Applied ${pending.length} migration(s)`);
  });
}

/**
 * Verify that the schema is at the expected version. Call after
 * `runMigrations` (which only adds to `_migrations`, never removes).
 * Throws if the DB has a newer schema than the running code expects —
 * the only way that happens is if a newer replica migrated first and an
 * older replica is now booting against it.
 */
export async function assertSchemaUpToDate(driver: DbDriver): Promise<void> {
  const expected = MIGRATIONS.reduce((m, x) => Math.max(m, x.id), 0);
  const applied = await getApplied(driver);
  const current = Math.max(
    0,
    ...[...applied.entries()].map(([id, name]) => {
      // Fork builds may have stored an upstream migration under its
      // historical numeric ID. Compare its stable identity at the current
      // fork-local ID rather than treating that alias as a future schema.
      return MIGRATIONS.find((migration) => migration.name === name)?.id ?? id;
    })
  );
  if (current > expected) {
    throw new Error(
      `Database is at migration ${current} but this build only knows up to ${expected}. ` +
        `Upgrade the application or roll back the database.`
    );
  }
}
