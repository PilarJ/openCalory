import 'fake-indexeddb/auto';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { db } from '@/lib/db/opencalory-db';
import { isLocalOnlyMode, setUserLocalOnly, setServerLocalOnlyFlag } from '@/lib/config/local-only';
import { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY } from '@/lib/auth/data-owner';
import { LocalOnlyCard } from '../local-only-card';
import { OnboardingWizard } from '@/components/onboarding/onboarding-wizard';
import { AppBootGate } from '@/components/shell/app-boot-gate';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

/** #6: a failed or blocked diary check is explained, retryable and changes nothing. */
async function seedAnonymousDiary() {
  await db.foodLogs.put({
    id: 'log-1',
    date: '2026-11-15',
    mealSlot: 'lunch',
    foodId: 'staple:chicken',
    name: 'Synthetic entry',
    source: 'staple',
    amount: 100,
    unit: 'g',
    nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0, micros: {} },
    createdAt: 1,
  } as never);
  window.localStorage.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
}

function failCountOnce() {
  return vi.spyOn(db.table('foodLogs'), 'count').mockRejectedValueOnce(new Error('count failed'));
}

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
  window.localStorage.clear();
  setServerLocalOnlyFlag(false, { silent: true });
  setUserLocalOnly(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ authRequired: true, authenticated: false, accountsEnabled: true, user: null }), { status: 200 }))
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setUserLocalOnly(false);
});

describe('Settings: leaving Local-Only Mode', () => {
  it('explains a failed diary count, keeps mode and diary, and retries', async () => {
    await seedAnonymousDiary();
    failCountOnce();
    render(<LocalOnlyCard />);
    fireEvent.click(screen.getByRole('switch', { name: 'Local-Only Mode' }));

    expect(await screen.findByTestId('local-only-check-failed')).toHaveTextContent(/nothing was deleted/);
    expect(isLocalOnlyMode()).toBe(true);
    expect(await db.foodLogs.count()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    // The retry reaches the explicit decision about the non-empty anonymous diary.
    expect(await screen.findByTestId('device-data-loss-confirm')).toBeInTheDocument();
    expect(screen.queryByTestId('local-only-check-failed')).toBeNull();
    expect(isLocalOnlyMode()).toBe(true);
  });
});

describe('Onboarding: choosing Standard Mode', () => {
  it('explains why a non-empty anonymous diary blocks Standard Mode', async () => {
    await seedAnonymousDiary();
    render(<OnboardingWizard open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Standard/i }));

    expect(await screen.findByTestId('onboarding-local-only-notice')).toHaveTextContent(/Decide in Settings/);
    expect(isLocalOnlyMode()).toBe(true);
    expect(await db.foodLogs.count()).toBe(1);
  });

  it('explains a failed diary count and offers Retry', async () => {
    await seedAnonymousDiary();
    failCountOnce();
    render(<OnboardingWizard open onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Standard/i }));

    expect(await screen.findByTestId('onboarding-local-only-notice')).toHaveTextContent(/Could not check/);
    expect(isLocalOnlyMode()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('onboarding-local-only-notice')).toHaveTextContent(/Decide in Settings/));
  });
});

describe('Boot gate: Continue in Local-Only Mode', () => {
  it('explains a failed diary count, stays locked and retries', async () => {
    setUserLocalOnly(false);
    window.localStorage.setItem(DATA_OWNER_KEY, 'u-a');
    await seedAnonymousDiary();
    window.localStorage.setItem(DATA_OWNER_KEY, 'u-a');
    failCountOnce();
    render(
      <AppBootGate forceGate>
        <div data-testid="diary-page" />
      </AppBootGate>
    );
    fireEvent.click(await screen.findByText('Continue in Local-Only Mode', {}, { timeout: 3000 }));

    expect(await screen.findByTestId('boot-local-only-error')).toBeInTheDocument();
    expect(screen.queryByTestId('diary-page')).toBeNull();
    expect(await db.foodLogs.count()).toBe(1);

    fireEvent.click(screen.getByText('Retry Local-Only Mode'));
    await waitFor(() => expect(screen.queryByTestId('boot-local-only-error')).toBeNull());
  });
});
