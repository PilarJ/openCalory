import 'fake-indexeddb/auto';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  act,
  waitFor,
  cleanup,
} from '@testing-library/react';
import { AppBootGate } from '../app-boot-gate';
import { AppShell } from '../app-shell';
import { QuickActionDock } from '../quick-action-dock';
import { CommandPalette } from '../command-palette';
import { RuntimeConfigProvider } from '@/components/config/runtime-config-provider';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { LocalOnlyCard } from '@/components/settings/local-only-card';
import { OnboardingWizard } from '@/components/onboarding/onboarding-wizard';
import SettingsPage from '@/app/settings/page';
import {
  FoodSearchDrawer,
  clearOnlineSearchCache,
} from '@/components/logging/food-search-drawer';
import { CustomFoodModal } from '@/components/recipes/custom-food-modal';
import { AddBarcodeProductModal } from '@/components/scanner/add-barcode-product-modal';
import { lookupBarcodeWaterfall } from '@/hooks/use-barcode-lookup';
import { useLoggerStore } from '@/stores/logger-store';
import { setCloudSyncEnabledForTests } from '@/lib/db/cloud-sync';
import {
  isUserLocalOnly,
  isLocalOnlyMode,
  isOnlineFoodSearchAllowed,
  setServerLocalOnlyFlag,
  setUserLocalOnly,
  setAllowOnlineFoodSearchInLocalOnly,
} from '@/lib/config/local-only';
import * as clientCatalog from '@/lib/foods/client-catalog';
import type { FoodItem } from '@/types/nutrition';

vi.mock('@/lib/foods/client-catalog', async () => {
  const actual = await vi.importActual<typeof import('@/lib/foods/client-catalog')>(
    '@/lib/foods/client-catalog'
  );
  return {
    ...actual,
    initClientCatalog: vi.fn(),
    getCatalogSyncState: vi.fn(() => ({ status: 'ready' as const, foodCount: 0 })),
    subscribeCatalogSync: vi.fn(() => () => {}),
    searchClientCatalog: vi.fn(async () => ({
      items: [] as FoodItem[],
      source: 'opfs' as const,
    })),
    lookupClientCatalogBarcode: vi.fn(async () => null),
    resolveClientLegacyIds: vi.fn(async () => new Map<string, FoodItem>()),
  };
});

describe('Local-Only Mode boot bypass, settings re-auth, and UI gating', () => {
  beforeEach(() => {
    delete process.env.LOCAL_ONLY;
    delete process.env.NEXT_PUBLIC_LOCAL_ONLY;
    setServerLocalOnlyFlag(false);
    setUserLocalOnly(false);
    setAllowOnlineFoodSearchInLocalOnly(false);
    setCloudSyncEnabledForTests(false);
    window.localStorage.clear();
    clearOnlineSearchCache();
    useLoggerStore.setState({
      syncAuthLocked: false,
      isCommandPaletteOpen: false,
      searchInitialQuery: '',
    });
    vi.mocked(clientCatalog.searchClientCatalog).mockResolvedValue({
      items: [],
      source: 'opfs',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setServerLocalOnlyFlag(false);
    setUserLocalOnly(false);
    setAllowOnlineFoodSearchInLocalOnly(false);
    setCloudSyncEnabledForTests(false);
    window.localStorage.clear();
  });

  it('shows Continue in Local-Only Mode on SYNC_ACCESS_KEY lock screen, reveals app, and hides AI actions', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ authRequired: true, authenticated: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AppBootGate forceGate>
        <div data-testid="unlocked-app">
          <QuickActionDock open onAction={vi.fn()} onClose={vi.fn()} />
          <CommandPalette />
        </div>
      </AppBootGate>
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(650);
    });

    expect(screen.getByTestId('boot-sync-gate-card')).toBeInTheDocument();
    expect(screen.queryByTestId('unlocked-app')).not.toBeInTheDocument();

    const bypassBtn = screen.getByRole('button', {
      name: /continue in local-only mode/i,
    });
    expect(bypassBtn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(bypassBtn);
      // Starting the anonymous diary reads IndexedDB (empty-diary check), which settles outside fake timers.
      await vi.waitFor(() => expect(isUserLocalOnly()).toBe(true));
    });

    expect(isUserLocalOnly()).toBe(true);
    expect(isLocalOnlyMode()).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });

    expect(screen.queryByTestId('boot-splash-overlay')).not.toBeInTheDocument();
    expect(screen.getByTestId('unlocked-app')).toBeInTheDocument();
    expect(useLoggerStore.getState().syncAuthLocked).toBe(false);

    // QuickActionDock hides AI Meal Scan while keeping Barcode, Quick Search, Quick Add
    expect(screen.queryByRole('button', { name: /ai meal scan/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /barcode scan/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /quick search/i })).toBeInTheDocument();

    // CommandPalette hides AI Meal Photo Scan & AI Meal Ideas
    act(() => {
      useLoggerStore.getState().setCommandPaletteOpen(true);
    });
    expect(screen.queryByText(/ai meal photo scan/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ai meal ideas/i)).not.toBeInTheDocument();
    expect(screen.getByText(/search food database/i)).toBeInTheDocument();
  });

  it('skips /api/auth/sync-session on boot when serverLocalOnly is provided via RuntimeConfigProvider', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <RuntimeConfigProvider serverLocalOnly>
        <AppBootGate forceGate>
          <div data-testid="local-only-app">Ready</div>
        </AppBootGate>
      </RuntimeConfigProvider>
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(650);
    });
    expect(screen.getByText(/local-only mode/i)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(screen.getByTestId('local-only-app')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hydrates without mismatch when in-app Local-Only Mode is active on reload, then transitions to Local-Only Mode without fetching sync-session', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onRecoverableError = vi.fn();

    // 1. Server render (no localStorage, server LOCAL_ONLY unset -> renders "Checking Cloud Sync...")
    const serverHtml = renderToString(
      <AppBootGate forceGate>
        <div data-testid="hydrated-local-app">Hydrated Ready</div>
      </AppBootGate>
    );
    expect(serverHtml).toContain('Checking Cloud Sync...');

    // 2. Client has in-app Local-Only enabled in localStorage on reload
    setUserLocalOnly(true);

    const container = document.createElement('div');
    container.innerHTML = serverHtml;
    document.body.appendChild(container);

    let root: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        root = hydrateRoot(
          container,
          <AppBootGate forceGate>
            <div data-testid="hydrated-local-app">Hydrated Ready</div>
          </AppBootGate>,
          { onRecoverableError }
        );
      });

      // Zero hydration mismatches during initial client hydration
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      // Effect immediately updates status label to "Local-Only Mode" before waitMinHold finishes
      expect(container.textContent).toContain('Local-Only Mode');
      expect(fetchMock).not.toHaveBeenCalled();

      // Advance past hold + confirm beat + dissolve -> reveals app cleanly
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1450);
      });
      expect(
        container.querySelector('[data-testid="hydrated-local-app"]')
      ).not.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    }
  });

  it('Review Focus #3: toggling Local-Only OFF in LocalOnlyCard re-checks /api/auth/sync-session and locks syncAuthLocked when unauthenticated', async () => {
    setUserLocalOnly(true);
    useLoggerStore.setState({ syncAuthLocked: false });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ authRequired: true, authenticated: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<LocalOnlyCard />);

    expect(screen.getByText(/change .* at any time/i)).toBeInTheDocument();
    const localToggle = screen.getByRole('switch', { name: /local-only mode/i });
    expect(localToggle).toHaveAttribute('aria-checked', 'true');

    // Online food search sub-toggle is visible while Local-Only is active
    const onlineToggle = screen.getByRole('switch', {
      name: /online food/i,
    });
    expect(onlineToggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(localToggle);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/sync-session',
        expect.objectContaining({ method: 'GET', cache: 'no-store' })
      );
      expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
      expect(isLocalOnlyMode()).toBe(false);
    });
  });

  it('Review Focus #3: AppShell does NOT call /api/db/sync when syncAuthLocked is true on Local-Only toggle-off or focus/visibilitychange, and resumes syncing after unlock', async () => {
    setCloudSyncEnabledForTests(true);
    setUserLocalOnly(true);
    useLoggerStore.setState({ syncAuthLocked: false });

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/sync-session') {
        return new Response(
          JSON.stringify({ authRequired: true, authenticated: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/db/sync') {
        return new Response(
          JSON.stringify({
            ok: true,
            configured: true,
            mode: 'local',
            label: 'Local SQLite',
            tables: {},
            counts: {
              foodLogs: 0,
              foodsCache: 0,
              customRecipes: 0,
              userGoals: 0,
              weightLogs: 0,
              pinnedFoods: 0,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AppShell>
        <LocalOnlyCard />
      </AppShell>
    );

    const getSyncCalls = () =>
      fetchMock.mock.calls.filter(([req]) => String(req).includes('/api/db/sync'));

    // While Local-Only Mode is active, AppShell never calls /api/db/sync
    expect(getSyncCalls()).toHaveLength(0);

    // Toggle Local-Only OFF while unauthenticated
    fireEvent.click(screen.getByRole('switch', { name: /local-only mode/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/sync-session',
        expect.objectContaining({ method: 'GET', cache: 'no-store' })
      );
      expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
      expect(isLocalOnlyMode()).toBe(false);
      expect(screen.getByTestId('sync-auth-modal')).toBeInTheDocument();
    });

    // Still zero calls to /api/db/sync after toggling off
    expect(getSyncCalls()).toHaveLength(0);

    // Window focus and visibilitychange while syncAuthLocked === true MUST NOT call /api/db/sync
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getSyncCalls()).toHaveLength(0);

    // Once unlocked (syncAuthLocked: true -> false), AppShell resumes syncing cleanly
    act(() => {
      useLoggerStore.getState().setSyncAuthLocked(false);
    });

    await waitFor(() => {
      expect(getSyncCalls().length).toBeGreaterThanOrEqual(1);
    });
  });

  it('Review Focus #3: OnboardingWizard Step 1 switching from Local-Only to Standard Mode checks /api/auth/sync-session and locks syncAuthLocked when unauthenticated', async () => {
    setUserLocalOnly(true);
    useLoggerStore.setState({ syncAuthLocked: false });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ authRequired: true, authenticated: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<OnboardingWizard open onClose={vi.fn()} />);

    const localBtn = screen.getByRole('button', { name: /local-only mode/i });
    const standardBtn = screen.getByRole('button', { name: /standard mode/i });
    expect(localBtn).toHaveAttribute('aria-pressed', 'true');
    expect(standardBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(standardBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/sync-session',
        expect.objectContaining({ method: 'GET', cache: 'no-store' })
      );
      expect(useLoggerStore.getState().syncAuthLocked).toBe(true);
      expect(isLocalOnlyMode()).toBe(false);
    });
  });

  it('shows read-only server badge in LocalOnlyCard when locked by server env', () => {
    setServerLocalOnlyFlag(true);
    render(<LocalOnlyCard />);

    expect(screen.getByTestId('local-only-server-badge')).toBeInTheDocument();
    expect(
      screen.queryByRole('switch', { name: /local-only mode/i })
    ).not.toBeInTheDocument();
    // Online food search sub-toggle still works in server-locked Local-Only mode
    expect(screen.getByRole('switch', { name: /online food/i })).toBeInTheDocument();
  });

  it('FoodSearchDrawer skips online search when Local-Only blocks it and resumes when allowOnlineFoodSearch is enabled', async () => {
    setUserLocalOnly(true);
    setAllowOnlineFoodSearchInLocalOnly(false);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              id: 'off:999',
              source: 'off',
              accuracyTier: 2,
              name: 'Online Match Quinoa',
              basis: 'per100g',
              servingSize: 100,
              servingUnit: 'g',
              nutrientsPerBasis: { calories: 120, protein: 4, carbs: 21, fat: 2 },
              updatedAt: 1000,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<FoodSearchDrawer open onClose={vi.fn()} searchDebounceMs={0} />);

    const input = screen.getByPlaceholderText(/search/i);
    fireEvent.change(input, { target: { value: 'quinoa special' } });

    await waitFor(() => {
      expect(clientCatalog.searchClientCatalog).toHaveBeenCalled();
    });

    // Wait a tick to ensure no online fetch is scheduled
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /search online/i })).not.toBeInTheDocument();

    // Now allow online food search while staying in Local-Only Mode
    act(() => {
      setAllowOnlineFoodSearchInLocalOnly(true);
    });
    expect(isLocalOnlyMode()).toBe(true);
    expect(isOnlineFoodSearchAllowed()).toBe(true);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/foods/search?'),
        expect.anything()
      );
    });
  });

  it('lookupBarcodeWaterfall skips online barcode fetch when Local-Only disables online search and resumes when enabled', async () => {
    setUserLocalOnly(true);
    setAllowOnlineFoodSearchInLocalOnly(false);

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'missing' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const blockedRes = await lookupBarcodeWaterfall('0012345678905');
    expect(blockedRes).toEqual({ status: 'offline-miss', barcode: '0012345678905' });
    expect(fetchMock).not.toHaveBeenCalled();

    setAllowOnlineFoodSearchInLocalOnly(true);
    const allowedRes = await lookupBarcodeWaterfall('0012345678905');
    expect(fetchMock).toHaveBeenCalledWith('/api/foods/barcode/0012345678905');
    expect(allowedRes).toEqual({ status: 'missing', barcode: '0012345678905' });
  });

  it('hides AI Label OCR buttons in CustomFoodModal and AddBarcodeProductModal during Local-Only Mode', () => {
    setUserLocalOnly(true);

    const { unmount } = render(
      <CustomFoodModal open onClose={vi.fn()} onSaved={vi.fn()} />
    );
    expect(
      screen.queryByRole('button', { name: /scan nutrition label/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('ocr-file-input')).not.toBeInTheDocument();
    unmount();

    render(
      <AddBarcodeProductModal
        open
        barcode="0012345678905"
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    expect(
      screen.queryByRole('button', { name: /scan nutrition label/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('ocr-file-input')).not.toBeInTheDocument();
  });

  it('SettingsPage hides Cloud Sync, AI Vision, and Apple Health cards while Local-Only Mode is active', () => {
    setUserLocalOnly(true);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ configured: false, connected: false, lastSyncedAt: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ThemeProvider>
        <SettingsPage />
      </ThemeProvider>
    );

    expect(screen.getByTestId('local-only-card')).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /cloud sync & storage/i })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /ai meal & label scanning/i })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /apple health/i })
    ).not.toBeInTheDocument();
  });
});
