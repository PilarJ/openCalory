'use client';

import React, { useEffect, useState } from 'react';
import { KeyRound, LogOut, ShieldCheck, UserRound } from 'lucide-react';
import { useLoggerStore } from '@/stores/logger-store';
import { AccountAuthCard } from '@/components/auth/account-auth-card';
import { DeviceDataLossConfirm } from '@/components/auth/device-data-loss-confirm';
import { clearLocalUserData, countDeviceOnlyRecords } from '@/lib/auth/data-owner';
import { db } from '@/lib/db/opencalory-db';
import { isCloudSyncEnabled, syncWithCentralDb } from '@/lib/db/cloud-sync';

interface TokenInfo {
  id: string;
  scope: 'shortcut' | 'mcp';
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface AdminUserRow {
  id: string;
  email: string;
  role: 'admin' | 'user';
  blocked: boolean;
}

const BUTTON =
  'touch-target tactile-press h-8 px-3 rounded-full text-[11px] font-semibold border border-border/60 bg-card text-foreground hover:bg-surface-sub disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json().catch(() => ({}))) as T;
}

/** Loads a JSON list whenever `reloadKey` changes; state is only set after the fetch. */
function useJsonList<T>(url: string, field: string, reloadKey: number) {
  const [items, setItems] = useState<T[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(url, { cache: 'no-store' })
      .then(async (res) => {
        const data = await readJson<Record<string, unknown>>(res);
        if (cancelled) return;
        if (res.ok) {
          setItems((data[field] as T[] | undefined) ?? []);
          setLoadError(null);
        } else {
          setLoadError(typeof data.error === 'string' ? data.error : 'Could not load');
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError('Could not reach the server');
      });
    return () => {
      cancelled = true;
    };
  }, [url, field, reloadKey]);
  return { items, loadError };
}

function formatDate(ms: number | null): string {
  return ms ? new Date(ms).toLocaleDateString() : 'never';
}

function ApiTokensSection() {
  const [reloadKey, setReloadKey] = useState(0);
  const { items: tokens, loadError } = useJsonList<TokenInfo>('/api/account/tokens', 'tokens', reloadKey);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  const load = () => setReloadKey((k) => k + 1);

  const create = async () => {
    setError(null);
    const res = await fetch('/api/account/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'shortcut', label: 'Apple Health shortcut' }),
    });
    const data = await readJson<{ token?: string; error?: string }>(res);
    if (!res.ok || !data.token) {
      setError(data.error ?? 'Could not create a token');
      return;
    }
    setNewToken(data.token);
    load();
  };

  const revoke = async (id: string) => {
    const res = await fetch(`/api/account/tokens?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) setError('Could not revoke the token');
    load();
  };

  return (
    <div className="space-y-2" data-testid="account-tokens">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <KeyRound className="w-3.5 h-3.5" aria-hidden="true" /> Apple Health API tokens
        </p>
        <button type="button" className={BUTTON} onClick={() => void create()}>
          New token
        </button>
      </div>
      {newToken && (
        <div className="rounded-xl border border-border/60 bg-surface-sub p-2 space-y-1">
          <p className="text-[11px] text-muted-foreground">
            Copy it now into the shortcut&apos;s Authorization header (Bearer). It is not shown again.
          </p>
          <code className="block text-[11px] break-all select-all text-foreground">{newToken}</code>
        </div>
      )}
      {tokens.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">No tokens yet.</p>
      ) : (
        <ul className="space-y-1">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="min-w-0 truncate text-foreground">
                {t.label || t.scope} · {t.scope} · last used {formatDate(t.lastUsedAt)}
              </span>
              <button type="button" className={BUTTON} onClick={() => void revoke(t.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-[11px] text-[var(--neutral-over)]" role="status">{error}</p>}
    </div>
  );
}

function AdminUsersSection({ selfId }: { selfId: string }) {
  const [reloadKey, setReloadKey] = useState(0);
  const { items: users, loadError } = useJsonList<AdminUserRow>('/api/admin/users', 'users', reloadKey);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? loadError;
  const load = () => setReloadKey((k) => k + 1);

  const act = async (request: Promise<Response>) => {
    setError(null);
    const res = await request;
    if (!res.ok) setError((await readJson<{ error?: string }>(res)).error ?? 'Action failed');
    setPendingDelete(null);
    load();
  };

  return (
    <div className="space-y-2" data-testid="admin-users">
      <p className="text-xs font-semibold text-foreground flex items-center gap-1.5">
        <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" /> Users (admin)
      </p>
      <ul className="space-y-1">
        {users.map((u) => (
          <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="min-w-0 truncate text-foreground">
              {u.email} · {u.role}
              {u.blocked ? ' · blocked' : ''}
            </span>
            {u.id !== selfId && (
              <span className="flex gap-1.5">
                <button
                  type="button"
                  className={BUTTON}
                  onClick={() =>
                    void act(
                      fetch('/api/admin/users', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ id: u.id, blocked: !u.blocked }),
                      })
                    )
                  }
                >
                  {u.blocked ? 'Unblock' : 'Block'}
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  onClick={() =>
                    pendingDelete === u.id
                      ? void act(fetch(`/api/admin/users?id=${encodeURIComponent(u.id)}`, { method: 'DELETE' }))
                      : setPendingDelete(u.id)
                  }
                >
                  {pendingDelete === u.id ? 'Confirm delete' : 'Delete'}
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="text-[11px] text-[var(--neutral-over)]" role="status">{error}</p>}
    </div>
  );
}

/** Settings card: account status, sign-out, personal API tokens, admin user list. */
export function AccountCard() {
  const accountsEnabled = useLoggerStore((s) => s.accountsEnabled);
  const accountUser = useLoggerStore((s) => s.accountUser);
  const [isSigningOut, setIsSigningOut] = useState(false);
  /** Unsynced records signing out would delete (awaiting confirmation). */
  const [pendingLoss, setPendingLoss] = useState<number | null>(null);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const signOut = async (confirmedLoss: boolean) => {
    setIsSigningOut(true);
    setSignOutError(null);
    // Push pending local changes first; they would be lost with the local copy.
    if (isCloudSyncEnabled()) await syncWithCentralDb(db).catch(() => {});
    // Still not on the server (offline, sync failed): explain and let the user cancel.
    if (!confirmedLoss) {
      let records: number;
      try {
        records = await countDeviceOnlyRecords(null);
      } catch {
        // Unknown loss is not "no loss": keep the diary and stay signed in.
        setSignOutError('Could not check this device for unsynced records. Nothing was deleted; please try again.');
        setIsSigningOut(false);
        return;
      }
      if (records > 0) {
        setPendingLoss(records);
        setIsSigningOut(false);
        return;
      }
    }
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      // Clear even if the request failed: the next person must not see this diary.
      await clearLocalUserData();
      window.location.reload();
    }
  };

  return (
    <section
      className="bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3"
      data-testid="account-card"
      aria-labelledby="account-card-title"
    >
      <h2 id="account-card-title" className="text-sm font-bold text-foreground flex items-center gap-2">
        <UserRound className="w-4 h-4" aria-hidden="true" /> Account
      </h2>

      {!accountsEnabled && (
        <>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            This instance runs in single-user mode. Creating the first account turns on accounts:
            it becomes the admin and takes over the existing data. Others then register their own
            account and see only their own data.
          </p>
          <AccountAuthCard initialMode="register" onAuthenticated={() => window.location.reload()} />
        </>
      )}

      {accountsEnabled && !accountUser && <AccountAuthCard />}

      {accountsEnabled && accountUser && (
        <>
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-foreground min-w-0 truncate">
              Signed in as <strong>{accountUser.email}</strong>
              {accountUser.role === 'admin' ? ' (admin)' : ''}
            </p>
            <button
              type="button"
              className={`${BUTTON} shrink-0 whitespace-nowrap`}
              onClick={() => void signOut(false)}
              disabled={isSigningOut}
            >
              <LogOut className="w-3.5 h-3.5 inline mr-1" aria-hidden="true" />
              Sign out
            </button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Signing out removes this account&apos;s data from this device; it stays on the server.
          </p>
          {signOutError && (
            <p className="text-[11px] text-[var(--neutral-over)]" role="status">
              {signOutError}
            </p>
          )}
          {pendingLoss !== null && (
            <DeviceDataLossConfirm
              records={pendingLoss}
              action="Signing out"
              reason="They were not synced to the server yet, so they would be lost."
              confirmLabel="Delete and sign out"
              cancelLabel="Cancel"
              onConfirm={() => void signOut(true)}
              onCancel={() => setPendingLoss(null)}
            />
          )}
          <ApiTokensSection />
          {accountUser.role === 'admin' && <AdminUsersSection selfId={accountUser.id} />}
        </>
      )}
    </section>
  );
}
