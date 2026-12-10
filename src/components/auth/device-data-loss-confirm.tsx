"use client";

import React from "react";
import { AlertTriangle } from "lucide-react";

export interface DeviceDataLossConfirmProps {
  /** Diary records that exist only on this device and would be deleted. */
  records: number;
  /** What the user is about to do, e.g. "Continuing in Local-Only Mode". */
  action: string;
  /** Why the records cannot be kept. */
  reason: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Inline warning shown before an action deletes local diary records that the
 * server does not have. Nothing is deleted until the user confirms.
 */
export function DeviceDataLossConfirm({
  records,
  action,
  reason,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: DeviceDataLossConfirmProps) {
  const noun = records === 1 ? "record" : "records";
  return (
    <div
      role="alert"
      data-testid="device-data-loss-confirm"
      className="rounded-xl border border-border bg-surface-sub p-3 space-y-2.5"
    >
      <p className="text-[11px] leading-relaxed text-foreground flex gap-2">
        <AlertTriangle className="w-3.5 h-3.5 text-foreground shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          {action} deletes {records} diary {noun} saved only on this device. {reason}
        </span>
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="touch-target flex-1 py-2 px-3 pointer-coarse:min-h-11 rounded-full liquid-pill-glass text-xs font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="touch-target flex-1 py-2 px-3 pointer-coarse:min-h-11 rounded-full bg-foreground text-background text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
