import { createClient, type Client, type InStatement } from '@libsql/client';
import {
  CentralTablesSyncSchema, CustomRecipeSchema, FoodItemSchema, FoodLogEntrySchema,
  PinnedFoodSchema, SyncTombstoneSchema, UserGoalsSchema, WeightLogEntrySchema,
} from './backup';
import type {
  CustomRecipe, FoodItem, FoodLogEntry, PinnedFood,
  SyncTableName, SyncTombstone, UserGoals, WeightLogEntry,
} from '@/types/nutrition';

export type CentralTableName = SyncTableName;
export type ServerDbMode = 'turso-cloud' | 'local-sqlite' | 'vercel-ephemeral';
export const TOMBSTONE_RETENTION_MS = 90 * 86_400_000;
/**
 * Owner id used for data written while no user accounts exist (single-user
 * installs). When the first account registers, rows owned by this id are
 * reassigned to that account (see claimLegacyData).
 */
export const LEGACY_OWNER_ID = '';

const SHORTCUT_SYNC_METADATA_KEY = 'shortcut_last_sync_at';

function shortcutSyncMetadataKey(ownerId: string): string {
  return ownerId === LEGACY_OWNER_ID
    ? SHORTCUT_SYNC_METADATA_KEY
    : `${SHORTCUT_SYNC_METADATA_KEY}:${ownerId}`;
}

export interface ServerDbStatus { configured: boolean; mode: ServerDbMode; label: string; }
export interface ShortcutSyncStatus { connected: boolean; lastSyncedAt: string | null; }
export interface CentralTablesPayload {
  foodLogs: FoodLogEntry[]; foodsCache: FoodItem[]; customRecipes: CustomRecipe[];
  userGoals: UserGoals[]; weightLogs: WeightLogEntry[]; pinnedFoods: PinnedFood[];
  tombstones: SyncTombstone[];
}
export interface CentralTableCounts {
  foodLogs: number; foodsCache: number; customRecipes: number; userGoals: number;
  weightLogs: number; pinnedFoods: number; tombstones?: number;
}
export interface AllCentralTablesResult { tables: CentralTablesPayload; counts: CentralTableCounts; }
export interface TableMutationInput {
  table: CentralTableName; op: 'put' | 'delete' | 'clear';
  values?: unknown[]; keys?: string[]; deletedAt?: number;
}

const SQL_TABLE_MAP: Record<CentralTableName, string> = {
  foodLogs: 'food_logs', foodsCache: 'foods_cache', customRecipes: 'custom_recipes',
  userGoals: 'user_goals', weightLogs: 'weight_logs', pinnedFoods: 'pinned_foods',
};
const DATA_TABLE_NAMES: CentralTableName[] = ['foodLogs', 'foodsCache', 'customRecipes', 'userGoals', 'weightLogs', 'pinnedFoods'];

let cachedClient: Client | null = null;
let cachedConfigKey: string | null = null;
let schemaReadyPromise: Promise<void> | null = null;

function resolveConnectionConfig(): { url: string; authToken?: string; status: ServerDbStatus } {
  const rawUrl = process.env.TURSO_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim() || process.env.DATABASE_AUTH_TOKEN?.trim();
  if (rawUrl) {
    const isLocal = rawUrl.startsWith('file:') || rawUrl === ':memory:';
    return {
      url: rawUrl, authToken: authToken || undefined,
      status: isLocal
        ? { configured: true, mode: 'local-sqlite', label: 'Local SQLite' }
        : { configured: true, mode: 'turso-cloud', label: 'Turso Cloud (libSQL)' },
    };
  }
  if (process.env.NODE_ENV === 'test') {
    return { url: ':memory:', status: { configured: true, mode: 'local-sqlite', label: 'Local SQLite (Test Memory)' } };
  }
  if (process.env.VERCEL === '1') {
    return { url: 'file:/tmp/opencalory.db', status: { configured: false, mode: 'vercel-ephemeral', label: 'Ephemeral (/tmp) — Set TURSO_DATABASE_URL' } };
  }
  return { url: 'file:./opencalory.db', status: { configured: true, mode: 'local-sqlite', label: 'Local SQLite (opencalory.db)' } };
}

export function getLibsqlClient(): Client {
  const config = resolveConnectionConfig();
  const key = `${config.url}|${config.authToken ?? ''}`;
  if (!cachedClient || cachedConfigKey !== key) {
    cachedClient?.close();
    cachedClient = createClient({ url: config.url, authToken: config.authToken });
    cachedConfigKey = key;
    schemaReadyPromise = null;
  }
  return cachedClient;
}

export function resetServerDbForTests(): void {
  cachedClient?.close();
  cachedClient = null;
  cachedConfigKey = null;
  schemaReadyPromise = null;
}

export const getServerDbStatus = (): ServerDbStatus => resolveConnectionConfig().status;

const DATA_TABLE_DDL: Record<string, string> = {
  food_logs: `
    CREATE TABLE IF NOT EXISTS food_logs (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      date TEXT NOT NULL,
      meal_slot TEXT NOT NULL,
      food_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_food_logs_user_date ON food_logs(user_id, date);`,
  foods_cache: `
    CREATE TABLE IF NOT EXISTS foods_cache (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      barcode TEXT,
      source TEXT NOT NULL,
      name TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_foods_cache_user_barcode ON foods_cache(user_id, barcode);`,
  custom_recipes: `
    CREATE TABLE IF NOT EXISTS custom_recipes (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );`,
  user_goals: `
    CREATE TABLE IF NOT EXISTS user_goals (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );`,
  weight_logs: `
    CREATE TABLE IF NOT EXISTS weight_logs (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      date TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_weight_logs_user_date_recorded ON weight_logs(user_id, date DESC, recorded_at DESC, created_at DESC);`,
  pinned_foods: `
    CREATE TABLE IF NOT EXISTS pinned_foods (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      pinned_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (user_id, id)
    );`,
  tombstones: `
    CREATE TABLE IF NOT EXISTS tombstones (
      user_id TEXT NOT NULL DEFAULT '',
      id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      deleted_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_tombstones_user_table_record ON tombstones(user_id, table_name, record_id);
    CREATE INDEX IF NOT EXISTS idx_tombstones_deleted_at ON tombstones(deleted_at);`,
};

/** Per-user data tables (each has a `user_id` column after the migration). */
export const PER_USER_SQL_TABLES = Object.keys(DATA_TABLE_DDL);

/** Indexes of the pre-multi-user schema; dropped from the backup copies. */
const LEGACY_INDEXES = [
  'idx_food_logs_date',
  'idx_foods_cache_barcode',
  'idx_weight_logs_date_recorded',
  'idx_tombstones_table_record',
  'idx_tombstones_deleted_at',
];

export const PRE_MULTI_USER_BACKUP_SUFFIX = '_pre_multiuser_backup';

async function tableColumns(client: Client, table: string): Promise<string[]> {
  const res = await client.execute(`PRAGMA table_info(${table})`);
  return (res.rows as Array<Record<string, unknown>>)
    .map((row) => row.name)
    .filter((name): name is string => typeof name === 'string');
}

/**
 * Tables created before multi-user support have `id TEXT PRIMARY KEY` and no
 * `user_id`. SQLite cannot change a primary key in place, so each such table is
 * renamed to `<table>_pre_multiuser_backup` (kept as an in-database backup) and
 * its rows are copied into the new schema owned by LEGACY_OWNER_ID.
 * Idempotent: tables that already have `user_id` are left alone.
 */
async function migrateLegacyDataTables(client: Client): Promise<string[]> {
  const migrated: string[] = [];
  for (const [table, ddl] of Object.entries(DATA_TABLE_DDL)) {
    const columns = await tableColumns(client, table);
    if (columns.length === 0 || columns.includes('user_id')) continue;

    const backup = `${table}${PRE_MULTI_USER_BACKUP_SUFFIX}`;
    const columnList = columns.join(', ');
    await client.batch(
      [
        `DROP TABLE IF EXISTS ${backup}`,
        `ALTER TABLE ${table} RENAME TO ${backup}`,
        ...LEGACY_INDEXES.map((idx) => `DROP INDEX IF EXISTS ${idx}`),
        ...ddl
          .split(';')
          .map((stmt) => stmt.trim())
          .filter(Boolean),
        `INSERT INTO ${table} (user_id, ${columnList}) SELECT '', ${columnList} FROM ${backup}`,
      ],
      'write'
    );
    migrated.push(table);
  }
  return migrated;
}

async function backupLocalDatabaseFile(client: Client): Promise<string | null> {
  const url = resolveConnectionConfig().url;
  if (!url.startsWith('file:')) return null;
  const path = `${url.slice('file:'.length)}.pre-multiuser-${Date.now()}.bak`;
  await client.execute({ sql: 'VACUUM INTO ?', args: [path] });
  return path;
}

async function needsLegacyMigration(client: Client): Promise<boolean> {
  for (const table of Object.keys(DATA_TABLE_DDL)) {
    const columns = await tableColumns(client, table);
    if (columns.length > 0 && !columns.includes('user_id')) return true;
  }
  return false;
}

export interface SchemaMigrationResult {
  migratedTables: string[];
  backupFile: string | null;
}

async function createSchema(): Promise<SchemaMigrationResult> {
  const client = getLibsqlClient();
  let result: SchemaMigrationResult = { migratedTables: [], backupFile: null };
  if (await needsLegacyMigration(client)) {
    const backupFile = await backupLocalDatabaseFile(client);
    const migratedTables = await migrateLegacyDataTables(client);
    result = { migratedTables, backupFile };
  }
  await client.executeMultiple(`
    ${Object.values(DATA_TABLE_DDL).join('\n')}

    CREATE TABLE IF NOT EXISTS server_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      blocked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
  `);
  return result;
}

let lastMigrationResult: SchemaMigrationResult | null = null;

export async function ensureServerSchema(): Promise<void> {
  getLibsqlClient();
  if (!schemaReadyPromise) {
    schemaReadyPromise = createSchema()
      .then((result) => {
        lastMigrationResult = result;
        if (result.migratedTables.length > 0) {
          console.info(
            `[server-db] migrated ${result.migratedTables.length} tables to multi-user schema` +
              (result.backupFile ? `; backup written to ${result.backupFile}` : '')
          );
        }
      })
      .catch((err) => {
        schemaReadyPromise = null;
        throw err;
      });
  }
  await schemaReadyPromise;
}

/** Result of the schema migration performed by the last ensureServerSchema run. */
export function getLastSchemaMigrationResult(): SchemaMigrationResult | null {
  return lastMigrationResult;
}

/**
 * Reassigns data written in single-user mode to `ownerId`. Called when the
 * first account registers and by the migration script. Idempotent; rows whose
 * id already exists for the owner are left under the legacy owner (not lost).
 */
export async function claimLegacyData(ownerId: string): Promise<void> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  await client.batch(
    [
      ...Object.keys(DATA_TABLE_DDL).map((table) => ({
        sql: `UPDATE OR IGNORE ${table} SET user_id = ? WHERE user_id = ''`,
        args: [ownerId],
      })),
      {
        sql: `UPDATE OR IGNORE server_metadata SET key = ? WHERE key = ?`,
        args: [shortcutSyncMetadataKey(ownerId), SHORTCUT_SYNC_METADATA_KEY],
      },
    ],
    'write'
  );
}

/** Deletes every row owned by `ownerId` (used when an admin deletes a user). */
export async function deleteOwnerData(ownerId: string): Promise<void> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  await client.batch(
    [
      ...Object.keys(DATA_TABLE_DDL).map((table) => ({
        sql: `DELETE FROM ${table} WHERE user_id = ?`,
        args: [ownerId],
      })),
      {
        sql: 'DELETE FROM server_metadata WHERE key = ?',
        args: [shortcutSyncMetadataKey(ownerId)],
      },
    ],
    'write'
  );
}

const getRecordTimestamp = (item: { updatedAt?: number; createdAt?: number; pinnedAt?: number }): number =>
  Math.max(item.updatedAt ?? 0, item.createdAt ?? 0, item.pinnedAt ?? 0);

function buildPreparedPut(ownerId: string, table: CentralTableName, rawItem: unknown): { id: string; stmt: InStatement } {
  switch (table) {
    case 'foodLogs': {
      const i = FoodLogEntrySchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO food_logs (user_id, id, date, meal_slot, food_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)', args: [ownerId, i.id, i.date, i.mealSlot ?? 'log', i.foodId, i.createdAt, JSON.stringify(i)] } };
    }
    case 'foodsCache': {
      const i = FoodItemSchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO foods_cache (user_id, id, barcode, source, name, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)', args: [ownerId, i.id, i.barcode ?? null, i.source, i.name, i.updatedAt, JSON.stringify(i)] } };
    }
    case 'customRecipes': {
      const i = CustomRecipeSchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO custom_recipes (user_id, id, name, created_at, data) VALUES (?, ?, ?, ?, ?)', args: [ownerId, i.id, i.name, i.createdAt, JSON.stringify(i)] } };
    }
    case 'userGoals': {
      const i = UserGoalsSchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO user_goals (user_id, id, updated_at, data) VALUES (?, ?, ?, ?)', args: [ownerId, i.id, i.updatedAt, JSON.stringify(i)] } };
    }
    case 'weightLogs': {
      const i = WeightLogEntrySchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO weight_logs (user_id, id, date, recorded_at, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)', args: [ownerId, i.id, i.date, i.recordedAt, i.createdAt, i.updatedAt, JSON.stringify(i)] } };
    }
    case 'pinnedFoods': {
      const i = PinnedFoodSchema.parse(rawItem);
      return { id: i.id, stmt: { sql: 'INSERT OR REPLACE INTO pinned_foods (user_id, id, kind, ref_id, pinned_at, data) VALUES (?, ?, ?, ?, ?, ?)', args: [ownerId, i.id, i.kind, i.refId, i.pinnedAt, JSON.stringify(i)] } };
    }
  }
}

const buildTombstoneUpsertStatement = (ownerId: string, t: SyncTombstone): InStatement => ({
  sql: 'INSERT INTO tombstones (user_id, id, table_name, record_id, deleted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, id) DO UPDATE SET deleted_at = MAX(tombstones.deleted_at, excluded.deleted_at)',
  args: [ownerId, `${t.tableName}:${t.recordId}`, t.tableName, t.recordId, t.deletedAt],
});

function parseJsonRows<T>(rows: Array<Record<string, unknown>>, schema: { parse: (v: unknown) => T }): T[] {
  const out: T[] = [];
  for (const row of rows) if (typeof row.data === 'string') out.push(schema.parse(JSON.parse(row.data)));
  return out;
}

function collectTombstones(target: Map<string, SyncTombstone>, list: SyncTombstone[], cutoff: number): void {
  for (const t of list) {
    if (t.deletedAt < cutoff) continue;
    const key = `${t.tableName}:${t.recordId}`;
    const prev = target.get(key);
    if (!prev || t.deletedAt > prev.deletedAt) target.set(key, { ...t, id: key });
  }
}

export async function getAllCentralTables(ownerId: string): Promise<AllCentralTablesResult> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;
  const [foodLogsRes, foodsCacheRes, customRecipesRes, userGoalsRes, weightLogsRes, pinnedFoodsRes, tombstonesRes] =
    await Promise.all([
      client.execute({ sql: 'SELECT data FROM food_logs WHERE user_id = ? ORDER BY created_at ASC', args: [ownerId] }),
      client.execute({ sql: 'SELECT data FROM foods_cache WHERE user_id = ? ORDER BY updated_at DESC', args: [ownerId] }),
      client.execute({ sql: 'SELECT data FROM custom_recipes WHERE user_id = ? ORDER BY created_at ASC', args: [ownerId] }),
      client.execute({ sql: 'SELECT data FROM user_goals WHERE user_id = ? ORDER BY updated_at DESC', args: [ownerId] }),
      client.execute({ sql: 'SELECT data FROM weight_logs WHERE user_id = ? ORDER BY date DESC, recorded_at DESC, created_at DESC', args: [ownerId] }),
      client.execute({ sql: 'SELECT data FROM pinned_foods WHERE user_id = ? ORDER BY pinned_at DESC', args: [ownerId] }),
      client.execute({ sql: 'SELECT id, table_name, record_id, deleted_at FROM tombstones WHERE user_id = ? AND deleted_at >= ? ORDER BY deleted_at DESC', args: [ownerId, cutoff] }),
    ]);

  const foodLogs = parseJsonRows(foodLogsRes.rows as Array<Record<string, unknown>>, FoodLogEntrySchema) as FoodLogEntry[];
  const foodsCache = parseJsonRows(foodsCacheRes.rows as Array<Record<string, unknown>>, FoodItemSchema) as FoodItem[];
  const customRecipes = parseJsonRows(customRecipesRes.rows as Array<Record<string, unknown>>, CustomRecipeSchema) as CustomRecipe[];
  const userGoals = parseJsonRows(userGoalsRes.rows as Array<Record<string, unknown>>, UserGoalsSchema) as UserGoals[];
  const weightLogs = parseJsonRows(weightLogsRes.rows as Array<Record<string, unknown>>, WeightLogEntrySchema) as WeightLogEntry[];
  const pinnedFoods = parseJsonRows(pinnedFoodsRes.rows as Array<Record<string, unknown>>, PinnedFoodSchema) as PinnedFood[];
  const tombstones: SyncTombstone[] = [];
  for (const r of tombstonesRes.rows as Array<Record<string, unknown>>) {
    if (typeof r.id === 'string' && typeof r.table_name === 'string' && typeof r.record_id === 'string') {
      tombstones.push(SyncTombstoneSchema.parse({ id: r.id, tableName: r.table_name, recordId: r.record_id, deletedAt: Number(r.deleted_at) }));
    }
  }
  return {
    tables: { foodLogs, foodsCache, customRecipes, userGoals, weightLogs, pinnedFoods, tombstones },
    counts: { foodLogs: foodLogs.length, foodsCache: foodsCache.length, customRecipes: customRecipes.length, userGoals: userGoals.length, weightLogs: weightLogs.length, pinnedFoods: pinnedFoods.length, tombstones: tombstones.length },
  };
}

export async function getWeightLogById(ownerId: string, id: string): Promise<WeightLogEntry | null> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({ sql: 'SELECT data FROM weight_logs WHERE user_id = ? AND id = ? LIMIT 1', args: [ownerId, id] });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row && typeof row.data === 'string' ? WeightLogEntrySchema.parse(JSON.parse(row.data)) : null;
}

export async function getLatestWeightLog(
  ownerId: string,
  date?: string,
  options?: { excludeSources?: Array<WeightLogEntry['source']> }
): Promise<WeightLogEntry | null> {
  await ensureServerSchema();
  const excludeList = options?.excludeSources?.length ? Array.from(new Set(options.excludeSources)) : [];
  const excludeSet = excludeList.length > 0 ? new Set(excludeList) : null;
  const where: string[] = ['user_id = ?'];
  const args: string[] = [ownerId];
  if (date) { where.push('date = ?'); args.push(date); }
  if (excludeList.length > 0) {
    where.push(`(json_extract(data, '$.source') IS NULL OR json_extract(data, '$.source') NOT IN (${excludeList.map(() => '?').join(', ')}))`);
    args.push(...excludeList);
  }
  const whereSql = ` WHERE ${where.join(' AND ')}`;
  const orderSql = date ? 'ORDER BY recorded_at DESC, created_at DESC' : 'ORDER BY date DESC, recorded_at DESC, created_at DESC';
  const res = await getLibsqlClient().execute({ sql: `SELECT data FROM weight_logs${whereSql} ${orderSql} LIMIT 1`, args });
  for (const r of res.rows as Array<Record<string, unknown>>) {
    if (typeof r.data !== 'string') continue;
    const entry = WeightLogEntrySchema.parse(JSON.parse(r.data));
    if (!excludeSet?.has(entry.source)) return entry;
  }
  return null;
}

export async function recordShortcutSyncTimestamp(ownerId: string, isoTimestamp = new Date().toISOString()): Promise<void> {
  await ensureServerSchema();
  await getLibsqlClient().execute({
    sql: 'INSERT INTO server_metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    args: [shortcutSyncMetadataKey(ownerId), isoTimestamp, Date.now()],
  });
}

export async function getShortcutSyncStatus(ownerId: string): Promise<ShortcutSyncStatus> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({ sql: 'SELECT value FROM server_metadata WHERE key = ? LIMIT 1', args: [shortcutSyncMetadataKey(ownerId)] });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  const lastSyncedAt = row && typeof row.value === 'string' && row.value.trim() ? row.value.trim() : null;
  return { connected: lastSyncedAt !== null, lastSyncedAt };
}

export async function applyTableMutation(ownerId: string, input: TableMutationInput): Promise<void> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const sqlTable = SQL_TABLE_MAP[input.table];
  if (!sqlTable) throw new Error(`Unsupported table: ${String(input.table)}`);

  if (input.op === 'clear') {
    await client.batch([{ sql: `DELETE FROM ${sqlTable} WHERE user_id = ?`, args: [ownerId] }, { sql: 'DELETE FROM tombstones WHERE user_id = ? AND table_name = ?', args: [ownerId, input.table] }], 'write');
    return;
  }
  if (input.op === 'delete') {
    const keys = (input.keys ?? []).filter((k) => typeof k === 'string' && k.length > 0);
    if (keys.length === 0) return;
    const deletedAt = typeof input.deletedAt === 'number' && Number.isFinite(input.deletedAt) ? input.deletedAt : Date.now();
    const stmts: InStatement[] = [];
    for (const key of keys) {
      stmts.push({ sql: `DELETE FROM ${sqlTable} WHERE user_id = ? AND id = ?`, args: [ownerId, key] });
      stmts.push(buildTombstoneUpsertStatement(ownerId, { id: `${input.table}:${key}`, tableName: input.table, recordId: key, deletedAt }));
    }
    await client.batch(stmts, 'write');
    return;
  }
  if (input.op === 'put') {
    const values = input.values ?? [];
    if (values.length === 0) return;
    const existingGoals = new Map<string, number>();
    if (input.table === 'userGoals') {
      const res = await client.execute({ sql: 'SELECT id, updated_at FROM user_goals WHERE user_id = ?', args: [ownerId] });
      for (const r of res.rows as Array<Record<string, unknown>>) {
        if (typeof r.id === 'string') existingGoals.set(r.id, Number(r.updated_at ?? 0));
      }
    }
    const stmts: InStatement[] = [];
    for (const raw of values) {
      if (input.table === 'userGoals') {
        const g = UserGoalsSchema.parse(raw);
        const prevTs = existingGoals.get(g.id);
        if (prevTs !== undefined && prevTs > g.updatedAt && g.updatedAt === 0) continue;
        const p = buildPreparedPut(ownerId, 'userGoals', g);
        stmts.push(p.stmt, { sql: 'DELETE FROM tombstones WHERE user_id = ? AND id = ?', args: [ownerId, `userGoals:${p.id}`] });
      } else {
        const p = buildPreparedPut(ownerId, input.table, raw);
        stmts.push(p.stmt, { sql: 'DELETE FROM tombstones WHERE user_id = ? AND id = ?', args: [ownerId, `${input.table}:${p.id}`] });
      }
    }
    if (stmts.length > 0) await client.batch(stmts, 'write');
    return;
  }
  throw new Error(`Unsupported operation: ${String(input.op)}`);
}

export async function syncCentralTables(ownerId: string, incomingTables: unknown, mode: 'merge' | 'replace'): Promise<AllCentralTablesResult> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const tables = CentralTablesSyncSchema.parse(incomingTables ?? {});
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;
  const stmts: InStatement[] = [];

  if (mode === 'replace') {
    stmts.push(...PER_USER_SQL_TABLES.map((t) => ({ sql: `DELETE FROM ${t} WHERE user_id = ?`, args: [ownerId] })));
    for (const t of DATA_TABLE_NAMES) for (const item of tables[t]) stmts.push(buildPreparedPut(ownerId, t, item).stmt);
    const active = new Map<string, SyncTombstone>();
    collectTombstones(active, tables.tombstones, cutoff);
    for (const tomb of active.values()) stmts.push(buildTombstoneUpsertStatement(ownerId, tomb));
  } else {
    const existing = await getAllCentralTables(ownerId);
    const mergedTombstones = new Map<string, SyncTombstone>();
    collectTombstones(mergedTombstones, existing.tables.tombstones, cutoff);
    collectTombstones(mergedTombstones, tables.tombstones, cutoff);

    const survivingUpdatedAt = { userGoals: new Map<string, number>(), weightLogs: new Map<string, number>(), foodsCache: new Map<string, number>() };
    for (const t of DATA_TABLE_NAMES) {
      for (const row of existing.tables[t]) {
        const key = `${t}:${row.id}`;
        const tomb = mergedTombstones.get(key);
        const ts = getRecordTimestamp(row);
        if (tomb && ts < tomb.deletedAt) { stmts.push({ sql: `DELETE FROM ${SQL_TABLE_MAP[t]} WHERE user_id = ? AND id = ?`, args: [ownerId, row.id] }); continue; }
        if (tomb && ts >= tomb.deletedAt) mergedTombstones.delete(key);
        if (t === 'userGoals' || t === 'weightLogs' || t === 'foodsCache') survivingUpdatedAt[t].set(row.id, (row as { updatedAt: number }).updatedAt);
      }
    }
    for (const t of DATA_TABLE_NAMES) {
      for (const row of tables[t]) {
        const key = `${t}:${row.id}`;
        const tomb = mergedTombstones.get(key);
        const ts = getRecordTimestamp(row);
        if (tomb && ts < tomb.deletedAt) continue;
        if (tomb && ts >= tomb.deletedAt) mergedTombstones.delete(key);
        if (t === 'userGoals' || t === 'weightLogs' || t === 'foodsCache') {
          const prev = survivingUpdatedAt[t].get(row.id);
          const inc = (row as { updatedAt: number }).updatedAt;
          if (prev !== undefined && (t === 'userGoals' ? inc <= prev : inc < prev)) continue;
          survivingUpdatedAt[t].set(row.id, inc);
        }
        stmts.push(buildPreparedPut(ownerId, t, row).stmt);
      }
    }
    stmts.push({ sql: 'DELETE FROM tombstones WHERE user_id = ?', args: [ownerId] });
    for (const tomb of mergedTombstones.values()) stmts.push(buildTombstoneUpsertStatement(ownerId, tomb));
  }

  if (stmts.length > 0) await client.batch(stmts, 'write');
  return getAllCentralTables(ownerId);
}
