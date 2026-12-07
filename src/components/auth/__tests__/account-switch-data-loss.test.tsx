import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { AccountCard } from '@/components/settings/account-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/**
 * Security review round 3 on PR #3: switching the local diary to another
 * owner must not delete changes saved only on this device (not synced yet)
 * without explaining it and letting the user cancel. Covers every path that
 * switches or drops the owner from the UI: sign-in, registration, sign-out.
 */
const ownerA = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };
const userB = { id: 'u-b', role: 'user' as const, email: 'b@example.com' };

async function seedDiary(owner: string | null, { synced }: { synced: boolean }) {
  await db.foodLogs.put({
    id: 'log-device-only',
    date: '2026-12-01',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: 'device-only entry',
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
  if (owner) window.localStorage.setItem(DATA_OWNER_KEY, owner);
  window.localStorage.setItem(MIGRATED_KEY, '1');
  if (!synced) window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(signedInAs: typeof ownerA | typeof userB) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/auth/login') || url.includes('/api/auth/register')) {
      return json({ ok: true, user: signedInAs });
    }
    return json({ ok: true, tokens: [], users: [] });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function calls(fetchMock: ReturnType<typeof vi.fn>, path: string) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes(path));
}

function fillAndSubmit(button: 'Sign in' | 'Create account', email: string) {
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: email } });
  fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: 'correct horse battery' } });
  fireEvent.click(screen.getByRole('button', { name: button }));
}

async function expectEntryKept(owner: string | null) {
  expect(await db.foodLogs.count()).toBe(1);
  expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(owner);
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  window.localStorage.clear();
  useLoggerStore.setState({ syncAuthLocked: true, accountsEnabled: true, accountUser: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AccountAuthCard: signing in as another account', () => {
  it("reviewer scenario: warns before deleting account A's unsynced entry when B signs in", async () => {
    await seedDiary(ownerA.id, { synced: false });
    const fetchMock = stubFetch(userB);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', userB.email);

    expect(await screen.findByTestId('device-data-loss-confirm')).toHaveTextContent(
      'Signing in deletes 1 diary record saved only on this device.'
    );
    await expectEntryKept(ownerA.id);
    expect(onAuthenticated).not.toHaveBeenCalled();
    // B's session is dropped again until the user decides, so nothing syncs under B.
    expect(calls(fetchMock, '/api/auth/logout')).toHaveLength(1);
    expect(useLoggerStore.getState().accountUser).toBeNull();
    expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
  });

  it('Cancel keeps the unsynced entry and its owner', async () => {
    await seedDiary(ownerA.id, { synced: false });
    stubFetch(userB);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', userB.email);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument());
    await expectEntryKept(ownerA.id);
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it('deletes only after "Delete and sign in", then signs in as B', async () => {
    await seedDiary(ownerA.id, { synced: false });
    const fetchMock = stubFetch(userB);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', userB.email);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and sign in' }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(userB));
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userB.id);
    expect(calls(fetchMock, '/api/auth/login')).toHaveLength(2);
  });

  it('warns on registration too', async () => {
    await seedDiary(ownerA.id, { synced: false });
    stubFetch(userB);
    render(<AccountAuthCard initialMode="register" />);
    fillAndSubmit('Create account', userB.email);
    expect(await screen.findByTestId('device-data-loss-confirm')).toHaveTextContent('Creating an account deletes 1');
    await expectEntryKept(ownerA.id);
  });

  it('warns before a non-admin account replaces unsynced single-user (no owner) data', async () => {
    await seedDiary(null, { synced: false });
    stubFetch(userB);
    render(<AccountAuthCard />);
    fillAndSubmit('Sign in', userB.email);
    expect(await screen.findByTestId('device-data-loss-confirm')).toBeInTheDocument();
    await expectEntryKept(null);
  });

  it('switches without asking when the server already has the entries', async () => {
    await seedDiary(ownerA.id, { synced: true });
    const onAuthenticated = vi.fn();
    stubFetch(userB);
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', userB.email);
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(userB));
    expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(0);
  });

  it('keeps everything without asking when the same account signs in again', async () => {
    await seedDiary(ownerA.id, { synced: false });
    const onAuthenticated = vi.fn();
    stubFetch(ownerA);
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', ownerA.email);
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(ownerA));
    expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
    await expectEntryKept(ownerA.id);
  });
});

describe('AccountCard: signing out', () => {
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useLoggerStore.setState({ syncAuthLocked: false, accountsEnabled: true, accountUser: ownerA });
    reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
  });

  it('warns before deleting unsynced entries and keeps them on Cancel', async () => {
    await seedDiary(ownerA.id, { synced: false });
    const fetchMock = stubFetch(ownerA);
    render(<AccountCard />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByTestId('device-data-loss-confirm')).toHaveTextContent(
      'Signing out deletes 1 diary record saved only on this device.'
    );
    expect(calls(fetchMock, '/api/auth/logout')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expectEntryKept(ownerA.id);
    expect(reload).not.toHaveBeenCalled();
  });

  it('deletes and signs out only after "Delete and sign out"', async () => {
    await seedDiary(ownerA.id, { synced: false });
    const fetchMock = stubFetch(ownerA);
    render(<AccountCard />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and sign out' }));

    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(calls(fetchMock, '/api/auth/logout')).toHaveLength(1);
    expect(await db.foodLogs.count()).toBe(0);
  });

  it('signs out without asking when everything is synced', async () => {
    await seedDiary(ownerA.id, { synced: true });
    stubFetch(ownerA);
    render(<AccountCard />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(0);
  });
});

/**
 * Security review round 4 on PR #3: when the device-only record count itself
 * fails, no path may treat it as "nothing to lose" and clear the diary.
 */
describe('device-only record count fails', () => {
  function failDiaryCount() {
    // countDiaryRecords() reads every diary table through db.table(name).count().
      return vi.spyOn(db, 'table').mockImplementation(
        () => ({ count: () => Promise.reject(new Error('IndexedDB unavailable')) }) as never
      );
  }

  it('sign-out: shows an error and keeps the unsynced diary (no logout, no wipe)', async () => {
    useLoggerStore.setState({ syncAuthLocked: false, accountsEnabled: true, accountUser: ownerA });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    await seedDiary(ownerA.id, { synced: false });
    const fetchMock = stubFetch(ownerA);
    const count = failDiaryCount();
    render(<AccountCard />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText(/could not check this device/i)).toBeInTheDocument();
    expect(calls(fetchMock, '/api/auth/logout')).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign out' })).not.toBeDisabled();
    count.mockRestore();
    await expectEntryKept(ownerA.id);
    expect(window.localStorage.getItem(DIRTY_SYNC_KEY)).toBe('1');
  });

  it('sign-in as another account: shows an error and keeps the unsynced diary', async () => {
    await seedDiary(ownerA.id, { synced: false });
    stubFetch(userB);
    const count = failDiaryCount();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit('Sign in', userB.email);

    expect(await screen.findByText('IndexedDB unavailable')).toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(useLoggerStore.getState().accountUser).toBeNull();
    count.mockRestore();
    await expectEntryKept(ownerA.id);
  });
});
