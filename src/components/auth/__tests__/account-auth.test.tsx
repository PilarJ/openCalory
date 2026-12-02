import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppBootGate } from '@/components/shell/app-boot-gate';
import { SyncUnlockCard } from '../sync-unlock-modal';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { MIGRATED_KEY } from '@/lib/db/cloud-sync';
import { setUserLocalOnly } from '@/lib/config/local-only';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The previous owner's diary, already on the server (unsynced data needs a confirmation). */
async function seedForeignDiary() {
  window.localStorage.setItem(DATA_OWNER_KEY, 'u-previous');
  window.localStorage.setItem(MIGRATED_KEY, '1');
  await db.foodLogs.put({
    id: 'log-previous',
    date: '2026-11-15',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: 'previous owner entry',
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
}

describe('account sign-in UI', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    setUserLocalOnly(false);
    await Promise.all(db.tables.map((t) => t.clear()));
    useLoggerStore.getState().setAccountState(false, null);
    useLoggerStore.getState().setSyncAuthLocked(false);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps the passphrase form in single-user mode', () => {
    render(<SyncUnlockCard />);
    expect(screen.getByTestId('sync-unlock-card')).toBeTruthy();
    expect(screen.queryByTestId('account-auth-card')).toBeNull();
  });

  it('shows the account sign-in instead of the passphrase when accounts are enabled', () => {
    useLoggerStore.getState().setAccountState(true, null);
    render(<SyncUnlockCard />);
    expect(screen.getByTestId('account-auth-card')).toBeTruthy();
    expect(screen.queryByTestId('sync-unlock-card')).toBeNull();
  });

  it('signing in as another account clears the previous owner local data', async () => {
    await seedForeignDiary();
    useLoggerStore.getState().setAccountState(true, null);
    const user = { id: 'u-b', email: 'b@example.com', role: 'user' };
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, user }));
    vi.stubGlobal('fetch', fetchMock);
    const onUnlocked = vi.fn();

    render(<SyncUnlockCard onUnlocked={onUnlocked} />);
    fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: 'b@example.com' } });
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'correct-horse-battery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/login', expect.objectContaining({ method: 'POST' }));
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe('u-b');
    expect(useLoggerStore.getState().accountUser?.email).toBe('b@example.com');
  });

  it('boot gate asks for an account sign-in when the server has accounts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ authRequired: true, authenticated: false, accountsEnabled: true, user: null })
      )
    );
    render(
      <AppBootGate forceGate>
        <p>diary</p>
      </AppBootGate>
    );
    await waitFor(() => expect(screen.getByTestId('account-auth-card')).toBeTruthy(), { timeout: 5000 });
    expect(screen.getByText('Sign In Required')).toBeTruthy();
    expect(screen.queryByText('diary')).toBeNull();
  });

  it('boot gate clears another owner data before revealing a signed-in session', async () => {
    await seedForeignDiary();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          authRequired: true,
          authenticated: true,
          accountsEnabled: true,
          user: { id: 'u-b', email: 'b@example.com', role: 'user' },
        })
      )
    );
    render(
      <AppBootGate forceGate>
        <p>diary</p>
      </AppBootGate>
    );
    await waitFor(() => expect(screen.getByText('diary')).toBeTruthy(), { timeout: 5000 });
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe('u-b');
  });
});
