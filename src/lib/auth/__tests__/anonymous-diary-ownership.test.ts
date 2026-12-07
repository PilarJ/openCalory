import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db/opencalory-db';
import {
  MIGRATED_KEY,
  setCloudSyncEnabledForTests,
  syncWithCentralDb,
} from '@/lib/db/cloud-sync';
import { isLocalOnlyMode, setUserLocalOnly } from '@/lib/config/local-only';
import * as localOnlyClient from '@/lib/config/local-only-client';
import { useLoggerStore } from '@/stores/logger-store';
import { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY } from '../data-owner';

/**
 * QA finding (PR #3, round 1): after returning from Local-Only Mode to
 * Standard Mode, an anonymous diary entry was stored on the server under the
 * signed-in account. A change of mode must never attach anonymous data to an
 * account, and must keep the owner of account data.
 */
const accountA = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };

function foodLog(id: string) {
  return {
    id,
    date: '2026-12-01',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: `entry ${id}`,
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never;
}

function stubServer() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.includes('/api/auth/sync-session')
      ? { authRequired: true, authenticated: true, accountsEnabled: true, user: accountA }
      : { ok: true, configured: true, tables: {}, counts: {} };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const dbCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/db/'));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('anonymous local diary vs. mode changes', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await Promise.all(db.tables.map((table) => table.clear()));
    useLoggerStore.setState({ accountsEnabled: true, accountUser: accountA, syncAuthLocked: false });
  });

  afterEach(() => {
    setCloudSyncEnabledForTests(false);
    setUserLocalOnly(false);
    vi.unstubAllGlobals();
  });

  async function startAnonymousDiaryInLocalOnlyMode() {
    window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
    setUserLocalOnly(true);
    await db.foodLogs.put(foodLog('anonymous'));
  }

  it('reviewer scenario: returning to Standard Mode never pushes the anonymous diary to the account', async () => {
    await startAnonymousDiaryInLocalOnlyMode();
    const fetchMock = stubServer();
    setCloudSyncEnabledForTests(true);

    await localOnlyClient.disableLocalOnlyWithSessionCheck();
    await db.foodLogs.put(foodLog('after-switch'));
    await syncWithCentralDb(db).catch(() => {});
    await flush();

    expect(dbCalls(fetchMock)).toHaveLength(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
  });

  it('leaving Local-Only Mode with an anonymous diary asks first and keeps everything', async () => {
    await startAnonymousDiaryInLocalOnlyMode();
    const fetchMock = stubServer();
    setCloudSyncEnabledForTests(true);

    const result = await localOnlyClient.leaveLocalOnlyMode();

    expect(result).toEqual({ left: false, deviceOnlyRecords: 1 });
    expect(isLocalOnlyMode()).toBe(true);
    expect(await db.foodLogs.count()).toBe(1);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('after confirmation deletes the anonymous diary instead of attaching it, then hands the device to the account', async () => {
    await startAnonymousDiaryInLocalOnlyMode();
    const fetchMock = stubServer();
    setCloudSyncEnabledForTests(true);

    const result = await localOnlyClient.leaveLocalOnlyMode({ discardAnonymousDiary: true });
    await flush();

    expect(result).toEqual({ left: true });
    expect(isLocalOnlyMode()).toBe(false);
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(accountA.id);
    // The wipe itself is never mirrored to the account.
    expect(dbCalls(fetchMock)).toHaveLength(0);
  });

  it('leaves without asking when the anonymous diary is empty', async () => {
    window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
    setUserLocalOnly(true);
    stubServer();

    expect(await localOnlyClient.leaveLocalOnlyMode()).toEqual({ left: true });
    expect(isLocalOnlyMode()).toBe(false);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(accountA.id);
  });

  it('keeps the account as owner across Standard -> Local-Only -> Standard', async () => {
    window.localStorage.setItem(DATA_OWNER_KEY, accountA.id);
    window.localStorage.setItem(MIGRATED_KEY, '1');
    await db.foodLogs.put(foodLog('account-entry'));
    stubServer();

    setUserLocalOnly(true);
    await db.foodLogs.put(foodLog('local-only-entry'));
    expect(await localOnlyClient.leaveLocalOnlyMode()).toEqual({ left: true });

    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(accountA.id);
    expect(await db.foodLogs.count()).toBe(2);
  });
});
