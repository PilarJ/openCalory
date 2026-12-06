"use client";

import React, { useState } from "react";
import { Globe, HardDrive, Loader2, Lock } from "lucide-react";
import { useLocalOnlyConfig } from "@/lib/config/local-only";
import { leaveLocalOnlyMode } from "@/lib/config/local-only-client";
import { DeviceDataLossConfirm } from "@/components/auth/device-data-loss-confirm";
import { useLoggerStore } from "@/stores/logger-store";
import { triggerHaptic } from "@/lib/motion";

export function LocalOnlyCard() {
  const {
    isLocalOnly,
    isLockedByServer,
    allowOnlineFoodSearch,
    setLocalOnly,
    setAllowOnlineFoodSearch,
  } = useLocalOnlyConfig();
  const [isCheckingSession, setIsCheckingSession] = useState(false);
  /** Anonymous diary records leaving Local-Only Mode would delete (awaiting confirmation). */
  const [pendingLoss, setPendingLoss] = useState<number | null>(null);
  /** The diary check failed: Local-Only Mode and the diary stay as they were. */
  const [checkFailed, setCheckFailed] = useState(false);

  const leaveLocalOnly = async (discardAnonymousDiary: boolean) => {
    setIsCheckingSession(true);
    setCheckFailed(false);
    try {
      const result = await leaveLocalOnlyMode({ discardAnonymousDiary });
      setPendingLoss(result.left ? null : result.deviceOnlyRecords);
    } catch {
      setCheckFailed(true);
    } finally {
      setIsCheckingSession(false);
    }
  };

  const handleToggleLocalOnly = async () => {
    if (isLockedByServer || isCheckingSession) return;
    triggerHaptic(8);

    const nextEnabled = !isLocalOnly;
    if (nextEnabled) {
      setLocalOnly(true);
      useLoggerStore.getState().setSyncAuthLocked(false);
      return;
    }

    // Turning Local-Only OFF: immediately re-check /api/auth/sync-session
    // so bypassing a SYNC_ACCESS_KEY lock screen cannot let sync fire 401s.
    // An anonymous diary is never attached to an account; deleting it needs consent.
    await leaveLocalOnly(false);
  };

  const handleToggleOnlineFoodSearch = () => {
    triggerHaptic(8);
    setAllowOnlineFoodSearch(!allowOnlineFoodSearch);
  };

  return (
    <section
      data-testid="local-only-card"
      className="bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3.5"
    >
      {/* Header + Primary Control */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="w-9 h-9 rounded-2xl bg-[var(--macro-calories)]/15 flex items-center justify-center text-[var(--macro-calories)] shrink-0">
            <HardDrive className="w-4 h-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-foreground tracking-tight">
              Local-Only Mode
            </h2>
            <p className="text-xs text-muted-foreground">
              Keep logs strictly on this device
            </p>
          </div>
        </div>

        {isLockedByServer ? (
          <span
            data-testid="local-only-server-badge"
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-sub border border-border text-[11px] font-semibold text-foreground shrink-0"
          >
            <Lock
              className="w-3 h-3 text-[var(--macro-calories)] shrink-0"
              aria-hidden="true"
            />
            <span>Locked by Server</span>
          </span>
        ) : (
          <button
            type="button"
            role="switch"
            aria-checked={isLocalOnly}
            aria-label="Local-Only Mode"
            disabled={isCheckingSession}
            onClick={() => void handleToggleLocalOnly()}
            className={`touch-target relative inline-flex items-center justify-center px-1.5 py-2 -my-1.5 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60 shrink-0`}
          >
            <span
              className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors duration-200 ${
                isLocalOnly
                  ? "bg-[var(--macro-calories)] border-[var(--macro-calories)]/80"
                  : "bg-surface-sub border-border"
              }`}
            >
              <span
                className={`inline-flex h-5 w-5 items-center justify-center rounded-full bg-background shadow-sm transition-transform duration-200 ${
                  isLocalOnly ? "translate-x-[21px]" : "translate-x-[2px]"
                }`}
              >
                {isCheckingSession && (
                  <Loader2
                    className="w-3 h-3 animate-spin text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </span>
            </span>
          </button>
        )}
      </div>

      {/* Mode Explanation */}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {isLockedByServer
          ? "Your server deployment enforces LOCAL_ONLY=true. Cloud Sync, AI vision scanning, and Apple Health endpoints are disabled while all food logs, recipes, and weigh-ins stay locally in IndexedDB."
          : "Stores all food logs, custom recipes, and weigh-ins strictly in your browser with Cloud Sync, AI scanning, and Apple Health shortcuts hidden."}
      </p>

      {checkFailed && (
        <div
          role="alert"
          data-testid="local-only-check-failed"
          className="rounded-xl border border-border/60 bg-surface-sub/80 p-3 text-xs text-foreground space-y-2"
        >
          <p>
            Could not check your local diary, so Local-Only Mode stays on and nothing was deleted.
          </p>
          <button
            type="button"
            disabled={isCheckingSession}
            onClick={() => void leaveLocalOnly(false)}
            className="touch-target rounded-full border border-border px-3 py-1.5 font-semibold disabled:opacity-60"
          >
            Retry
          </button>
        </div>
      )}

      {pendingLoss !== null && (
        <DeviceDataLossConfirm
          records={pendingLoss}
          action="Switching to Standard Mode"
          reason="This diary was started without an account, and Standard Mode only keeps account data, so it is never attached to an account. Export a backup under Data Backup & Restore first if you want to keep it."
          confirmLabel="Delete and switch"
          cancelLabel="Keep Local-Only Mode"
          onConfirm={() => void leaveLocalOnly(true)}
          onCancel={() => setPendingLoss(null)}
        />
      )}

      {/* Online Food Search Sub-Toggle (only shown when Local-Only is active) */}
      {isLocalOnly && (
        <div className="bg-surface-sub/80 border border-border/50 rounded-xl p-3 flex items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <Globe
              className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-foreground">
                Allow online food &amp; barcode search
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground">
                Query Open Food Facts &amp; USDA online when a food or barcode isn&apos;t in your offline catalog.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={allowOnlineFoodSearch}
            aria-label="Allow online food & barcode search"
            onClick={handleToggleOnlineFoodSearch}
            className="touch-target relative inline-flex items-center justify-center px-1.5 py-2 -my-1.5 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background shrink-0"
          >
            <span
              className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors duration-200 ${
                allowOnlineFoodSearch
                  ? "bg-[var(--macro-carbs)] border-[var(--macro-carbs)]/80"
                  : "bg-card border-border"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 rounded-full bg-background shadow-sm transition-transform duration-200 ${
                  allowOnlineFoodSearch ? "translate-x-[21px]" : "translate-x-[2px]"
                }`}
              />
            </span>
          </button>
        </div>
      )}

      {/* Reversibility Note */}
      <p className="text-[11px] text-muted-foreground">
        {isLockedByServer
          ? "You can change your online food search preference at any time. Local-Only Mode is controlled by your server environment."
          : "You can change these settings at any time."}
      </p>
    </section>
  );
}
