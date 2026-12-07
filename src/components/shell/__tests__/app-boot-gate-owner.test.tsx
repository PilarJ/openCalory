import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppBootGate } from '../app-boot-gate';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DIRTY_SYNC_KEY, MIGRATED_KEY, setCloudSyncEnabledForTests } from '@/lib/db/cloud-sync';
import { isLocalOnlyMode, setUserLocalOnly } from '@/lib/config/local-only';
import {
  ANONYMOUS_LOCAL_OWNER,
  DATA_OWNER_KEY,
  ensureLocalDataOwner,
} from '@/lib/auth/data-owner';

/**
 * Shared device: account A's diary is in IndexedDB. Without the server
 * confirming account A in this boot, the gate must neither show that diary
 * nor sync it (review finding on PR #3, AppBootGate local data isolation).
 */
const ownerA = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };
const userB = { id: 'u-b', role: 'user' as const, email: 'b@example.com' };

async function seedDiaryOf(ownerId: string | null) {
  await db.foodLogs.put({
    id: 'log-a',
    date: '2026-11-15',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: 'Private diary entry',
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
  if (ownerId) window.localStorage.setItem(DATA_OWNER_KEY, ownerId);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** fetch stub: GET /api/auth/sync-session answers `session`, everything else 200. */
function stubFetch(session: () => Promise<Response>, unlock?: () => Promise<Response>) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/auth/sync-session')) {
      if (init?.method === 'POST') return unlock ? unlock() : Promise.resolve(json({ ok: true }));
      return session();
    }
    return Promise.resolve(json({ ok: true }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function syncCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/db/'));
}

function renderGate() {
  render(
    <AppBootGate forceGate>
      <div data-testid="diary-page">Diary</div>
    </AppBootGate>
  );
}

async function expectLockedWithDiaryKept() {
  expect(await screen.findByText('Sign In Required', {}, { timeout: 3000 })).toBeInTheDocument();
  expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
  expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
  // Not revealed, and not wiped either: account A can still sign in to get it back.
  expect(await db.foodLogs.count()).toBe(1);
  expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ownerA.id);
}

describe('AppBootGate local data isolation (shared device)', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    useLoggerStore.setState({ syncAuthLocked: false, accountsEnabled: false, accountUser: null });
    setCloudSyncEnabledForTests(true);
    // Reduced motion keeps the boot animation short with real timers (Dexie needs them).
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    );
  });

  afterEach(() => {
    setCloudSyncEnabledForTests(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reviewer scenario: session expired, "Continue in Local-Only Mode" starts an empty diary', async () => {
    // The server already has this diary (seeded without the sync mirror).
    setCloudSyncEnabledForTests(false);
    await seedDiaryOf(ownerA.id);
    window.localStorage.setItem(MIGRATED_KEY, '1');
    setCloudSyncEnabledForTests(true);
    const fetchMock = stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: false, accountsEnabled: true, user: null }))
    );
    renderGate();

    fireEvent.click(await screen.findByText('Continue in Local-Only Mode', {}, { timeout: 3000 }));

    expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  it('keeps the diary locked when the browser is offline', async () => {
    await seedDiaryOf(ownerA.id);
    const fetchMock = stubFetch(() => Promise.reject(new Error('should not be called')));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderGate();
    await expectLockedWithDiaryKept();
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  it('keeps the diary locked when the server check fails (HTTP 500)', async () => {
    await seedDiaryOf(ownerA.id);
    stubFetch(() => Promise.resolve(json({ error: 'boom' }, 500)));
    renderGate();
    await expectLockedWithDiaryKept();
  });

  it('keeps the diary locked when the server is unreachable', async () => {
    await seedDiaryOf(ownerA.id);
    stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    renderGate();
    await expectLockedWithDiaryKept();
  });

  it('keeps the diary locked when Local-Only Mode skips the server check', async () => {
    await seedDiaryOf(ownerA.id);
    setUserLocalOnly(true);
    const fetchMock = stubFetch(() => Promise.reject(new Error('should not be called')));
    renderGate();
    await expectLockedWithDiaryKept();
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  it('keeps the diary locked when wiping it for another signed-in account fails', async () => {
    await seedDiaryOf(ownerA.id);
    vi.spyOn(db, 'transaction').mockImplementation(() => {
      throw new Error('IndexedDB unavailable');
    });
    const fetchMock = stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: userB }))
    );
    renderGate();
    expect(await screen.findByText('Sign In Required', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
    expect(useLoggerStore.getState().accountUser).toBeNull();
    expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  it("keeps account A's unsynced entry (no silent wipe) when the server confirms account B", async () => {
    // Security review round 3: switching owner must not delete device-only changes unasked.
    await seedDiaryOf(ownerA.id);
    window.localStorage.setItem(MIGRATED_KEY, '1');
    window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
    const fetchMock = stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: userB }))
    );
    renderGate();
    await expectLockedWithDiaryKept();
    expect(useLoggerStore.getState().accountUser).toBeNull();
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  it('wipes account A\'s already-synced diary when the server confirms account B', async () => {
    setCloudSyncEnabledForTests(false);
    await seedDiaryOf(ownerA.id);
    window.localStorage.setItem(MIGRATED_KEY, '1');
    setCloudSyncEnabledForTests(true);
    stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: userB }))
    );
    renderGate();
    expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userB.id);
  });

  it('does not reveal or sync account data after a passphrase-only unlock', async () => {
    await seedDiaryOf(ownerA.id);
    const fetchMock = stubFetch(
      () => Promise.resolve(json({ authRequired: true, authenticated: false })),
      () => Promise.resolve(json({ ok: true, authenticated: true }))
    );
    renderGate();

    fireEvent.change(await screen.findByLabelText('Sync access passphrase', {}, { timeout: 3000 }), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));

    expect(await screen.findByText('Sign In Required', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
    expect(syncCalls(fetchMock)).toHaveLength(0);
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('reveals the diary when the server confirms its owner', async () => {
    await seedDiaryOf(ownerA.id);
    stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: ownerA }))
    );
    renderGate();
    expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('still opens offline when the local diary belongs to no account (single-user mode)', async () => {
    await seedDiaryOf(null);
    stubFetch(() => Promise.reject(new Error('should not be called')));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderGate();
    expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('never lets an account inherit an anonymous local diary', async () => {
    await seedDiaryOf(ANONYMOUS_LOCAL_OWNER);
    expect(await ensureLocalDataOwner({ id: 'u-admin', role: 'admin' })).toBe(true);
    expect(await db.foodLogs.count()).toBe(0);
  });

  /**
   * QA finding (PR #3, round 1): "Continue in Local-Only Mode" on the account
   * gate deleted an unsynced entry without warning. Explain first, allow cancel.
   */
  describe('unsynced local entries', () => {
    async function openGateWithUnsyncedEntry() {
      await seedDiaryOf(ownerA.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      const fetchMock = stubFetch(() =>
        Promise.resolve(json({ authRequired: true, authenticated: false, accountsEnabled: true, user: null }))
      );
      renderGate();
      fireEvent.click(await screen.findByText('Continue in Local-Only Mode', {}, { timeout: 3000 }));
      return fetchMock;
    }

    it('reviewer scenario: warns before deleting and keeps the entry until confirmed', async () => {
      await openGateWithUnsyncedEntry();

      const warning = await screen.findByTestId('device-data-loss-confirm', {}, { timeout: 3000 });
      expect(warning).toHaveTextContent('deletes 1 diary record saved only on this device');
      expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
      expect(await db.foodLogs.count()).toBe(1);
      expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ownerA.id);
      expect(isLocalOnlyMode()).toBe(false);
    });

    it('Cancel keeps the entry and the sign-in gate', async () => {
      await openGateWithUnsyncedEntry();
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }, { timeout: 3000 }));

      expect(await screen.findByText('Continue in Local-Only Mode')).toBeInTheDocument();
      expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
      expect(await db.foodLogs.count()).toBe(1);
      expect(window.localStorage.getItem(DIRTY_SYNC_KEY)).toBe('1');
      expect(isLocalOnlyMode()).toBe(false);
    });

    it('deletes only after "Delete and continue" and never syncs the wipe', async () => {
      const fetchMock = await openGateWithUnsyncedEntry();
      fireEvent.click(await screen.findByRole('button', { name: 'Delete and continue' }, { timeout: 3000 }));

      expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
      expect(await db.foodLogs.count()).toBe(0);
      expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
      expect(syncCalls(fetchMock)).toHaveLength(0);
    });
  });

  it('keeps an anonymous diary local (not wiped, not synced) when Local-Only Mode was switched off elsewhere', async () => {
    await seedDiaryOf(ANONYMOUS_LOCAL_OWNER);
    const fetchMock = stubFetch(() =>
      Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: ownerA }))
    );
    renderGate();

    expect(await screen.findByTestId('diary-page', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(isLocalOnlyMode()).toBe(true);
    expect(await db.foodLogs.count()).toBe(1);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
    expect(syncCalls(fetchMock)).toHaveLength(0);
  });

  /** Security review round 4: a failed device-only record count must never lead to a wipe. */
  describe('device-only record count fails', () => {
    function failDiaryCount() {
      // countDiaryRecords() reads every diary table through db.table(name).count().
      return vi.spyOn(db, 'table').mockImplementation(
        () => ({ count: () => Promise.reject(new Error('IndexedDB unavailable')) }) as never
      );
    }

    it('keeps the diary locked when the server confirms another account', async () => {
      await seedDiaryOf(ownerA.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      const fetchMock = stubFetch(() =>
        Promise.resolve(json({ authRequired: true, authenticated: true, accountsEnabled: true, user: userB }))
      );
      const count = failDiaryCount();
      renderGate();
      expect(await screen.findByText('Sign In Required', {}, { timeout: 3000 })).toBeInTheDocument();
      expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
      expect(syncCalls(fetchMock)).toHaveLength(0);
      count.mockRestore();
      expect(await db.foodLogs.count()).toBe(1);
      expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ownerA.id);
    });

    it('"Continue in Local-Only Mode" stays locked and keeps the diary', async () => {
      await seedDiaryOf(ownerA.id);
      window.localStorage.setItem(MIGRATED_KEY, '1');
      window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
      stubFetch(() =>
        Promise.resolve(json({ authRequired: true, authenticated: false, accountsEnabled: true, user: null }))
      );
      renderGate();
      const continueButton = await screen.findByText('Continue in Local-Only Mode', {}, { timeout: 3000 });
      const count = failDiaryCount();
      fireEvent.click(continueButton);
      await waitFor(() => expect(count).toHaveBeenCalled());
      expect(screen.queryByTestId('diary-page')).not.toBeInTheDocument();
      expect(isLocalOnlyMode()).toBe(false);
      count.mockRestore();
      expect(await db.foodLogs.count()).toBe(1);
      expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ownerA.id);
    });
  });
});
