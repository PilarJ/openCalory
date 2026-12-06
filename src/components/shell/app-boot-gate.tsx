"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { BootSplashOverlay, type BootOverlayMode } from "./boot-splash-overlay";
import { useLoggerStore } from "@/stores/logger-store";
import { db } from "@/lib/db/opencalory-db";
import { isCloudSyncEnabled, syncWithCentralDb } from "@/lib/db/cloud-sync";
import {
  countDeviceOnlyRecords,
  ensureLocalDataOwner,
  getLocalAccountOwner,
  isAnonymousLocalDiary,
  startAnonymousLocalData,
} from "@/lib/auth/data-owner";
import type { SignedInAccount } from "@/stores/logger-store";
import {
  isEnvLocalOnly,
  isLocalOnlyMode,
  setUserLocalOnly,
} from "@/lib/config/local-only";

type BootPhase = "checking" | "locked" | "confirmed" | "revealing" | "ready";

export interface AppBootGateProps {
  children: React.ReactNode;
  /** Testing hook to run the boot gate inside jsdom unit tests. */
  forceGate?: boolean;
}

function isJsdomEnvironment(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

/**
 * Root-level boot & Cloud Sync access gate.
 * Runs on every fresh app open / direct URL load across all routes so no page
 * content mounts until Cloud Sync access is verified, then reveals the page
 * with an authored dissolve transition.
 */
export function AppBootGate({ children, forceGate = false }: AppBootGateProps) {
  const bypassInTests = !forceGate && isJsdomEnvironment();
  const [phase, setPhase] = useState<BootPhase>(
    bypassInTests ? "ready" : "checking"
  );
  const [statusLabel, setStatusLabel] = useState(() =>
    isEnvLocalOnly() ? "Local-Only Mode" : "Checking Cloud Sync..."
  );
  /** Records "Continue in Local-Only Mode" would delete, awaiting confirmation. */
  const [localOnlyLoss, setLocalOnlyLoss] = useState<number | null>(null);
  /** The diary check or wipe failed while continuing in Local-Only Mode. */
  const [localOnlyError, setLocalOnlyError] = useState(false);
  const timersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const isMountedRef = useRef(true);

  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      if (isMountedRef.current) fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  const prefersReducedMotion = useCallback(() => {
    return (
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    );
  }, []);

  const revealApp = useCallback(
    (confirmedLabel: string) => {
      const reduced = prefersReducedMotion();
      setStatusLabel(confirmedLabel);
      setPhase("confirmed");

      const confirmBeatMs = reduced ? 60 : 240;
      const dissolveMs = reduced ? 130 : 440;

      scheduleTimer(() => {
        setPhase("revealing");
        scheduleTimer(() => {
          setPhase("ready");
        }, dissolveMs);
      }, confirmBeatMs);
    },
    [prefersReducedMotion, scheduleTimer]
  );

  /**
   * Reveals the local workspace only when it belongs to no account or to the
   * account the server just confirmed (`verifiedUserId`). Otherwise another
   * account's diary would be shown, and synced, on a shared device: lock and
   * ask for sign-in instead.
   */
  const revealLocalData = useCallback(
    (confirmedLabel: string, verifiedUserId: string | null = null): boolean => {
      const owner = getLocalAccountOwner();
      if (owner === null || owner === verifiedUserId) {
        revealApp(confirmedLabel);
        return true;
      }
      const store = useLoggerStore.getState();
      store.setAccountState(true, null);
      store.setSyncAuthLocked(true);
      setStatusLabel("Sign-in Required");
      setPhase("locked");
      return false;
    },
    [revealApp]
  );

  useEffect(() => {
    isMountedRef.current = true;
    const timers = timersRef.current;
    if (bypassInTests) {
      return () => {
        isMountedRef.current = false;
      };
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = scheduleTimer(() => controller.abort(), 3000);

    async function verifyAccess() {
      const reduced = prefersReducedMotion();
      const minProminentMs = reduced ? 100 : 560;

      const waitMinHold = async () => {
        const remaining = Math.max(0, minProminentMs - (Date.now() - startedAt));
        if (remaining > 0) {
          await new Promise<void>((resolve) => {
            scheduleTimer(resolve, remaining);
          });
        }
      };

      // A diary without an account owner only lives in Local-Only Mode: leaving
      // that mode any other way must not attach (or silently wipe) it.
      if (isAnonymousLocalDiary() && !isLocalOnlyMode()) setUserLocalOnly(true);

      // If Local-Only Mode is active (server env or user preference), skip /api/auth/sync-session
      if (isLocalOnlyMode()) {
        clearTimeout(timeoutId);
        setStatusLabel("Local-Only Mode");
        useLoggerStore.getState().setSyncAuthLocked(false);
        await waitMinHold();
        if (!isMountedRef.current) return;
        revealLocalData("Local-Only Mode");
        return;
      }

      // If browser is offline, allow local-first offline access after prominent intro beat
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        await waitMinHold();
        if (!isMountedRef.current) return;
        revealLocalData("Offline · Local Mode");
        return;
      }

      try {
        const res = await fetch("/api/auth/sync-session", {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!res.ok) {
          // Server error or unavailable -> allow local-first access
          await waitMinHold();
          if (!isMountedRef.current) return;
          revealLocalData("Local Workspace Ready");
          return;
        }

        const data = (await res.json()) as {
          authRequired?: boolean;
          authenticated?: boolean;
          accountsEnabled?: boolean;
          user?: SignedInAccount | null;
        };
        const accountsEnabled = data.accountsEnabled === true;
        const accountUser = accountsEnabled ? (data.user ?? null) : null;
        useLoggerStore.getState().setAccountState(accountsEnabled, accountUser);
        // Never show (or sync) another account's local data on a shared device.
        // Changes the server does not have are not deleted without asking: keep
        // them and show the sign-in gate, which explains the loss first.
        const keepsDeviceOnlyRecords =
          accountUser !== null && (await countDeviceOnlyRecords(accountUser)) > 0;
        if (accountUser && !keepsDeviceOnlyRecords) await ensureLocalDataOwner(accountUser);

        await waitMinHold();
        if (!isMountedRef.current) return;

        if (keepsDeviceOnlyRecords) {
          const store = useLoggerStore.getState();
          store.setAccountState(true, null);
          store.setSyncAuthLocked(true);
          setStatusLabel("Sign-in Required");
          setPhase("locked");
          return;
        }

        if (data.authRequired && !data.authenticated) {
          useLoggerStore.getState().setSyncAuthLocked(true);
          setStatusLabel(accountsEnabled ? "Sign-in Required" : "Passphrase Required");
          setPhase("locked");
          return;
        }

        useLoggerStore.getState().setSyncAuthLocked(false);
        revealLocalData(
          accountUser ? "Signed In" : data.authRequired ? "Cloud Sync Verified" : "Ready",
          accountUser?.id ?? null
        );
      } catch {
        clearTimeout(timeoutId);
        await waitMinHold();
        if (!isMountedRef.current) return;
        // Network unreachable / timeout / owner switch failed -> offline-first
        // local mode, but only for data that needs no account check.
        revealLocalData("Offline · Local Mode");
      }
    }

    void verifyAccess();

    return () => {
      isMountedRef.current = false;
      controller.abort();
      for (const t of timers) {
        clearTimeout(t);
      }
      timers.length = 0;
    };
  }, [bypassInTests, prefersReducedMotion, revealLocalData, scheduleTimer]);

  const handleUnlocked = useCallback(() => {
    // Account sign-in has already made the local data its own; a passphrase
    // unlock verifies no account, so account-owned data stays locked.
    const verifiedUserId = useLoggerStore.getState().accountUser?.id ?? null;
    if (!revealLocalData("Cloud Sync Verified", verifiedUserId)) return;
    useLoggerStore.getState().setSyncAuthLocked(false);
    if (isCloudSyncEnabled()) {
      void syncWithCentralDb(db).catch(() => {});
    }
  }, [revealLocalData]);

  const continueLocalOnly = useCallback(async (confirmedLoss: boolean) => {
    setLocalOnlyError(false);
    try {
      // Records only on this device would be lost: explain and let the user cancel.
      if (!confirmedLoss) {
        const loss = await countDeviceOnlyRecords(null);
        if (loss > 0) {
          setLocalOnlyLoss(loss);
          return;
        }
      }
      // Without sign-in, another account's diary must not be shown: start empty.
      await startAnonymousLocalData();
    } catch {
      // Stay locked rather than reveal data that could not be wiped, and say so.
      setLocalOnlyError(true);
      return;
    }
    setLocalOnlyLoss(null);
    setUserLocalOnly(true);
    useLoggerStore.getState().setSyncAuthLocked(false);
    revealApp("Local-Only Mode");
  }, [revealApp]);

  const handleContinueLocalOnly = useCallback(() => continueLocalOnly(false), [continueLocalOnly]);
  const handleConfirmLocalOnlyLoss = useCallback(() => continueLocalOnly(true), [continueLocalOnly]);
  const handleCancelLocalOnlyLoss = useCallback(() => setLocalOnlyLoss(null), []);

  const shouldRenderPage = phase === "revealing" || phase === "ready";
  const overlayVisible = phase !== "ready";
  const overlayExiting = phase === "revealing";
  const overlayMode: BootOverlayMode =
    phase === "locked"
      ? "locked"
      : phase === "confirmed" || phase === "revealing"
        ? "confirmed"
        : "checking";

  return (
    <>
      <BootSplashOverlay
        visible={overlayVisible}
        exiting={overlayExiting}
        statusLabel={statusLabel}
        mode={overlayMode}
        onUnlocked={handleUnlocked}
        onContinueLocalOnly={handleContinueLocalOnly}
        localOnlyLoss={localOnlyLoss}
        onConfirmLocalOnlyLoss={handleConfirmLocalOnlyLoss}
        onCancelLocalOnlyLoss={handleCancelLocalOnlyLoss}
        localOnlyError={localOnlyError}
      />
      {shouldRenderPage ? (
        <div
          data-testid="app-boot-content"
          className={
            phase === "revealing"
              ? "min-h-dvh flex flex-col flex-1 boot-page-reveal"
              : "min-h-dvh flex flex-col flex-1"
          }
        >
          {children}
        </div>
      ) : null}
    </>
  );
}
