import { createClient, type Client, type InStatement } from '@libsql/client';
import {
  CentralTablesSyncSchema,
  CustomRecipeSchema,
  FoodItemSchema,
  FoodLogEntrySchema,
  PinnedFoodSchema,
  SyncTombstoneSchema,
  UserGoalsSchema,
  WeightLogEntrySchema,
} from './backup';
import type {
  CustomRecipe,
  FoodItem,
  FoodLogEntry,
  PinnedFood,
  SyncTableName,
  SyncTombstone,
  UserGoals,
  WeightLogEntry,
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

export interface ServerDbStatus {
  configured: boolean;
  mode: ServerDbMode;
  label: string;
}

export interface ShortcutSyncStatus {
  connected: boolean;
  lastSyncedAt: string | null;
}

const SHORTCUT_SYNC_METADATA_KEY = 'shortcut_last_sync_at';

function shortcutSyncMetadataKey(ownerId: string): string {
  return ownerId === LEGACY_OWNER_ID
    ? SHORTCUT_SYNC_METADATA_KEY
    : `${SHORTCUT_SYNC_METADATA_KEY}:${ownerId}`;
}

export interface CentralTablesPayload {
  foodLogs: FoodLogEntry[];
  foodsCache: FoodItem[];
  customRecipes: CustomRecipe[];
  userGoals: UserGoals[];
  weightLogs: WeightLogEntry[];
  pinnedFoods: PinnedFood[];
  tombstones: SyncTombstone[];
}

export interface CentralTableCounts {
  foodLogs: number;
  foodsCache: number;
  customRecipes: number;
  userGoals: number;
  weightLogs: number;
  pinnedFoods: number;
  tombstones?: number;
}

export interface AllCentralTablesResult {
  tables: CentralTablesPayload;
  counts: CentralTableCounts;
}

export interface TableMutationInput {
  table: CentralTableName;
  op: 'put' | 'delete' | 'clear';
  values?: unknown[];
  keys?: string[];
  deletedAt?: number;
}

const SQL_TABLE_MAP: Record<CentralTableName, string> = {
  foodLogs: 'food_logs',
  foodsCache: 'foods_cache',
  customRecipes: 'custom_recipes',
  userGoals: 'user_goals',
  weightLogs: 'weight_logs',
  pinnedFoods: 'pinned_foods',
};

const DATA_TABLE_NAMES: CentralTableName[] = [
  'foodLogs',
  'foodsCache',
  'customRecipes',
  'userGoals',
  'weightLogs',
  'pinnedFoods',
];

let cachedClient: Client | null = null;
let cachedConfigKey: string | null = null;
let schemaReadyPromise: Promise<void> | null = null;

function resolveConnectionConfig(): {
  url: string;
  authToken?: string;
  status: ServerDbStatus;
} {
  const rawUrl =
    process.env.TURSO_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  const authToken =
    process.env.TURSO_AUTH_TOKEN?.trim() || process.env.DATABASE_AUTH_TOKEN?.trim();

  if (rawUrl) {
    const isLocal = rawUrl.startsWith('file:') || rawUrl === ':memory:';
    return {
      url: rawUrl,
      authToken: authToken || undefined,
      status: isLocal
        ? {
            configured: true,
            mode: 'local-sqlite',
            label: 'Local SQLite',
          }
        : {
            configured: true,
            mode: 'turso-cloud',
            label: 'Turso Cloud (libSQL)',
          },
    };
  }

  if (process.env.NODE_ENV === 'test') {
    return {
      url: ':memory:',
      status: {
        configured: true,
        mode: 'local-sqlite',
        label: 'Local SQLite (Test Memory)',
      },
    };
  }

  if (process.env.VERCEL === '1') {
    return {
      url: 'file:/tmp/opencalory.db',
      status: {
        configured: false,
        mode: 'vercel-ephemeral',
        label: 'Ephemeral (/tmp) — Set TURSO_DATABASE_URL',
      },
    };
  }

  return {
    url: 'file:./opencalory.db',
    status: {
      configured: true,
      mode: 'local-sqlite',
      label: 'Local SQLite (opencalory.db)',
    },
  };
}

export function getLibsqlClient(): Client {
  const config = resolveConnectionConfig();
  const configKey = `${config.url}|${config.authToken ?? ''}`;

  if (!cachedClient || cachedConfigKey !== configKey) {
    if (cachedClient) {
      cachedClient.close();
    }
    cachedClient = createClient({
      url: config.url,
      authToken: config.authToken,
    });
    cachedConfigKey = configKey;
    schemaReadyPromise = null;
  }

  return cachedClient;
}

export function resetServerDbForTests(): void {
  if (cachedClient) {
    cachedClient.close();
  }
  cachedClient = null;
  cachedConfigKey = null;
  schemaReadyPromise = null;
}

export function getServerDbStatus(): ServerDbStatus {
  return resolveConnectionConfig().status;
}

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

    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_user ON oauth_tokens(user_id);

    CREATE TABLE IF NOT EXISTS mcp_write_log (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      client TEXT NOT NULL,
      tool TEXT NOT NULL,
      detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_write_log_user ON mcp_write_log(user_id, at);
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

function getRecordTimestamp(item: {
  updatedAt?: number;
  createdAt?: number;
  pinnedAt?: number;
}): number {
  return Math.max(item.updatedAt ?? 0, item.createdAt ?? 0, item.pinnedAt ?? 0);
}

function activeRevert(item: {
  updatedAt?: number;
  revert?: FoodLogEntry['revert'];
}): FoodLogEntry['revert'] {
  return item.revert && item.revert.at === item.updatedAt ? item.revert : undefined;
}

function buildPreparedPut(
  ownerId: string,
  table: CentralTableName,
  rawItem: unknown
): { id: string; stmt: InStatement } {
  switch (table) {
    case 'foodLogs': {
      const item = FoodLogEntrySchema.parse(rawItem);
      const args = [
        ownerId,
        item.id,
        item.date,
        item.mealSlot ?? 'log',
        item.foodId,
        item.createdAt,
        JSON.stringify(item),
      ];
      const revert = activeRevert(item);
      if (!revert) {
        return {
          id: item.id,
          stmt: {
            sql: `INSERT OR REPLACE INTO food_logs (user_id, id, date, meal_slot, food_id, created_at, data)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args,
          },
        };
      }
      // Undo: write nothing if the entry was edited or deleted after the version being undone.
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO food_logs (user_id, id, date, meal_slot, food_id, created_at, data)
                SELECT ?, ?, ?, ?, ?, ?, ?
                WHERE NOT EXISTS (
                  SELECT 1 FROM food_logs WHERE user_id = ? AND id = ?
                    AND MAX(COALESCE(json_extract(data, '$.updatedAt'), 0), created_at) > ?
                    AND MAX(COALESCE(json_extract(data, '$.updatedAt'), 0), created_at) NOT IN (?, ?)
                ) AND NOT EXISTS (
                  SELECT 1 FROM tombstones WHERE user_id = ? AND id = ? AND deleted_at > ?
                )`,
          args: [
            ...args,
            ownerId,
            item.id,
            revert.base,
            revert.from,
            revert.at,
            ownerId,
            `foodLogs:${item.id}`,
            revert.base,
          ],
        },
      };
    }
    case 'foodsCache': {
      const item = FoodItemSchema.parse(rawItem);
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO foods_cache (user_id, id, barcode, source, name, updated_at, data)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ownerId,
            item.id,
            item.barcode ?? null,
            item.source,
            item.name,
            item.updatedAt,
            JSON.stringify(item),
          ],
        },
      };
    }
    case 'customRecipes': {
      const item = CustomRecipeSchema.parse(rawItem);
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO custom_recipes (user_id, id, name, created_at, data)
                VALUES (?, ?, ?, ?, ?)`,
          args: [
            ownerId,item.id, item.name, item.createdAt, JSON.stringify(item)],
        },
      };
    }
    case 'userGoals': {
      const item = UserGoalsSchema.parse(rawItem);
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO user_goals (user_id, id, updated_at, data)
                VALUES (?, ?, ?, ?)`,
          args: [
            ownerId,item.id, item.updatedAt, JSON.stringify(item)],
        },
      };
    }
    case 'weightLogs': {
      const item = WeightLogEntrySchema.parse(rawItem);
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO weight_logs (user_id, id, date, recorded_at, created_at, updated_at, data)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ownerId,
            item.id,
            item.date,
            item.recordedAt,
            item.createdAt,
            item.updatedAt,
            JSON.stringify(item),
          ],
        },
      };
    }
    case 'pinnedFoods': {
      const item = PinnedFoodSchema.parse(rawItem);
      return {
        id: item.id,
        stmt: {
          sql: `INSERT OR REPLACE INTO pinned_foods (user_id, id, kind, ref_id, pinned_at, data)
                VALUES (?, ?, ?, ?, ?, ?)`,
          args: [
            ownerId,item.id, item.kind, item.refId, item.pinnedAt, JSON.stringify(item)],
        },
      };
    }
  }
}

function buildTombstoneUpsertStatement(
  ownerId: string,
  tombstone: SyncTombstone
): InStatement {
  const normalizedId = `${tombstone.tableName}:${tombstone.recordId}`;
  return {
    sql: `INSERT INTO tombstones (user_id, id, table_name, record_id, deleted_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, id) DO UPDATE SET
            deleted_at = MAX(tombstones.deleted_at, excluded.deleted_at)`,
    args: [
      ownerId,
      normalizedId,
      tombstone.tableName,
      tombstone.recordId,
      tombstone.deletedAt,
    ],
  };
}

function parseJsonRows<T>(
  rows: Array<Record<string, unknown>>,
  schema: { parse: (v: unknown) => T }
): T[] {
  const results: T[] = [];
  for (const row of rows) {
    const rawData = row.data;
    if (typeof rawData !== 'string') continue;
    const parsedJson = JSON.parse(rawData);
    results.push(schema.parse(parsedJson));
  }
  return results;
}

export async function getAllCentralTables(
  ownerId: string,
  executor?: Pick<Client, 'execute'>
): Promise<AllCentralTablesResult> {
  await ensureServerSchema();
  const client = executor ?? getLibsqlClient();
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;

  const [
    foodLogsRes,
    foodsCacheRes,
    customRecipesRes,
    userGoalsRes,
    weightLogsRes,
    pinnedFoodsRes,
    tombstonesRes,
  ] = await Promise.all([
    client.execute({
      sql: 'SELECT data FROM food_logs WHERE user_id = ? ORDER BY created_at ASC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT data FROM foods_cache WHERE user_id = ? ORDER BY updated_at DESC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT data FROM custom_recipes WHERE user_id = ? ORDER BY created_at ASC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT data FROM user_goals WHERE user_id = ? ORDER BY updated_at DESC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT data FROM weight_logs WHERE user_id = ? ORDER BY date DESC, recorded_at DESC, created_at DESC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT data FROM pinned_foods WHERE user_id = ? ORDER BY pinned_at DESC',
      args: [ownerId],
    }),
    client.execute({
      sql: 'SELECT id, table_name, record_id, deleted_at FROM tombstones WHERE user_id = ? AND deleted_at >= ? ORDER BY deleted_at DESC',
      args: [ownerId, cutoff],
    }),
  ]);

  const foodLogs = parseJsonRows(
    foodLogsRes.rows as Array<Record<string, unknown>>,
    FoodLogEntrySchema
  ) as FoodLogEntry[];
  const foodsCache = parseJsonRows(
    foodsCacheRes.rows as Array<Record<string, unknown>>,
    FoodItemSchema
  ) as FoodItem[];
  const customRecipes = parseJsonRows(
    customRecipesRes.rows as Array<Record<string, unknown>>,
    CustomRecipeSchema
  ) as CustomRecipe[];
  const userGoals = parseJsonRows(
    userGoalsRes.rows as Array<Record<string, unknown>>,
    UserGoalsSchema
  ) as UserGoals[];
  const weightLogs = parseJsonRows(
    weightLogsRes.rows as Array<Record<string, unknown>>,
    WeightLogEntrySchema
  ) as WeightLogEntry[];
  const pinnedFoods = parseJsonRows(
    pinnedFoodsRes.rows as Array<Record<string, unknown>>,
    PinnedFoodSchema
  ) as PinnedFood[];

  const tombstones: SyncTombstone[] = [];
  for (const row of tombstonesRes.rows as Array<Record<string, unknown>>) {
    if (
      typeof row.id === 'string' &&
      typeof row.table_name === 'string' &&
      typeof row.record_id === 'string'
    ) {
      tombstones.push(
        SyncTombstoneSchema.parse({
          id: row.id,
          tableName: row.table_name,
          recordId: row.record_id,
          deletedAt: Number(row.deleted_at),
        })
      );
    }
  }

  return {
    tables: {
      foodLogs,
      foodsCache,
      customRecipes,
      userGoals,
      weightLogs,
      pinnedFoods,
      tombstones,
    },
    counts: {
      foodLogs: foodLogs.length,
      foodsCache: foodsCache.length,
      customRecipes: customRecipes.length,
      userGoals: userGoals.length,
      weightLogs: weightLogs.length,
      pinnedFoods: pinnedFoods.length,
      tombstones: tombstones.length,
    },
  };
}

export async function getWeightLogById(
  ownerId: string,
  id: string
): Promise<WeightLogEntry | null> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const res = await client.execute({
    sql: 'SELECT data FROM weight_logs WHERE user_id = ? AND id = ? LIMIT 1',
    args: [ownerId, id],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row || typeof row.data !== 'string') {
    return null;
  }
  return WeightLogEntrySchema.parse(JSON.parse(row.data));
}

export async function getLatestWeightLog(
  ownerId: string,
  date?: string,
  options?: { excludeSources?: Array<WeightLogEntry['source']> }
): Promise<WeightLogEntry | null> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const excludeList =
    options?.excludeSources && options.excludeSources.length > 0
      ? Array.from(new Set(options.excludeSources))
      : [];
  const excludeSet = excludeList.length > 0 ? new Set(excludeList) : null;

  const whereClauses: string[] = ['user_id = ?'];
  const args: Array<string> = [ownerId];
  if (date) {
    whereClauses.push('date = ?');
    args.push(date);
  }
  if (excludeList.length > 0) {
    const placeholders = excludeList.map(() => '?').join(', ');
    whereClauses.push(
      `(json_extract(data, '$.source') IS NULL OR json_extract(data, '$.source') NOT IN (${placeholders}))`
    );
    args.push(...excludeList);
  }

  const whereSql = ` WHERE ${whereClauses.join(' AND ')}`;
  const orderSql = date
    ? 'ORDER BY recorded_at DESC, created_at DESC'
    : 'ORDER BY date DESC, recorded_at DESC, created_at DESC';
  const res = await client.execute({
    sql: `SELECT data FROM weight_logs${whereSql} ${orderSql} LIMIT 1`,
    args,
  });

  for (const rawRow of res.rows as Array<Record<string, unknown>>) {
    if (typeof rawRow.data !== 'string') continue;
    const entry = WeightLogEntrySchema.parse(JSON.parse(rawRow.data));
    if (excludeSet && excludeSet.has(entry.source)) {
      continue;
    }
    return entry;
  }
  return null;
}

export async function recordShortcutSyncTimestamp(
  ownerId: string,
  isoTimestamp: string = new Date().toISOString()
): Promise<void> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  await client.execute({
    sql: `INSERT INTO server_metadata (key, value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at`,
    args: [shortcutSyncMetadataKey(ownerId), isoTimestamp, Date.now()],
  });
}

export async function getShortcutSyncStatus(
  ownerId: string
): Promise<ShortcutSyncStatus> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const res = await client.execute({
    sql: 'SELECT value FROM server_metadata WHERE key = ? LIMIT 1',
    args: [shortcutSyncMetadataKey(ownerId)],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  const lastSyncedAt =
    row && typeof row.value === 'string' && row.value.trim().length > 0
      ? row.value.trim()
      : null;
  return {
    connected: lastSyncedAt !== null,
    lastSyncedAt,
  };
}

/**
 * `extraStatements` (e.g. an audit row) run in the same atomic batch as the mutation,
 * so either both commit or neither does.
 */
export async function applyTableMutation(
  ownerId: string,
  input: TableMutationInput,
  extraStatements: InStatement[] = []
): Promise<void> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const sqlTable = SQL_TABLE_MAP[input.table];

  if (!sqlTable) {
    throw new Error(`Unsupported table: ${String(input.table)}`);
  }

  if (input.op === 'clear') {
    await client.batch(
      [
        { sql: `DELETE FROM ${sqlTable} WHERE user_id = ?`, args: [ownerId] },
        {
          sql: 'DELETE FROM tombstones WHERE user_id = ? AND table_name = ?',
          args: [ownerId, input.table],
        },
      ],
      'write'
    );
    return;
  }

  if (input.op === 'delete') {
    const keys = (input.keys ?? []).filter(
      (k) => typeof k === 'string' && k.length > 0
    );
    if (keys.length === 0) return;

    const deletedAt =
      typeof input.deletedAt === 'number' && Number.isFinite(input.deletedAt)
        ? input.deletedAt
        : Date.now();

    const stmts: InStatement[] = [];
    for (const key of keys) {
      stmts.push({
        sql: `DELETE FROM ${sqlTable} WHERE user_id = ? AND id = ?`,
        args: [ownerId, key],
      });
      stmts.push(
        buildTombstoneUpsertStatement(ownerId, {
          id: `${input.table}:${key}`,
          tableName: input.table,
          recordId: key,
          deletedAt,
        })
      );
    }
    await client.batch([...stmts, ...extraStatements], 'write');
    return;
  }

  if (input.op === 'put') {
    const values = input.values ?? [];
    if (values.length === 0) return;

    const stmts: InStatement[] = [];

    if (input.table === 'userGoals') {
      const existingRes = await client.execute({
        sql: 'SELECT id, updated_at FROM user_goals WHERE user_id = ?',
        args: [ownerId],
      });
      const existingMap = new Map<string, number>();
      for (const row of existingRes.rows as Array<Record<string, unknown>>) {
        if (typeof row.id === 'string') {
          existingMap.set(row.id, Number(row.updated_at ?? 0));
        }
      }

      for (const rawItem of values) {
        const parsedGoal = UserGoalsSchema.parse(rawItem);
        const existingUpdatedAt = existingMap.get(parsedGoal.id);
        if (
          existingUpdatedAt !== undefined &&
          existingUpdatedAt > parsedGoal.updatedAt &&
          parsedGoal.updatedAt === 0
        ) {
          continue;
        }
        const prepared = buildPreparedPut(ownerId, 'userGoals', parsedGoal);
        stmts.push(prepared.stmt);
        stmts.push({
          sql: 'DELETE FROM tombstones WHERE user_id = ? AND id = ?',
          args: [ownerId, `userGoals:${prepared.id}`],
        });
      }
    } else {
      for (const rawItem of values) {
        const prepared = buildPreparedPut(ownerId, input.table, rawItem);
        stmts.push(prepared.stmt);
        // A rejected Undo of a deleted food log must leave the tombstone in place.
        stmts.push(
          input.table === 'foodLogs'
            ? {
                sql: `DELETE FROM tombstones WHERE user_id = ? AND id = ?
                      AND EXISTS (SELECT 1 FROM food_logs WHERE user_id = ? AND id = ?)`,
                args: [ownerId, `foodLogs:${prepared.id}`, ownerId, prepared.id],
              }
            : {
                sql: 'DELETE FROM tombstones WHERE user_id = ? AND id = ?',
                args: [ownerId, `${input.table}:${prepared.id}`],
              }
        );
      }
    }

    if (stmts.length > 0) {
      await client.batch([...stmts, ...extraStatements], 'write');
    }
    return;
  }

  throw new Error(`Unsupported operation: ${String(input.op)}`);
}

/**
 * Replaces a food log row only if it still holds `expectedData` (compare-and-set), in one
 * transaction with `extraStatements`. Returns false, changing nothing, when the row was
 * deleted or edited meanwhile; never recreates a deleted row or clears its tombstone.
 */
export async function updateFoodLogIfUnchanged(
  ownerId: string,
  expectedData: string,
  updated: FoodLogEntry,
  extraStatements: InStatement[] = []
): Promise<boolean> {
  await ensureServerSchema();
  const tx = await getLibsqlClient().transaction('write');
  try {
    const res = await tx.execute({
      sql: `UPDATE food_logs SET date = ?, meal_slot = ?, food_id = ?, data = ?
            WHERE user_id = ? AND id = ? AND data = ?`,
      args: [
        updated.date,
        updated.mealSlot ?? 'log',
        updated.foodId,
        JSON.stringify(updated),
        ownerId,
        updated.id,
        expectedData,
      ],
    });
    if (res.rowsAffected !== 1) {
      await tx.rollback();
      return false;
    }
    for (const stmt of extraStatements) await tx.execute(stmt);
    await tx.commit();
    return true;
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }
}

export async function syncCentralTables(
  ownerId: string,
  incomingTables: unknown,
  mode: 'merge' | 'replace'
): Promise<AllCentralTablesResult> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const tables = CentralTablesSyncSchema.parse(incomingTables ?? {});
  const cutoff = Date.now() - TOMBSTONE_RETENTION_MS;

  const stmts: InStatement[] = [];

  if (mode === 'replace') {
    for (const sqlTable of Object.keys(DATA_TABLE_DDL)) {
      stmts.push({
        sql: `DELETE FROM ${sqlTable} WHERE user_id = ?`,
        args: [ownerId],
      });
    }

    for (const tableName of DATA_TABLE_NAMES) {
      for (const item of tables[tableName]) {
        stmts.push(buildPreparedPut(ownerId, tableName, item).stmt);
      }
    }

    const activeTombstones = new Map<string, SyncTombstone>();
    for (const tomb of tables.tombstones) {
      if (tomb.deletedAt < cutoff) continue;
      const key = `${tomb.tableName}:${tomb.recordId}`;
      const prev = activeTombstones.get(key);
      if (!prev || tomb.deletedAt > prev.deletedAt) {
        activeTombstones.set(key, { ...tomb, id: key });
      }
    }
    for (const tomb of activeTombstones.values()) {
      stmts.push(buildTombstoneUpsertStatement(ownerId, tomb));
    }
  } else {
    // Read current rows and write the merge in ONE write transaction, so a
    // concurrent MCP edit cannot slip in between version check and write.
    const tx = await client.transaction('write');
    try {
      const existing = await getAllCentralTables(ownerId, tx);
      const mergedTombstones = new Map<string, SyncTombstone>();

      for (const tomb of existing.tables.tombstones) {
        if (tomb.deletedAt < cutoff) continue;
        const key = `${tomb.tableName}:${tomb.recordId}`;
        const prev = mergedTombstones.get(key);
        if (!prev || tomb.deletedAt > prev.deletedAt) {
          mergedTombstones.set(key, { ...tomb, id: key });
        }
      }
      for (const tomb of tables.tombstones) {
        if (tomb.deletedAt < cutoff) continue;
        const key = `${tomb.tableName}:${tomb.recordId}`;
        const prev = mergedTombstones.get(key);
        if (!prev || tomb.deletedAt > prev.deletedAt) {
          mergedTombstones.set(key, { ...tomb, id: key });
        }
      }

      const survivingFoodLogTs = new Map<string, number>();
      const survivingUpdatedAt: Record<
        'userGoals' | 'weightLogs' | 'foodsCache',
        Map<string, number>
      > = {
        userGoals: new Map(),
        weightLogs: new Map(),
        foodsCache: new Map(),
      };

      for (const tableName of DATA_TABLE_NAMES) {
        const sqlTable = SQL_TABLE_MAP[tableName];
        for (const existingRow of existing.tables[tableName]) {
          const key = `${tableName}:${existingRow.id}`;
          const tomb = mergedTombstones.get(key);
          const rowTs = getRecordTimestamp(existingRow);

          if (tomb && rowTs < tomb.deletedAt) {
            stmts.push({
              sql: `DELETE FROM ${sqlTable} WHERE user_id = ? AND id = ?`,
              args: [ownerId, existingRow.id],
            });
            continue;
          }

          if (tomb && rowTs >= tomb.deletedAt) {
            mergedTombstones.delete(key);
          }

          if (tableName === 'foodLogs') {
            survivingFoodLogTs.set(existingRow.id, rowTs);
          }

          if (
            tableName === 'userGoals' ||
            tableName === 'weightLogs' ||
            tableName === 'foodsCache'
          ) {
            survivingUpdatedAt[tableName].set(
              existingRow.id,
              (existingRow as { updatedAt: number }).updatedAt
            );
          }
        }
      }

      for (const tableName of DATA_TABLE_NAMES) {
        for (const incomingRow of tables[tableName]) {
          const key = `${tableName}:${incomingRow.id}`;
          const tomb = mergedTombstones.get(key);
          const rowTs = getRecordTimestamp(incomingRow);

          if (tomb && rowTs < tomb.deletedAt) {
            continue;
          }
          // An Undo is stamped later than a deletion it never saw; the deletion still wins.
          const revert = tableName === 'foodLogs' ? activeRevert(incomingRow as FoodLogEntry) : undefined;
          if (tomb && revert && tomb.deletedAt > revert.base) {
            continue;
          }
          if (tomb && rowTs >= tomb.deletedAt) {
            mergedTombstones.delete(key);
          }

          if (tableName === 'foodLogs') {
            // Legacy rows without updatedAt are versioned by createdAt; an older copy never wins.
            const existingTs = survivingFoodLogTs.get(incomingRow.id);
            if (existingTs !== undefined && rowTs < existingTs) {
              continue;
            }
            survivingFoodLogTs.set(incomingRow.id, rowTs);
          } else if (tableName === 'userGoals') {
            const existingTs = survivingUpdatedAt.userGoals.get(incomingRow.id);
            const incomingTs = (incomingRow as UserGoals).updatedAt;
            if (existingTs !== undefined && incomingTs <= existingTs) {
              continue;
            }
            survivingUpdatedAt.userGoals.set(incomingRow.id, incomingTs);
          } else if (tableName === 'weightLogs' || tableName === 'foodsCache') {
            const existingTs = survivingUpdatedAt[tableName].get(incomingRow.id);
            const incomingTs = (incomingRow as { updatedAt: number }).updatedAt;
            if (existingTs !== undefined && incomingTs < existingTs) {
              continue;
            }
            survivingUpdatedAt[tableName].set(incomingRow.id, incomingTs);
          }

          stmts.push(buildPreparedPut(ownerId, tableName, incomingRow).stmt);
        }
      }

      stmts.push({
        sql: 'DELETE FROM tombstones WHERE user_id = ?',
        args: [ownerId],
      });
      for (const tomb of mergedTombstones.values()) {
        stmts.push(buildTombstoneUpsertStatement(ownerId, tomb));
      }
  
      if (stmts.length > 0) await tx.batch(stmts);
      await tx.commit();
    } catch (error) {
      await tx.rollback();
      throw error;
    } finally {
      tx.close();
    }
    return getAllCentralTables(ownerId);
  }

  if (stmts.length > 0) {
    await client.batch(stmts, 'write');
  }

  return getAllCentralTables(ownerId);
}
