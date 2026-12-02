import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureServerSchema,
  getAllCentralTables,
  getLastSchemaMigrationResult,
  getShortcutSyncStatus,
  LEGACY_OWNER_ID,
  resetServerDbForTests,
} from '../server-db';
import { registerUser } from '@/lib/auth/accounts';
import { migrateMultiUser } from '../../../../scripts/migrate-multi-user';

// Schema shipped before multi-user support (single-user mode).
const LEGACY_SCHEMA = `
  CREATE TABLE food_logs (id TEXT PRIMARY KEY, date TEXT NOT NULL, meal_slot TEXT NOT NULL,
    food_id TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX idx_food_logs_date ON food_logs(date);
  CREATE TABLE foods_cache (id TEXT PRIMARY KEY, barcode TEXT, source TEXT NOT NULL,
    name TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX idx_foods_cache_barcode ON foods_cache(barcode);
  CREATE TABLE custom_recipes (id TEXT PRIMARY KEY, name TEXT NOT NULL,
    created_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE user_goals (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE weight_logs (id TEXT PRIMARY KEY, date TEXT NOT NULL, recorded_at TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX idx_weight_logs_date_recorded ON weight_logs(date DESC, recorded_at DESC, created_at DESC);
  CREATE TABLE pinned_foods (id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT NOT NULL,
    pinned_at INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE tombstones (id TEXT PRIMARY KEY, table_name TEXT NOT NULL,
    record_id TEXT NOT NULL, deleted_at INTEGER NOT NULL);
  CREATE TABLE server_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
`;

const log = {
  id: 'log-1',
  date: '2026-11-15',
  mealSlot: 'lunch',
  foodId: 'staple:chicken',
  name: 'Chicken',
  source: 'staple',
  amount: 150,
  unit: 'g',
  nutritionSnapshot: { calories: 248, protein: 46.5, carbs: 0, fat: 5.4, fiber: 0, micros: {} },
  createdAt: 1_700_000_000_000,
};
const goals = {
  id: 'active',
  dailyCalories: 2100,
  proteinG: 160,
  carbsG: 200,
  fatG: 65,
  fiberG: 30,
  micronutrientTargets: {},
  mealSlots: [{ id: 'lunch', name: 'Lunch', weightPct: 100 }],
  updatedAt: 1_700_000_000_000,
};
const weight = {
  id: 'w-1',
  date: '2026-11-18',
  weightKg: 77.2,
  source: 'manual',
  recordedAt: '2026-11-18T07:00:00.000Z',
  createdAt: 1000,
  updatedAt: 1000,
};

async function seedLegacyDatabase(url: string): Promise<void> {
  const client = createClient({ url });
  await client.executeMultiple(LEGACY_SCHEMA);
  await client.batch(
    [
      {
        sql: 'INSERT INTO food_logs VALUES (?, ?, ?, ?, ?, ?)',
        args: [log.id, log.date, log.mealSlot, log.foodId, log.createdAt, JSON.stringify(log)],
      },
      {
        sql: 'INSERT INTO user_goals VALUES (?, ?, ?)',
        args: [goals.id, goals.updatedAt, JSON.stringify(goals)],
      },
      {
        sql: 'INSERT INTO weight_logs VALUES (?, ?, ?, ?, ?, ?)',
        args: [weight.id, weight.date, weight.recordedAt, 1000, 1000, JSON.stringify(weight)],
      },
      {
        sql: 'INSERT INTO tombstones VALUES (?, ?, ?, ?)',
        args: ['foodLogs:gone', 'foodLogs', 'gone', Date.now()],
      },
      {
        sql: 'INSERT INTO server_metadata VALUES (?, ?, ?)',
        args: ['shortcut_last_sync_at', '2026-11-18T07:00:00.000Z', 1000],
      },
    ],
    'write'
  );
  client.close();
}

describe('multi-user migration of an existing single-user database', () => {
  const originalUrl = process.env.DATABASE_URL;
  let tmpDir: string;
  let dbFile: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencalory-migration-'));
    dbFile = path.join(tmpDir, 'opencalory.db');
    process.env.DATABASE_URL = `file:${dbFile}`;
    resetServerDbForTests();
    await seedLegacyDatabase(`file:${dbFile}`);
  });

  afterEach(() => {
    resetServerDbForTests();
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('backs up the file, keeps every row and keeps single-user mode working', async () => {
    await ensureServerSchema();

    const result = getLastSchemaMigrationResult();
    expect(result?.migratedTables).toEqual(
      expect.arrayContaining(['food_logs', 'user_goals', 'weight_logs', 'tombstones'])
    );
    expect(result?.backupFile).toBeTruthy();
    expect(fs.existsSync(result!.backupFile!)).toBe(true);

    // The backup is an untouched copy of the legacy database.
    const backup = createClient({ url: `file:${result!.backupFile}` });
    const backupCols = await backup.execute('PRAGMA table_info(food_logs)');
    expect(backupCols.rows.map((row) => row.name)).not.toContain('user_id');
    backup.close();

    const data = await getAllCentralTables(LEGACY_OWNER_ID);
    expect(data.tables.foodLogs).toEqual([log]);
    expect(data.tables.userGoals).toEqual([goals]);
    expect(data.tables.weightLogs).toEqual([weight]);
    expect(data.tables.tombstones.map((t) => t.recordId)).toEqual(['gone']);
    expect((await getShortcutSyncStatus(LEGACY_OWNER_ID)).lastSyncedAt).toBe(
      '2026-11-18T07:00:00.000Z'
    );
  });

  it('is idempotent: a second start migrates nothing and loses nothing', async () => {
    await ensureServerSchema();
    resetServerDbForTests();
    await ensureServerSchema();

    expect(getLastSchemaMigrationResult()).toEqual({ migratedTables: [], backupFile: null });
    const data = await getAllCentralTables(LEGACY_OWNER_ID);
    expect(data.counts.foodLogs).toBe(1);
    expect(data.counts.userGoals).toBe(1);
    expect(data.counts.weightLogs).toBe(1);
  });

  it('hands all existing data to the first (admin) account only', async () => {
    const admin = await registerUser({ email: 'first@example.com', password: 'first-password' });
    const second = await registerUser({ email: 'second@example.com', password: 'second-password' });

    expect(admin.role).toBe('admin');
    expect(second.role).toBe('user');

    const adminData = await getAllCentralTables(admin.id);
    expect(adminData.tables.foodLogs).toEqual([log]);
    expect(adminData.tables.userGoals).toEqual([goals]);
    expect(adminData.tables.weightLogs).toEqual([weight]);
    expect((await getShortcutSyncStatus(admin.id)).connected).toBe(true);

    const secondData = await getAllCentralTables(second.id);
    expect(secondData.counts).toMatchObject({ foodLogs: 0, userGoals: 0, weightLogs: 0 });
    expect((await getAllCentralTables(LEGACY_OWNER_ID)).counts.foodLogs).toBe(0);
  });

  it('migration script: backs up once, keeps row counts, second run is a no-op', async () => {
    const first = await migrateMultiUser();
    expect(first.migratedTables.length).toBeGreaterThan(0);
    expect(first.backupFile && fs.existsSync(first.backupFile)).toBe(true);
    expect(first.rowCounts).toMatchObject({ food_logs: 1, user_goals: 1, weight_logs: 1, tombstones: 1 });

    resetServerDbForTests();
    const second = await migrateMultiUser();
    expect(second.migratedTables).toEqual([]);
    expect(second.backupFile).toBeNull();
    expect(second.rowCounts).toEqual(first.rowCounts);
    expect((await getAllCentralTables(LEGACY_OWNER_ID)).tables.foodLogs).toEqual([log]);
  });
});
