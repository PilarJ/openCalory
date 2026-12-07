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

/** Every rollback of a cancelled submit needs the same recovery as the primary one. */
describe('AccountAuthCard: failed sign-out of a cancelled submit', () => {
  function deferred() {
    let resolve: (res: Response) => void = () => undefined;
    const promise = new Promise<Response>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it.each([
    ['while the request is in flight', 'register'],
    ['while the rollback sign-out is in flight', 'logout'],
  ])('offers a retry and holds a queued submit when the form changes %s', async (_label, held) => {
    const gate = deferred();
    let logoutCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/register')) {
        return held === 'register' ? gate.promise : json({ ok: true, user: newUser }, 201);
      }
      if (url.includes('/api/auth/logout')) {
        logoutCalls += 1;
        if (logoutCalls > 1) return json({ ok: true });
        return held === 'logout' ? gate.promise : json({ ok: false }, 500);
      }
      return json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const called = (path: string) => fetchMock.mock.calls.some(([url]) => String(url).includes(path));
    render(<AccountAuthCard initialMode="register" />);
    fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: newUser.email } });
    fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(called(`/api/auth/${held}`)).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'I already have an account' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' })); // queued behind the cancelled one
    gate.resolve(held === 'register' ? json({ ok: true, user: newUser }, 201) : json({ ok: false }, 500));

    const retry = await screen.findByRole('button', { name: 'Retry signing out' });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.getByText(/may still be signed in/i)).toBeInTheDocument();
    expect(called('/api/auth/login')).toBe(false);

    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry signing out' })).toBeNull());
    expect(screen.queryByText(/may still be signed in/i)).toBeNull();
  });
});
