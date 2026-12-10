export interface OnboardingLocalOnlyNoticeProps {
  text: string;
  canRetry: boolean;
  isChecking: boolean;
  onRetry: () => void;
}

/** Explains why leaving Local-Only Mode did not happen; rendered under the welcome step. */
export function OnboardingLocalOnlyNotice({
  text, canRetry, isChecking, onRetry,
}: OnboardingLocalOnlyNoticeProps) {
  return (
    <div
      role="alert"
      data-testid="onboarding-local-only-notice"
      className="rounded-2xl bg-surface-sub/70 border border-border/60 p-3 text-xs text-foreground space-y-2"
    >
      <p>{text}</p>
      {canRetry ? (
        <button
          type="button"
          disabled={isChecking}
          onClick={onRetry}
          className="touch-target rounded-full border border-border px-3 py-1.5 font-semibold disabled:opacity-60"
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}
