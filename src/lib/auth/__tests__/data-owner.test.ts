import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db/opencalory-db';
import {
  DIRTY_SYNC_KEY,
  MIGRATED_KEY,
  PENDING_REPLACE_SYNC_KEY,
  setCloudSyncEnabledForTests,
} from '@/lib/db/cloud-sync';
import {
  ANONYMOUS_LOCAL_OWNER,
  clearLocalUserData,
  countDeviceOnlyRecords,
  countRecordsLostByRegistering,
  DATA_OWNER_KEY,
  ensureLocalDataOwner,
  startAnonymousLocalData,
} from '../data-owner';

const admin = { id: 'u-admin', role: 'admin' as const };
const userB = { id: 'u-b', role: 'user' as const };

async function seedDiary(name: string) {
  await db.foodLogs.put({
    id: `log-${name}`,
    date: '2026-11-15',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name,
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
}

describe('local data owner (shared device)', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await Promise.all(db.tables.map((table) => table.clear()));
  });

  it('marks a new empty diary as anonymous at the Local-Only gate (#5)', async () => {
    await startAnonymousLocalData();
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
  });

  it('keeps a non-empty legacy diary unmarked so the admin can still inherit it (#5)', async () => {
    await seedDiary('legacy');
    await startAnonymousLocalData();
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBeNull();
    expect(await db.foodLogs.count()).toBe(1);
    expect(await ensureLocalDataOwner(admin)).toBe(false);
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('lets the admin inherit legacy single-user data on first sign-in', async () => {
    await seedDiary('legacy');
    window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
    expect(await ensureLocalDataOwner(admin)).toBe(false);
    expect(await db.foodLogs.count()).toBe(1);
    expect(window.localStorage.getItem(DIRTY_SYNC_KEY)).toBe('1');
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(admin.id);
  });

  it('clears legacy data before a non-admin account uses the device', async () => {
    await seedDiary('legacy');
    expect(await ensureLocalDataOwner(userB)).toBe(true);
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userB.id);
  });

  it('clears the previous owner data and sync flags when the account changes', async () => {
    await ensureLocalDataOwner(admin);
    await seedDiary('admin-entry');
    window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
    window.localStorage.setItem(PENDING_REPLACE_SYNC_KEY, '1');
    window.localStorage.setItem(MIGRATED_KEY, '1');

    expect(await ensureLocalDataOwner(userB)).toBe(true);
    expect(await db.foodLogs.count()).toBe(0);
    // A pending "replace" push of the old owner's state must never run for the new one.
    expect(window.localStorage.getItem(PENDING_REPLACE_SYNC_KEY)).toBeNull();
    expect(window.localStorage.getItem(DIRTY_SYNC_KEY)).toBeNull();
    expect(window.localStorage.getItem(MIGRATED_KEY)).toBeNull();
  });

  it('keeps data when the same account signs in again', async () => {
    await ensureLocalDataOwner(userB);
    await seedDiary('b-entry');
    expect(await ensureLocalDataOwner(userB)).toBe(false);
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('clears data and the owner marker on logout', async () => {
    await ensureLocalDataOwner(userB);
    await seedDiary('b-entry');
    await clearLocalUserData();
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBeNull();
  });

  describe('with cloud sync enabled', () => {
    afterEach(() => {
      setCloudSyncEnabledForTests(false);
      vi.unstubAllGlobals();
    });

    it('never pushes the local wipe to the server (it would erase the new account)', async () => {
      await seedDiary('previous-owner');
      window.localStorage.setItem(DATA_OWNER_KEY, admin.id);
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      setCloudSyncEnabledForTests(true);

      await ensureLocalDataOwner(userB);
      await clearLocalUserData();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(await db.foodLogs.count()).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  /**
   * QA finding (PR #3, round 1): "Continue in Local-Only Mode" deleted an
   * unsynced entry without warning. Every owner switch must report what only
   * this device has, so the UI can explain it and let the user cancel.
   */
  describe('countDeviceOnlyRecords', () => {
    it('reports unsynced account changes that a new anonymous diary would delete', async () => {
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      await seedDiary('unsynced');
      expect(await countDeviceOnlyRecords(null)).toBe(1);
    });

    it('treats a pending replace push and a never-migrated copy as unsynced', async () => {
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      await seedDiary('never-migrated');
      expect(await countDeviceOnlyRecords(null)).toBe(1);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(PENDING_REPLACE_SYNC_KEY, '1');
      expect(await countDeviceOnlyRecords(null)).toBe(1);
    });

    it('reports nothing when the server already has the account data', async () => {
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      await seedDiary('synced');
      expect(await countDeviceOnlyRecords(null)).toBe(0);
      expect(await countDeviceOnlyRecords(admin)).toBe(0);
    });

    it('reports nothing when the data is kept (same owner, admin inherits legacy data)', async () => {
      await seedDiary('kept');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      expect(await countDeviceOnlyRecords(admin)).toBe(0);
      expect(await countDeviceOnlyRecords(null)).toBe(0);
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      expect(await countDeviceOnlyRecords(userB)).toBe(0);
    });

    it('reports an anonymous diary as lost to any account, kept by a new anonymous diary', async () => {
      window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      await seedDiary('anonymous');
      expect(await countDeviceOnlyRecords(admin)).toBe(1);
      expect(await countDeviceOnlyRecords(null)).toBe(0);
    });
  });

  /**
   * QA finding (PR #3, round 2): registration created the account before the
   * data-loss prompt. What a new account is known to delete must be counted
   * before the account exists.
   */
  describe('countRecordsLostByRegistering', () => {
    it("reports another account's unsynced records and an anonymous diary", async () => {
      await seedDiary('device-only');
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      expect(await countRecordsLostByRegistering()).toBe(1);
      window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
      window.localStorage.removeItem(DIRTY_SYNC_KEY);
      expect(await countRecordsLostByRegistering()).toBe(1);
    });

    it('reports nothing for synced account data or single-user data the first account may inherit', async () => {
      await seedDiary('kept');
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DATA_OWNER_KEY, userB.id);
      expect(await countRecordsLostByRegistering()).toBe(0);
      window.localStorage.removeItem(DATA_OWNER_KEY);
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      expect(await countRecordsLostByRegistering()).toBe(0);
    });
  });
});
