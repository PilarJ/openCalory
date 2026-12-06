import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/** Privacy review: a failed rollback sign-out must not be reported as "not signed in". */
const newUser = { id: 'u-new', role: 'user' as const, email: 'new@example.com' };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  window.localStorage.clear();
  useLoggerStore.setState({ syncAuthLocked: true, accountsEnabled: true, accountUser: null });
  await db.foodLogs.put({ id: 'l1', date: '2026-12-01', mealSlot: 'lunch', foodId: 'x', name: 'x',
    source: 'staple', amount: 1, unit: 'g', createdAt: 1,
    nutritionSnapshot: { calories: 1, protein: 0, carbs: 0, fat: 0, fiber: 0, micros: {} } } as never);
  window.localStorage.setItem(MIGRATED_KEY, '1');
  window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AccountAuthCard: failed sign-out after registering', () => {
  it('warns, offers a retry and explains the account only after sign-out succeeded', async () => {
    let logoutOk = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/register')) return json({ ok: true, user: newUser }, 201);
      if (url.includes('/api/auth/logout')) return logoutOk ? json({ ok: true }) : json({ ok: false }, 500);
      return json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<AccountAuthCard initialMode="register" />);
    fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: newUser.email } });
    fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    const retry = await screen.findByRole('button', { name: 'Retry signing out' });
    expect(screen.getByText(/may still be signed in/i)).toBeInTheDocument();
    expect(screen.queryByTestId('account-created-notice')).toBeNull();

    logoutOk = true;
    fireEvent.click(retry);
    expect(await screen.findByTestId('account-created-notice')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry signing out' })).toBeNull());
  });
});
