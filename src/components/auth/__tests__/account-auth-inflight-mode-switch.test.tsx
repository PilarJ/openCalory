import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/**
 * Tester QA round 4 on PR #3: switching between sign-in and registration while
 * a submit was still in flight let that stale submit raise its data-loss
 * confirmation afterwards; confirming it signed in to the earlier account and
 * deleted the local diary. Class of bug: anything a submit does after an async
 * boundary (raise a confirmation, sign in, replace the local diary) must
 * re-check that the form is still the one it was started for. Changing the form
 * cancels the in-flight submit; the next submit asks again for itself.
 */
type Mode = 'login' | 'register';
type Owner = 'anonymous' | 'account' | 'none' | 'empty';

const user = { id: 'u-new', role: 'user' as const, email: 'new@example.com' };
const PASSWORD = 'correct horse battery';

async function seedDiary(owner: Owner) {
  if (owner === 'empty') return;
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
  if (owner === 'account') window.localStorage.setItem(DATA_OWNER_KEY, 'u-a');
  window.localStorage.setItem(MIGRATED_KEY, '1');
  window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * A server whose sign-in/registration answers wait until release(). Like a
 * browser, an aborted request rejects with AbortError. Accounts are remembered:
 * a second registration is a 409.
 */
function stubSlowServer(existing: string[] = [], { honourAbort = true } = {}) {
  const accounts = new Set<string>(existing);
  const held: Array<() => void> = [];
  let holding = true;
  const answer = (url: string, body: { email?: string; password?: string }) => {
    if (url.includes('/api/auth/register')) {
      if (accounts.has(body.email ?? '')) return json({ ok: false, error: 'already exists' }, 409);
      accounts.add(body.email ?? '');
      return json({ ok: true, user }, 201);
    }
    return accounts.has(body.email ?? '') && body.password === PASSWORD
      ? json({ ok: true, user })
      : json({ ok: false, error: 'Invalid e-mail or password' }, 401);
  };
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('/api/auth/register') && !url.includes('/api/auth/login')) {
      return Promise.resolve(json({ ok: true }));
    }
    const body = init?.body ? (JSON.parse(String(init.body)) as { email?: string; password?: string }) : {};
    if (!holding) return Promise.resolve(answer(url, body));
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      if (honourAbort && signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      if (honourAbort) signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      // The server handles the request even if the client stops waiting.
      held.push(() => resolve(answer(url, body)));
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    /** Answers every held request and stops holding new ones. */
    release: async () => {
      holding = false;
      await act(async () => {
        held.splice(0).forEach((send) => send());
        // Let the stale submit run to its end (IndexedDB counts, logout).
        await new Promise((r) => setTimeout(r, 50));
      });
    },
  };
}

function authCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes('/api/auth/register') || url.includes('/api/auth/login'));
}

function logoutCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/auth/logout')).length;
}

const submitLabel = (mode: Mode) => (mode === 'register' ? 'Create account' : 'Sign in');
const toggleLabel = (mode: Mode) => (mode === 'register' ? 'I already have an account' : 'Create an account');
const confirmLabel = (mode: Mode) => (mode === 'register' ? 'Delete and create account' : 'Delete and sign in');
const other = (mode: Mode): Mode => (mode === 'register' ? 'login' : 'register');

function fill() {
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: user.email } });
  fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: PASSWORD } });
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

// Both directions, every place a warning is raised: before the request
// (anonymous diary, another account's diary when registering), after it
// (another account's unsynced diary, an ownerless diary), and no warning at all.
const scenarios: Array<{ name: string; owner: Owner; mode: Mode; existing: string[] }> = [
  { name: 'sign-in -> registration, anonymous diary', owner: 'anonymous', mode: 'login', existing: [user.email] },
  { name: "sign-in -> registration, another account's diary", owner: 'account', mode: 'login', existing: [user.email] },
  { name: 'sign-in -> registration, nothing at stake', owner: 'empty', mode: 'login', existing: [user.email] },
  { name: 'registration -> sign-in, anonymous diary', owner: 'anonymous', mode: 'register', existing: [] },
  { name: "registration -> sign-in, another account's diary", owner: 'account', mode: 'register', existing: [] },
  { name: 'registration -> sign-in, ownerless diary', owner: 'none', mode: 'register', existing: [] },
  { name: 'registration -> sign-in, nothing at stake', owner: 'empty', mode: 'register', existing: [] },
];
const seeded = (owner: Owner) => (owner === 'empty' ? 0 : 1);

describe('AccountAuthCard: switching mode while a submit is in flight', () => {
  it.each(scenarios)('the stale submit raises no confirmation and keeps the diary ($name)', async (s) => {
    await seedDiary(s.owner);
    const server = stubSlowServer(s.existing);
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard initialMode={s.mode} onAuthenticated={onAuthenticated} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: submitLabel(s.mode) }));
    // Switch while the submit is still checking the diary or waiting for the server.
    fireEvent.click(screen.getByRole('button', { name: toggleLabel(s.mode) }));
    await server.release();

    expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull();
    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(useLoggerStore.getState().accountUser).toBeNull();
    expect(await db.foodLogs.count()).toBe(seeded(s.owner));
    // The form is usable for the new mode right away.
    expect(screen.getByRole('button', { name: submitLabel(other(s.mode)) })).not.toBeDisabled();
  });

  it.each(scenarios)(
    'a request the server already answered for the old mode is cancelled, never signed in ($name)',
    async (s) => {
      await seedDiary(s.owner);
      const server = stubSlowServer(s.existing);
      const onAuthenticated = vi.fn();
      render(<AccountAuthCard initialMode={s.mode} onAuthenticated={onAuthenticated} />);
      fill();
      fireEvent.click(screen.getByRole('button', { name: submitLabel(s.mode) }));
      const raisedBefore = await waitFor(() => {
        const asked = screen.queryByTestId('device-data-loss-confirm') !== null;
        if (!asked) expect(authCalls(server.fetchMock)).toHaveLength(1);
        return asked;
      });
      if (raisedBefore) return; // covered by the round-3 tests: no request is in flight
      const request = server.fetchMock.mock.calls.find(([u]) => String(u).includes(`/api/auth/${s.mode}`));
      const signal = (request?.[1] as RequestInit | undefined)?.signal;

      fireEvent.click(screen.getByRole('button', { name: toggleLabel(s.mode) }));
      expect(signal?.aborted).toBe(true);
      await server.release();

      expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull();
      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(useLoggerStore.getState().accountUser).toBeNull();
      expect(await db.foodLogs.count()).toBe(seeded(s.owner));
    }
  );

  it.each(scenarios.filter((s) => s.owner !== 'empty'))(
    'the next submit asks again for the request it actually sends ($name)',
    async (s) => {
      await seedDiary(s.owner);
      // The account exists for both directions: sign-in succeeds, registration
      // of a new e-mail succeeds.
      const server = stubSlowServer([user.email]);
      render(<AccountAuthCard initialMode={s.mode} />);
      fill();
      fireEvent.click(screen.getByRole('button', { name: submitLabel(s.mode) }));
      fireEvent.click(screen.getByRole('button', { name: toggleLabel(s.mode) }));
      await server.release();
      const current = other(s.mode);
      if (current === 'register') {
        fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: 'fresh@example.com' } });
      }
      const callsBefore = authCalls(server.fetchMock).length;

      fireEvent.click(screen.getByRole('button', { name: submitLabel(current) }));
      const confirm = await screen.findByTestId('device-data-loss-confirm');

      expect(confirm).toHaveTextContent(current === 'register' ? 'Creating an account' : 'Signing in');
      expect(screen.getByRole('button', { name: confirmLabel(current) })).toBeInTheDocument();
      expect(authCalls(server.fetchMock).slice(callsBefore).every((u) => u.includes(`/api/auth/${current}`))).toBe(
        true
      );
      expect(await db.foodLogs.count()).toBe(1);
    }
  );

  it.each(['login', 'register'] as const)(
    'a %s the server already accepted for the old mode is signed out again, not applied',
    async (mode) => {
      // Headers already arrived: aborting no longer stops the response.
      const server = stubSlowServer(mode === 'login' ? [user.email] : [], { honourAbort: false });
      const onAuthenticated = vi.fn();
      render(<AccountAuthCard initialMode={mode} onAuthenticated={onAuthenticated} />);
      fill();
      fireEvent.click(screen.getByRole('button', { name: submitLabel(mode) }));
      await waitFor(() => expect(authCalls(server.fetchMock)).toHaveLength(1));

      fireEvent.click(screen.getByRole('button', { name: toggleLabel(mode) }));
      await server.release();

      expect(logoutCalls(server.fetchMock)).toBe(1);
      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(useLoggerStore.getState().accountUser).toBeNull();
      expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBeNull();
    }
  );
});
