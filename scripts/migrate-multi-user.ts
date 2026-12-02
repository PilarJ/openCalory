/**
 * Migrates a single-user server database to the multi-user schema ahead of
 * time (the app also does it on first start). Safe to run repeatedly:
 * - a file database is copied to `<db>.pre-multiuser-<ts>.bak` before any change,
 * - legacy tables are kept as `<table>_pre_multiuser_backup`,
 * - already migrated tables are left alone.
 *
 * Usage: DATABASE_URL=file:./opencalory.db npm run db:migrate-multi-user
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PER_USER_SQL_TABLES,
  ensureServerSchema,
  getLastSchemaMigrationResult,
  getLibsqlClient,
  type SchemaMigrationResult,
} from '@/lib/db/server-db';

export interface MultiUserMigrationReport extends SchemaMigrationResult {
  /** Rows per data table after the migration (all owners). */
  rowCounts: Record<string, number>;
}

export async function migrateMultiUser(): Promise<MultiUserMigrationReport> {
  await ensureServerSchema();
  const result = getLastSchemaMigrationResult() ?? { migratedTables: [], backupFile: null };
  const client = getLibsqlClient();
  const rowCounts: Record<string, number> = {};
  for (const table of PER_USER_SQL_TABLES) {
    const res = await client.execute(`SELECT COUNT(*) AS n FROM ${table}`);
    rowCounts[table] = Number(res.rows[0]?.n ?? 0);
  }
  return { ...result, rowCounts };
}

const isDirectCliRun =
  process.argv[1] != null &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCliRun) {
  migrateMultiUser()
    .then((report) => {
      if (report.migratedTables.length === 0) {
        console.log('[db:migrate-multi-user] Already on the multi-user schema; nothing to do.');
      } else {
        console.log(`[db:migrate-multi-user] Migrated: ${report.migratedTables.join(', ')}`);
        console.log(`[db:migrate-multi-user] Backup: ${report.backupFile ?? 'in-database *_pre_multiuser_backup tables'}`);
      }
      console.log('[db:migrate-multi-user] Rows per table:', report.rowCounts);
      getLibsqlClient().close();
    })
    .catch((err) => {
      console.error('[db:migrate-multi-user] Migration failed:', err);
      process.exit(1);
    });
}
