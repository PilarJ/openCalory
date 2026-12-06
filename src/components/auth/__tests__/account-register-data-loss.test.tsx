import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/**
 * Tester QA round 2 on PR #3: registering while the device holds another
 * diary's unsynced entries created the account before the data-loss prompt,
 * and "Delete and create account" registered again (HTTP 409), so the user
 * stayed signed out. Confirming must create the account exactly once and
 * open it; cancelling before creation must not create it.
 */
const ownerA = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };
const newUser = { id: 'u-new', role: 'user' as const, email: 'new@example.com' };
const PASSWORD = 'correct horse battery';

async function seedDiary(owner: string | null) {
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
  window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A server that remembers created accounts: a second registration is a 409. */
function stubServer() {
  const accounts = new Set<string>();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as { email?: string; password?: string }) : {};
    if (url.includes('/api/auth/register')) {
      if (accounts.has(body.email ?? '')) {
        return json({ ok: false, error: 'An account with this e-mail already exists' }, 409);
      }
      accounts.add(body.email ?? '');
      return json({ ok: true, user: newUser }, 201);
    }
    if (url.includes('/api/auth/login')) {
      return accounts.has(body.email ?? '') && body.password === PASSWORD
        ? json({ ok: true, user: newUser })
        : json({ ok: false, error: 'Invalid e-mail or password' }, 401);
    }
    return json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, accounts };
}

function calls(fetchMock: ReturnType<typeof vi.fn>, path: string) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes(path));
}

function register() {
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: newUser.email } });
  fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: PASSWORD } });
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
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

describe("AccountAuthCard: registering over another account's unsynced diary", () => {
  it('asks before creating the account; Cancel creates nothing and keeps the diary', async () => {
    await seedDiary(ownerA.id);
    const { fetchMock, accounts } = stubServer();
    render(<AccountAuthCard initialMode="register" />);
    register();

    expect(await screen.findByTestId('device-data-loss-confirm')).toHaveTextContent('Creating an account deletes 1');
    expect(calls(fetchMock, '/api/auth/register')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull());
    expect(accounts.size).toBe(0);
    expect(await db.foodLogs.count()).toBe(1);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ownerA.id);
  });

  it('"Delete and create account" creates the account once and opens its diary', async () => {
    await seedDiary(ownerA.id);
    const { fetchMock } = stubServer();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard initialMode="register" onAuthenticated={onAuthenticated} />);
    register();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and create account' }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(newUser));
    expect(calls(fetchMock, '/api/auth/register')).toHaveLength(1);
    expect(screen.queryByText(/already exists/)).toBeNull();
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(newUser.id);
    expect(useLoggerStore.getState().accountUser).toEqual(newUser);
  });
});

describe('AccountAuthCard: registering over unsynced single-user (no owner) data', () => {
  it('cancel keeps the diary, switches to sign-in and explains the account exists (#7)', async () => {
    await seedDiary(null);
    const { fetchMock } = stubServer();
    render(<AccountAuthCard initialMode="register" />);
    register();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    expect(await screen.findByTestId('account-created-notice')).toHaveTextContent(/account was created/i);
    expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
    expect(await db.foodLogs.count()).toBe(1);
    expect(calls(fetchMock, '/api/auth/register')).toHaveLength(1);
  });

  it('a failed sign-in after confirming stays in sign-in mode, not Create account (#7)', async () => {
    await seedDiary(null);
    const { fetchMock } = stubServer();
    render(<AccountAuthCard initialMode="register" />);
    register();
    const confirm = await screen.findByRole('button', { name: 'Delete and sign in' });
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/api/auth/login')
        ? new Response(JSON.stringify({ ok: false, error: 'Temporary failure' }), { status: 503 })
        : original(input, init)
    );
    fireEvent.click(confirm);

    expect(await screen.findByText('Temporary failure')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
    expect(await db.foodLogs.count()).toBe(1);
  });

  // Whether a new account inherits this data depends on its role, which only
  // the server knows, so the prompt can only come after the account exists.
  it('confirming signs in to the account just created instead of registering again', async () => {
    await seedDiary(null);
    const { fetchMock } = stubServer();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard initialMode="register" onAuthenticated={onAuthenticated} />);
    register();
    // The account exists already, so the button names what it does: sign in.
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and sign in' }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(newUser));
    expect(calls(fetchMock, '/api/auth/register')).toHaveLength(1);
    expect(calls(fetchMock, '/api/auth/login')).toHaveLength(1);
    expect(screen.queryByText(/already exists/)).toBeNull();
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(newUser.id);
  });
});
