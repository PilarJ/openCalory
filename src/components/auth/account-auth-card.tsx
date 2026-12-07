'use client';

import React, { useId, useRef, useState } from 'react';
import { KeyRound, Mail, UserRound } from 'lucide-react';
import { useLoggerStore, type SignedInAccount } from '@/stores/logger-store';
import { ShakeOnError } from '@/components/motion/motion-primitives';
import {
  countDeviceOnlyRecords,
  countDiaryRecords,
  countRecordsLostByRegistering,
  ensureLocalDataOwner,
  isAnonymousLocalDiary,
} from '@/lib/auth/data-owner';
import { DeviceDataLossConfirm } from './device-data-loss-confirm';

type AuthMode = 'login' | 'register';

export interface AccountAuthCardProps {
  onAuthenticated?: (user: SignedInAccount) => void;
  compact?: boolean;
  initialMode?: AuthMode;
}

interface AuthResponse {
  ok?: boolean;
  user?: SignedInAccount;
  error?: string;
  syncKeyRequired?: boolean;
}

/** True when the server confirmed the sign-out (a failed one leaves the session valid). */
async function signOut(): Promise<boolean> {
  try {
    return (await fetch('/api/auth/logout', { method: 'POST' })).ok;
  } catch {
    return false;
  }
}

const SIGN_OUT_FAILED =
  'Signing out failed, so you may still be signed in. Retry signing out before you continue.';

const INPUT_CLASS =
  'w-full h-9 pl-8 pr-3 rounded-xl bg-card border border-border/60 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-border-focus';

/**
 * E-mail + password sign-in / registration for multi-user instances. The very
 * first account takes over the existing single-user data, so the server may
 * ask for the old sync passphrase (syncKeyRequired).
 */
export function AccountAuthCard({
  onAuthenticated,
  compact = false,
  initialMode = 'login',
}: AccountAuthCardProps) {
  const emailId = useId();
  const passwordId = useId();
  const syncKeyId = useId();
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [syncAccessKey, setSyncAccessKey] = useState('');
  const [needsSyncKey, setNeedsSyncKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Shown when registering already created the account but the diary needs a decision first. */
  const [notice, setNotice] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  /** Device-only diary records signing in would delete (awaiting confirmation). */
  const [pendingLoss, setPendingLoss] = useState<{
    records: number;
    anonymous: boolean;
    /** Endpoint to call on confirm: 'login' once registration already created the account. */
    retryMode: AuthMode;
  } | null>(null);
  /**
   * The submit in flight. Editing the form replaces it, so a submit that
   * resumes after an await for an older form raises no confirmation, signs
   * nobody in and leaves the local diary alone.
   */
  /** Set while a rollback sign-out failed; holds what to do once a retry succeeds. */
  const [signOutRetry, setSignOutRetry] = useState<{ resume: () => void } | null>(null);
  /** Same as `signOutRetry !== null`, readable by a submit already queued behind the failed one. */
  const signOutPendingRef = useRef(false);
  const attemptRef = useRef<AbortController | null>(null);
  /**
   * Settles when the latest attempt has finished everything it does, including
   * the sign-out and the diary-owner switch of a cancelled one. A new submit
   * waits for it, so a stale attempt never races the session of a newer one.
   */
  const lastAttemptDoneRef = useRef<Promise<void>>(Promise.resolve());

  const cancelInFlightSubmit = () => {
    attemptRef.current?.abort();
    attemptRef.current = null;
  };

  /** A rollback sign-out failed: the session may still be valid, so block submits until a retry succeeds. */
  const requireSignOutRetry = (resume: () => void = () => undefined) => {
    signOutPendingRef.current = true;
    setError(SIGN_OUT_FAILED);
    setSignOutRetry({ resume });
  };

  const submit = async (confirmedLoss: boolean, endpoint: AuthMode = mode) => {
    if (!email.trim() || !password || isSubmitting || signOutRetry) return;
    const attempt = new AbortController();
    attemptRef.current = attempt;
    const isStale = () => attemptRef.current !== attempt;
    const previousDone = lastAttemptDoneRef.current;
    let markDone: () => void = () => undefined;
    lastAttemptDoneRef.current = new Promise<void>((resolve) => {
      markDone = resolve;
    });
    setIsSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await previousDone; // an older attempt may still be signing out / switching the diary
      if (isStale() || signOutPendingRef.current) return;
      // An account never inherits an anonymous diary, so signing in deletes it:
      // explain that first and let the user cancel.
      if (!confirmedLoss && isAnonymousLocalDiary()) {
        const records = await countDiaryRecords();
        if (isStale()) return;
        if (records > 0) {
          setPendingLoss({ records, anonymous: true, retryMode: endpoint });
          return;
        }
      }
      // A new account never owns a diary that belongs to an account, so ask
      // before creating it: cancelling then leaves no account behind.
      if (!confirmedLoss && endpoint === 'register') {
        const records = await countRecordsLostByRegistering();
        if (isStale()) return;
        if (records > 0) {
          setPendingLoss({ records, anonymous: false, retryMode: endpoint });
          return;
        }
      }
      setPendingLoss(null);
      const body =
        endpoint === 'register'
          ? { email: email.trim(), password, ...(needsSyncKey ? { syncAccessKey } : {}) }
          : { email: email.trim(), password };
      const res = await fetch(`/api/auth/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: attempt.signal,
      });
      const data = (await res.json().catch(() => ({}))) as AuthResponse;
      if (isStale()) {
        // The server may have signed in already: undo it, the user asked for something else.
        if (res.ok && !(await signOut())) requireSignOutRetry();
        return;
      }
      if (!res.ok || !data.user) {
        if (data.syncKeyRequired) setNeedsSyncKey(true);
        setError(data.error || 'Sign-in failed. Please try again.');
        return;
      }
      // Only the server knows which account signed in. If switching the local
      // diary to it deletes changes the server does not have (another account's
      // unsynced entries), sign out again before anything syncs, explain the
      // loss and sign in again only after the user confirmed it.
      if (!confirmedLoss) {
        const records = await countDeviceOnlyRecords(data.user);
        if (isStale() || records > 0) {
          const signedOut = await signOut();
          if (isStale()) {
            if (!signedOut) requireSignOutRetry();
            return;
          }
          const explainLoss = () => {
            // The account exists now: registering again would fail (409), so the
            // form switches to sign-in (credentials stay filled) and says why.
            if (endpoint === 'register') {
              setMode('login');
              setNotice(
                'Your account was created, but you are not signed in yet and your diary on this device is unchanged. Sign in with the same e-mail and password to continue.'
              );
            }
            setPendingLoss({ records, anonymous: false, retryMode: 'login' });
          };
          if (!signedOut) {
            // The session may still be valid: say so, and only explain the
            // loss once a retry confirmed the sign-out.
            requireSignOutRetry(explainLoss);
            return;
          }
          explainLoss();
          return;
        }
      }
      setPassword('');
      setSyncAccessKey('');
      if (isStale()) {
        // Last chance to cancel: nothing was switched yet, so just undo the session.
        if (!(await signOut())) requireSignOutRetry();
        return;
      }
      // Commit point: from here the diary switches to this account and the
      // attempt always completes, even if the form is edited meanwhile. Undoing
      // the session after the switch would leave the diary of an account that
      // is not signed in.
      await ensureLocalDataOwner(data.user);
      const store = useLoggerStore.getState();
      store.setAccountState(true, data.user);
      store.setSyncAuthLocked(false);
      onAuthenticated?.(data.user);
    } catch (err: unknown) {
      if (isStale()) return; // cancelled by a form edit (AbortError)
      setError(err instanceof Error ? err.message : 'Unable to reach the server.');
    } finally {
      markDone();
      if (!isStale()) {
        attemptRef.current = null;
        setIsSubmitting(false);
      }
    }
  };

  const retrySignOut = async () => {
    const retry = signOutRetry;
    if (!retry || isSubmitting) return;
    setIsSubmitting(true);
    const signedOut = await signOut();
    setIsSubmitting(false);
    if (!signedOut) return;
    signOutPendingRef.current = false;
    setSignOutRetry(null);
    setError(null);
    retry.resume();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submit(false);
  };

  /**
   * A pending confirmation, like a submit still in flight, belongs to the
   * request it was raised for. Once the form changes (mode or credentials) it
   * would send a different request, so dismiss it and cancel the submit;
   * submitting again re-checks for the new one.
   */
  const editForm = (apply: () => void) => {
    apply();
    cancelInFlightSubmit();
    setPendingLoss(null);
    setNotice(null);
    setIsSubmitting(false);
    // The failed sign-out still has to be retried, but its follow-up belonged to the old form.
    setSignOutRetry((retry) => (retry ? { resume: () => undefined } : null));
  };

  const isRegister = mode === 'register';
  const pendingIsRegister = pendingLoss?.retryMode === 'register';

  return (
    <form
      onSubmit={handleSubmit}
      className={
        compact
          ? 'bg-surface-sub border border-border/50 rounded-xl p-3 space-y-2.5'
          : 'bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3'
      }
      data-testid="account-auth-card"
    >
      <div className="flex items-start gap-2.5">
        <div className="w-7 h-7 rounded-xl bg-card flex items-center justify-center text-[var(--neutral-over)] shrink-0 border border-border/50">
          <UserRound className="w-3.5 h-3.5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-foreground">
            {isRegister ? 'Create your account' : 'Sign in to your account'}
          </p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            Each account sees only its own diary, goals and weight.
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor={emailId} className="sr-only">
          E-mail
        </label>
        <div className="relative">
          <Mail
            className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            id={emailId}
            type="email"
            value={email}
            onChange={(e) => editForm(() => setEmail(e.target.value))}
            placeholder="E-mail"
            autoComplete="email"
            required
            disabled={isSubmitting}
            className={INPUT_CLASS}
          />
        </div>
        <label htmlFor={passwordId} className="sr-only">
          Password
        </label>
        <div className="relative">
          <KeyRound
            className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            id={passwordId}
            type="password"
            value={password}
            onChange={(e) => editForm(() => setPassword(e.target.value))}
            placeholder={isRegister ? 'Password (min. 10 characters)' : 'Password'}
            autoComplete={isRegister ? 'new-password' : 'current-password'}
            required
            disabled={isSubmitting}
            className={INPUT_CLASS}
          />
        </div>
        {isRegister && needsSyncKey && (
          <>
            <label htmlFor={syncKeyId} className="text-[11px] text-muted-foreground block">
              The first account takes over the existing data. Enter the current sync passphrase.
            </label>
            <div className="relative">
              <KeyRound
                className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id={syncKeyId}
                type="password"
                value={syncAccessKey}
                onChange={(e) => editForm(() => setSyncAccessKey(e.target.value))}
                placeholder="Sync passphrase"
                autoComplete="off"
                disabled={isSubmitting}
                className={INPUT_CLASS}
              />
            </div>
          </>
        )}
      </div>

      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() =>
            editForm(() => {
              setMode(isRegister ? 'login' : 'register');
              setError(null);
            })
          }
          className="text-[11px] font-medium text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
        >
          {isRegister ? 'I already have an account' : 'Create an account'}
        </button>
        <button
          type="submit"
          disabled={isSubmitting || !email.trim() || !password}
          className="touch-target tactile-press h-9 px-4 rounded-full text-xs font-semibold bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-50 shrink-0"
        >
          {isSubmitting ? 'Please wait...' : isRegister ? 'Create account' : 'Sign in'}
        </button>
      </div>

      {pendingLoss !== null && (
        <DeviceDataLossConfirm
          records={pendingLoss.records}
          action={pendingIsRegister ? 'Creating an account' : 'Signing in'}
          reason={
            pendingLoss.anonymous
              ? 'This diary was started in Local-Only Mode without an account and is never attached to one.'
              : 'They belong to the diary used here before and were not synced to the server yet; another account never inherits them.'
          }
          confirmLabel={pendingIsRegister ? 'Delete and create account' : 'Delete and sign in'}
          cancelLabel="Cancel"
          onConfirm={() => void submit(true, pendingLoss.retryMode)}
          onCancel={() => setPendingLoss(null)}
        />
      )}

      {notice && (
        <p className="text-[11px] text-muted-foreground" role="status" data-testid="account-created-notice">
          {notice}
        </p>
      )}

      {signOutRetry && (
        <button
          type="button"
          onClick={() => void retrySignOut()}
          disabled={isSubmitting}
          className="h-8 px-3 rounded-xl border border-border/60 text-xs font-medium"
        >
          Retry signing out
        </button>
      )}
      {error && (
        <ShakeOnError shakeKey={error}>
          <p className="text-[11px] text-[var(--neutral-over)]" role="status">
            {error}
          </p>
        </ShakeOnError>
      )}
    </form>
  );
}
