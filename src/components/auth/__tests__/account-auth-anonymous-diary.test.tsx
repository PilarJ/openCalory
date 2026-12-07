import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccountAuthCard } from '../account-auth-card';
import { useLoggerStore } from '@/stores/logger-store';
import { db } from '@/lib/db/opencalory-db';
import { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY } from '@/lib/auth/data-owner';

/**
 * Same class as the QA finding on PR #3 (round 1): signing in deletes an
 * anonymous Local-Only diary (no account inherits it), so the card must
 * explain that and let the user cancel before anything is deleted.
 */
const account = { id: 'u-a', role: 'user' as const, email: 'a@example.com' };

async function seedAnonymousDiary() {
  window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
  await db.foodLogs.put({
    id: 'log-anonymous',
    date: '2026-12-01',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: 'anonymous entry',
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
}

function fillAndSubmit() {
  fireEvent.change(screen.getByPlaceholderText('E-mail'), { target: { value: account.email } });
  fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'correct horse battery' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('AccountAuthCard with an anonymous local diary', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    useLoggerStore.getState().setAccountState(true, null);
    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, user: account }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('warns before signing in, and Cancel keeps the diary without contacting the server', async () => {
    await seedAnonymousDiary();
    render(<AccountAuthCard />);
    fillAndSubmit();

    expect(await screen.findByTestId('device-data-loss-confirm')).toHaveTextContent(
      'Signing in deletes 1 diary record saved only on this device'
    );
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
    expect(await db.foodLogs.count()).toBe(1);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(ANONYMOUS_LOCAL_OWNER);
  });

  it('signs in and deletes the anonymous diary only after confirmation', async () => {
    await seedAnonymousDiary();
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete and sign in' }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(account));
    expect(await db.foodLogs.count()).toBe(0);
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe(account.id);
  });

  it('signs in directly when there is nothing to lose', async () => {
    const onAuthenticated = vi.fn();
    render(<AccountAuthCard onAuthenticated={onAuthenticated} />);
    fillAndSubmit();
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(account));
    expect(screen.queryByTestId('device-data-loss-confirm')).not.toBeInTheDocument();
  });
});
