import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { DIRTY_SYNC_KEY, MIGRATED_KEY } from '@/lib/db/cloud-sync';

/**
 * Security finding (issue #8, follow-up of PR #3): a cancelled sign-in attempt
 * kept finishing (undoing the session with /logout, switching the diary owner)
 * while a newer submission was already running. The stale logout could land
 * after the new sign-in and kill its session. Class of bug: the completion of
 * an old attempt must be serialized with the next submission, so a stale
 * attempt can never overwrite or race the session state of a newer one.
 */
const PASSWORD = 'correct horse battery';
const userA = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };
const userB = { id: 'u-b', role: 'user' as const, email: 'b@example.com' };
const byEmail = { [userA.email]: userA, [userB.email]: userB } as const;

interface Call {
  kind: 'login' | 'logout';
  email?: string;
  /** Resolves the held response. */
  answer: () => void;
  settled: boolean;
}

/** Every request waits for answer(); the server handles it even if the client aborted. */
function stubServer() {
  const calls: Call[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const kind = url.includes('/api/auth/logout') ? 'logout' : 'login';
    const email = kind === 'login' ? (JSON.parse(String(init?.body)) as { email: string }).email : undefined;
    return new Promise<Response>((resolve) => {
      const call: Call = {
        kind,
        email,
        settled: false,
        answer: () => {
          call.settled = true;
          resolve(
            kind === 'logout'
              ? new Response('{}', { status: 200 })
              : new Response(JSON.stringify({ ok: true, user: byEmail[email as keyof typeof byEmail] }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                })
          );
        },
      };
      calls.push(call);
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  const tick = () => act(async () => void (await new Promise((r) => setTimeout(r, 40))));
  return {
    calls,
    tick,
    /** Answers the n-th request and lets the client run on. */
    answer: async (index: number) => {
      await waitFor(() => expect(calls[index]).toBeDefined());
      calls[index].answer();
      await tick();
    },
    sequence: () => calls.map((c) => (c.email ? `${c.kind}:${c.email}` : c.kind)),
  };
}

async function seedAccountDiary(owner: string) {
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
  window.localStorage.setItem(DATA_OWNER_KEY, owner);
  window.localStorage.setItem(MIGRATED_KEY, '1');
  window.localStorage.setItem(DIRTY_SYNC_KEY, '1');
}

const setEmail = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value } });
const setPassword = () =>
  fireEvent.change(screen.getByPlaceholderText(/^Password/), { target: { value: PASSWORD } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  window.localStorage.clear();
  useLoggerStore.setState({ syncAuthLocked: true, accountsEnabled: true, accountUser: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('cancelled sign-in is serialized with the next submission', () => {
  it('cancel during sign-in: the stale logout lands before the new sign-in is sent', async () => {
    const server = stubServer();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    setEmail(userA.email);
    setPassword();
    submit();
    await waitFor(() => expect(server.calls).toHaveLength(1));

    // Cancel by editing the form, then submit another account.
    setEmail(userB.email);
    setPassword();
    submit();
    await server.tick();

    // The old attempt is still unfinished: the new one must not run beside it.
    expect(server.sequence()).toEqual(['login:a@example.com']);

    await server.answer(0); // old sign-in answers late -> it undoes its session
    expect(server.sequence()).toEqual(['login:a@example.com', 'logout']);
    expect(server.calls.some((c) => c.email === userB.email)).toBe(false);

    await server.answer(1); // the stale logout completes
    await waitFor(() => expect(server.sequence()).toEqual(['login:a@example.com', 'logout', 'login:b@example.com']));
    await server.answer(2);

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    expect(onAuthenticated).toHaveBeenCalledWith(userB);
    expect(useLoggerStore.getState().accountUser).toEqual(userB);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userB.id);
  });

  it('cancel during sign-out: a pending stale logout is awaited before the next sign-in', async () => {
    // The diary holds account u-a's unsynced records, so signing in as another
    // account first signs out again to ask for confirmation.
    await seedAccountDiary(userA.id);
    const server = stubServer();
    render(<AccountAuthCard />);
    setEmail(userB.email);
    setPassword();
    submit();
    await server.answer(0); // sign-in ok -> device-only records -> logout requested
    await waitFor(() => expect(server.sequence()).toEqual(['login:b@example.com', 'logout']));

    setEmail(userB.email + '.x'); // cancel while the logout is in flight
    setEmail(userB.email);
    setPassword();
    submit();
    await server.tick();
    expect(server.sequence()).toEqual(['login:b@example.com', 'logout']);

    await server.answer(1); // logout finishes -> only now the new submission starts
    expect(screen.queryByTestId('device-data-loss-confirm')).toBeNull(); // stale attempt raised nothing
    await waitFor(() => expect(server.calls).toHaveLength(3));
    expect(server.calls[2]).toMatchObject({ kind: 'login', email: userB.email });
    expect(useLoggerStore.getState().accountUser).toBeNull();
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userA.id);
  });

  it('rapid resubmit: every cancelled attempt finishes in order, only the last one signs in', async () => {
    const server = stubServer();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    setPassword();
    setEmail(userA.email);
    submit();
    await waitFor(() => expect(server.calls).toHaveLength(1));
    setEmail(userB.email);
    setPassword();
    submit();
    setEmail(userA.email);
    setPassword();
    submit();
    await server.tick();
    expect(server.sequence()).toEqual(['login:a@example.com']);

    await server.answer(0);
    await server.answer(1); // logout of attempt 1; attempt 2 is superseded and sends nothing
    await waitFor(() => expect(server.calls).toHaveLength(3)); // attempt 3 (a)
    expect(server.calls[2]).toMatchObject({ kind: 'login', email: userA.email });
    await server.answer(2);

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
    expect(onAuthenticated).toHaveBeenCalledWith(userA);
    expect(useLoggerStore.getState().accountUser).toEqual(userA);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userA.id);
    expect(server.sequence()).toEqual(['login:a@example.com', 'logout', 'login:a@example.com']);
  });

  it('cancel while the diary owner switches: the switch completes and is published, never half-committed', async () => {
    await seedAccountDiary(userA.id);
    window.localStorage.removeItem(DIRTY_SYNC_KEY); // nothing unsynced: no confirmation, the switch just clears
    const server = stubServer();
    const onAuthenticated = vi.fn();
    const realSetItem = Storage.prototype.setItem;
    let cancelled = false;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === DATA_OWNER_KEY && value === userB.id && !cancelled) {
        cancelled = true;
        setEmail(userA.email); // cancel after the diary was cleared, before the owner marker is written
      }
      return realSetItem.call(this, key, value);
    });
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    setEmail(userB.email);
    setPassword();
    submit();
    await server.answer(0);

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(userB));
    expect(cancelled).toBe(true);
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(userB.id);
    expect(useLoggerStore.getState().accountUser).toEqual(userB);
    expect(server.sequence()).toEqual(['login:b@example.com']); // no logout after the switch
    vi.restoreAllMocks();
  });
});
