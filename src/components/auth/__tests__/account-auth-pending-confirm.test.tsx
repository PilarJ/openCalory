import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/**
 * Tester QA round 3 on PR #3: the data-loss confirmation kept the action it was
 * raised for while its label followed the form. After "I already have an
 * account", "Delete and sign in" registered a new account (and the reverse
 * signed in). Class of bug: a pending confirmation must only ever perform the
 * action it names, for the credentials it was raised for. Changing the form
 * (mode or credentials) dismisses it; its label names the request it sends.
 */
const ownerA = 'u-a';
const user = { id: 'u-new', role: 'user' as const, email: 'new@example.com' };
const PASSWORD = 'correct horse battery';

type Owner = 'anonymous' | 'account' | 'none';

async function seedDiary(owner: Owner) {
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
  if (owner === 'anonymous') window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
  if (owner === 'account') window.localStorage.setItem(DATA_OWNER_KEY, ownerA);
  window.localStorage.setItem(MIGRATED_KEY, '1');
  window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A server that remembers accounts: a second registration is a 409. */
function stubServer(existing: string[] = []) {
  const accounts = new Set<string>(existing);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as { email?: string; password?: string }) : {};
    if (url.includes('/api/auth/register')) {
      if (accounts.has(body.email ?? '')) return json({ ok: false, error: 'already exists' }, 409);
      accounts.add(body.email ?? '');
      return json({ ok: true, user }, 201);
    }
    if (url.includes('/api/auth/login')) {
      return accounts.has(body.email ?? '') && body.password === PASSWORD
        ? json({ ok: true, user })
        : json({ ok: false, error: 'Invalid e-mail or password' }, 401);
    }
    return json({ ok: true });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, accounts };
}

function authCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes('/api/auth/register') || url.includes('/api/auth/login'));
}

function fillAndSubmit(mode: 'login' | 'register') {
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: user.email } });
  fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: PASSWORD } });
  fireEvent.click(screen.getByRole('button', { name: mode === 'register' ? 'Create account' : 'Sign in' }));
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

// Every way a warning is raised: before the request (anonymous diary, another
// account's diary when registering) and after authentication.
const scenarios: Array<{ name: string; owner: Owner; mode: 'login' | 'register'; existing: string[] }> = [
  { name: 'anonymous diary, raised before registering', owner: 'anonymous', mode: 'register', existing: [] },
  { name: 'anonymous diary, raised before signing in', owner: 'anonymous', mode: 'login', existing: [user.email] },
  { name: "another account's diary, raised before registering", owner: 'account', mode: 'register', existing: [] },
  { name: "another account's diary, raised after signing in", owner: 'account', mode: 'login', existing: [user.email] },
  { name: 'ownerless diary, raised after registering', owner: 'none', mode: 'register', existing: [] },
];

describe('AccountAuthCard: a pending data-loss confirmation', () => {
  it.each(scenarios)('is dismissed when the form switches mode ($name)', async ({ owner, mode, existing }) => {
    await seedDiary(owner);
    const { fetchMock } = stubServer(existing);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard initialMode={mode} onAuthenticated={onAuthenticated} />);
    fillAndSubmit(mode);
    await screen.findByTestId('device-data-loss-confirm');
    const callsBefore = authCalls(fetchMock).length;

    // After registering the account already exists, so the form has switched to sign-in (#7).
    const switchesToRegister = mode === 'login' || owner === 'none';
    fireEvent.click(
      screen.getByRole('button', { name: switchesToRegister ? 'Create an account' : 'I already have an account' })
    );

    await waitFor(() => expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull());
    expect(authCalls(fetchMock)).toHaveLength(callsBefore);
    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(await db.foodLogs.count()).toBe(1);
  });

  it.each(scenarios)('is dismissed when the e-mail changes ($name)', async ({ owner, mode, existing }) => {
    await seedDiary(owner);
    const { fetchMock } = stubServer(existing);
    render(<AccountAuthCard initialMode={mode} />);
    fillAndSubmit(mode);
    await screen.findByTestId('device-data-loss-confirm');
    const callsBefore = authCalls(fetchMock).length;

    fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: 'other@example.com' } });

    await waitFor(() => expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull());
    expect(authCalls(fetchMock)).toHaveLength(callsBefore);
    expect(await db.foodLogs.count()).toBe(1);
  });

  it.each(scenarios)('names the request its confirm button sends ($name)', async ({ owner, mode, existing }) => {
    await seedDiary(owner);
    const { fetchMock } = stubServer(existing);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard initialMode={mode} onAuthenticated={onAuthenticated} />);
    fillAndSubmit(mode);
    const dialog = await screen.findByTestId('device-data-loss-confirm');
    const confirm = screen.getByRole('button', { name: /^Delete and / });
    const expectedEndpoint = confirm.textContent === 'Delete and sign in' ? '/api/auth/login' : '/api/auth/register';
    expect(dialog).toHaveTextContent(expectedEndpoint.endsWith('login') ? 'Signing in deletes' : 'Creating an account deletes');
    const callsBefore = authCalls(fetchMock).length;

    fireEvent.click(confirm);

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(user));
    const sent = authCalls(fetchMock).slice(callsBefore);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(expectedEndpoint);
  });
});
