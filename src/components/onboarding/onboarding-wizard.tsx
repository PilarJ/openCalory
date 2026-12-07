'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ArrowRight, ChevronLeft } from 'lucide-react';
import { db } from '@/lib/db/opencalory-db';
import { isCloudSyncEnabled, syncWithCentralDb } from '@/lib/db/cloud-sync';
import { useLocalOnlyConfig } from '@/lib/config/local-only';
import { leaveLocalOnlyMode } from '@/lib/config/local-only-client';
import { useLoggerStore } from '@/stores/logger-store';
import { cmToFeetInches, feetInchesToCm, kgToLb, lbToKg, type UnitSystem } from '@/lib/nutrition/unit-conversion';
import {
  ONBOARDING_ACTIVITY_PRESETS,
  ONBOARDING_GOALS,
  buildDraftFromExistingGoals,
  buildGoalsFromOnboardingDraft,
  buildSkippedGoalsRecord,
  clearOnboardingDismissedLocally,
  clearOnboardingDraft,
  createDefaultOnboardingDraft,
  loadOnboardingDraft,
  markOnboardingDismissedLocally,
  previewTargetsFromDraft,
  saveOnboardingDraft,
  type OnboardingDraft,
  type OnboardingGoalType,
} from '@/lib/nutrition/onboarding';
import {
  OnboardingStepFoodStyle,
  OnboardingStepGoal,
  OnboardingStepPlanReveal,
  OnboardingStepSnapshot,
  OnboardingStepWelcome,
} from './onboarding-steps';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { EASE_EXPRESSIVE, SPRING_EXPRESSIVE, SPRING_PILL, isTestEnvironment, triggerHaptic } from '@/lib/motion';
import type { UserGoals } from '@/types/nutrition';

const TOTAL_STEPS = 5;

export interface OnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  initialGoals?: UserGoals | null;
}

const formatWeightForInput = (weightKg: number, unitSystem: UnitSystem): string =>
  Number.isFinite(weightKg) && weightKg > 0
    ? String(Number((unitSystem === 'imperial' ? kgToLb(weightKg) : weightKg).toFixed(1)))
    : '';
const formatCmForInput = (heightCm: number): string =>
  Number.isFinite(heightCm) && heightCm > 0 ? String(Number(heightCm.toFixed(1))) : '';

function resolveInitialDraft(initialGoals?: UserGoals | null): OnboardingDraft {
  if (initialGoals && (initialGoals.profile || initialGoals.onboardingCompletedAt)) {
    return buildDraftFromExistingGoals(initialGoals);
  }
  return loadOnboardingDraft() ?? createDefaultOnboardingDraft();
}

export function OnboardingWizard({ open, onClose, initialGoals = null }: OnboardingWizardProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const prefersReduced = useReducedMotion();
  const isTest = isTestEnvironment();
  const noMotion = Boolean(prefersReduced) || isTest;

  const { isLocalOnly, isLockedByServer, allowOnlineFoodSearch, setLocalOnly, setAllowOnlineFoodSearch } = useLocalOnlyConfig();

  const [draft, setDraft] = useState<OnboardingDraft>(() => resolveInitialDraft(initialGoals));
  const [direction, setDirection] = useState<1 | -1>(1);
  const [ageInput, setAgeInput] = useState(() => String(draft.age));
  const [weightInput, setWeightInput] = useState(() => formatWeightForInput(draft.weightKg, draft.unitSystem));
  const [heightCmInput, setHeightCmInput] = useState(() => formatCmForInput(draft.heightCm));
  const [heightFtInput, setHeightFtInput] = useState(() => String(cmToFeetInches(draft.heightCm).feet));
  const [heightInInput, setHeightInInput] = useState(() => String(cmToFeetInches(draft.heightCm).inches));
  const [tweakCaloriesInput, setTweakCaloriesInput] = useState(() =>
    String(draft.customCalories ?? previewTargetsFromDraft(draft).dailyCalories)
  );
  const [tweakProteinInput, setTweakProteinInput] = useState(() =>
    String(draft.customProteinG ?? previewTargetsFromDraft(draft).proteinG)
  );
  const [showQuickTweak, setShowQuickTweak] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isCheckingSyncSession, setIsCheckingSyncSession] = useState(false);

  const hasNativeShowModal =
    typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function';
  useFocusTrap(panelRef, open && !hasNativeShowModal);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const next = resolveInitialDraft(initialGoals);
      const nextPreview = previewTargetsFromDraft(next);
      const { feet, inches } = cmToFeetInches(next.heightCm);
      setDraft(next);
      setDirection(1);
      setShowQuickTweak(false);
      setAgeInput(String(next.age));
      setWeightInput(formatWeightForInput(next.weightKg, next.unitSystem));
      setHeightCmInput(formatCmForInput(next.heightCm));
      setHeightFtInput(String(feet));
      setHeightInInput(String(inches));
      setTweakCaloriesInput(String(next.customCalories ?? nextPreview.dailyCalories));
      setTweakProteinInput(String(next.customProteinG ?? nextPreview.proteinG));
    }
    wasOpenRef.current = open;
  }, [open, initialGoals]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (hasNativeShowModal) {
        if (!el.open) {
          try {
            el.showModal();
          } catch {
            el.setAttribute('open', '');
          }
        }
      } else {
        el.setAttribute('open', '');
      }
    } else if (el.open) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open, hasNativeShowModal]);

  useEffect(() => {
    if (!open || hasNativeShowModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, hasNativeShowModal, onClose]);

  useEffect(() => {
    if (open) saveOnboardingDraft(draft);
  }, [open, draft]);

  const activeGoalOption = useMemo(
    () => ONBOARDING_GOALS.find((g) => g.id === draft.goalType) ?? ONBOARDING_GOALS[1],
    [draft.goalType]
  );
  const previewTargets = useMemo(() => previewTargetsFromDraft(draft), [draft]);
  const activeActivityPreset = useMemo(
    () => ONBOARDING_ACTIVITY_PRESETS.find((a) => a.value === draft.activityMultiplier) ?? ONBOARDING_ACTIVITY_PRESETS[1],
    [draft.activityMultiplier]
  );

  const planSummarySentence = useMemo(() => {
    const routineLabel = activeActivityPreset.title.toLowerCase();
    if (draft.goalDeltaKcal < 0) {
      return `Estimated from your snapshot and ${routineLabel} routine with a comfortable ${Math.abs(draft.goalDeltaKcal)} kcal/day pace.`;
    }
    if (draft.goalDeltaKcal > 0) {
      return `Estimated from your snapshot and ${routineLabel} routine with +${draft.goalDeltaKcal} kcal/day of extra fuel.`;
    }
    return `Estimated from your snapshot and ${routineLabel} routine to keep your energy steady day to day.`;
  }, [activeActivityPreset.title, draft.goalDeltaKcal]);

  const patchFormulaDraft = (patch: Partial<OnboardingDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch, customCalories: null, customProteinG: null }));

  const handleSelectUnitSystem = (nextUnit: UnitSystem) => {
    triggerHaptic(6);
    setDraft((prev) => ({ ...prev, unitSystem: nextUnit }));
    setWeightInput(formatWeightForInput(draft.weightKg, nextUnit));
    if (nextUnit === 'imperial') {
      const { feet, inches } = cmToFeetInches(draft.heightCm);
      setHeightFtInput(String(feet));
      setHeightInInput(String(inches));
    } else {
      setHeightCmInput(formatCmForInput(draft.heightCm));
    }
  };

  const handleSetLocalOnly = async (enabled: boolean) => {
    if (isLockedByServer || isCheckingSyncSession) return;
    if (enabled) {
      setLocalOnly(true);
      useLoggerStore.getState().setSyncAuthLocked(false);
      return;
    }
    if (!isLocalOnly) return;
    setIsCheckingSyncSession(true);
    try {
      // Refuses (and keeps Local-Only Mode) when that would delete an anonymous
      // diary; the Settings card explains and asks in that case.
      await leaveLocalOnlyMode();
    } finally {
      setIsCheckingSyncSession(false);
    }
  };

  const handleSelectGoal = (goalId: OnboardingGoalType) => {
    triggerHaptic(8);
    const goalConfig = ONBOARDING_GOALS.find((g) => g.id === goalId) ?? ONBOARDING_GOALS[1];
    patchFormulaDraft({ goalType: goalId, goalDeltaKcal: goalConfig.defaultDeltaKcal });
  };

  const handleAgeChange = (raw: string) => {
    setAgeInput(raw);
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 12 && parsed <= 120) patchFormulaDraft({ age: parsed });
  };

  const handleAgeBlur = () => {
    const parsed = parseInt(ageInput, 10);
    if (!Number.isFinite(parsed) || parsed < 12 || parsed > 120) setAgeInput(String(draft.age));
  };

  const handleWeightChange = (raw: string) => {
    setWeightInput(raw);
    const parsed = parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    patchFormulaDraft({ weightKg: Number((draft.unitSystem === 'imperial' ? lbToKg(parsed) : parsed).toFixed(2)) });
  };

  const handleHeightCmChange = (raw: string) => {
    setHeightCmInput(raw);
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed >= 90 && parsed <= 250) patchFormulaDraft({ heightCm: Number(parsed.toFixed(1)) });
  };

  const handleImperialHeightChange = (rawFt: string, rawIn: string) => {
    setHeightFtInput(rawFt);
    setHeightInInput(rawIn);
    const ft = parseInt(rawFt, 10);
    if (!Number.isFinite(ft) || ft <= 0) return;
    const inc = parseFloat(rawIn);
    const nextCm = Number(feetInchesToCm(ft, Number.isFinite(inc) ? Math.max(0, inc) : 0).toFixed(1));
    if (nextCm >= 90 && nextCm <= 250) patchFormulaDraft({ heightCm: nextCm });
  };

  const handleImperialHeightBlur = () => {
    const ft = parseInt(heightFtInput, 10);
    const inc = parseFloat(heightInInput);
    const safeInc = Number.isFinite(inc) ? Math.max(0, inc) : 0;
    const candidateCm = Number.isFinite(ft) && ft > 0 ? feetInchesToCm(ft, safeInc) : 0;
    if (candidateCm < 90 || candidateCm > 250 || safeInc >= 12) {
      const normalized = cmToFeetInches(candidateCm >= 90 && candidateCm <= 250 ? candidateCm : draft.heightCm);
      setHeightFtInput(String(normalized.feet));
      setHeightInInput(String(normalized.inches));
    }
  };

  const handleTweakChange = (
    key: 'customCalories' | 'customProteinG',
    setter: (v: string) => void,
    min: number,
    max: number,
    raw: string
  ) => {
    setter(raw);
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) setDraft((prev) => ({ ...prev, [key]: parsed }));
  };

  const handleTweakBlur = (
    key: 'customCalories' | 'customProteinG',
    previewKey: 'dailyCalories' | 'proteinG',
    raw: string,
    setter: (v: string) => void,
    min: number,
    max: number
  ) => {
    const trimmed = raw.trim();
    if (trimmed === '') {
      const nextDraft = { ...draft, [key]: null };
      setDraft(nextDraft);
      setter(String(previewTargetsFromDraft(nextDraft)[previewKey]));
      return;
    }
    const parsed = parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      setter(String(draft[key] ?? previewTargets[previewKey]));
    }
  };

  const handleToggleQuickTweak = () => {
    triggerHaptic(6);
    setShowQuickTweak((prev) => {
      if (!prev) {
        setTweakCaloriesInput(String(draft.customCalories ?? previewTargets.dailyCalories));
        setTweakProteinInput(String(draft.customProteinG ?? previewTargets.proteinG));
      }
      return !prev;
    });
  };

  const handleResetQuickTweak = () => {
    triggerHaptic(6);
    const resetDraft: OnboardingDraft = { ...draft, customCalories: null, customProteinG: null };
    const basePreview = previewTargetsFromDraft(resetDraft);
    setDraft(resetDraft);
    setTweakCaloriesInput(String(basePreview.dailyCalories));
    setTweakProteinInput(String(basePreview.proteinG));
  };

  const toggleChip = (field: 'dietaryPreferences' | 'allergies', value: string) => {
    triggerHaptic(6);
    setDraft((prev) => ({
      ...prev,
      [field]: prev[field].includes(value) ? prev[field].filter((i) => i !== value) : [...prev[field], value],
    }));
  };

  const triggerSyncIfUnlocked = () => {
    if (isCloudSyncEnabled() && !useLoggerStore.getState().syncAuthLocked) void syncWithCentralDb(db).catch(() => {});
  };

  const handleSkip = async () => {
    if (isSaving) return;
    setIsSaving(true);
    triggerHaptic(6);
    try {
      await db.userGoals.put(buildSkippedGoalsRecord(await db.userGoals.get('active')));
      markOnboardingDismissedLocally();
      clearOnboardingDraft();
      triggerSyncIfUnlocked();
      onClose();
    } catch (err) {
      console.error('Failed to persist onboarding dismissal:', err);
      markOnboardingDismissedLocally();
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  const handleComplete = async () => {
    if (isSaving) return;
    setIsSaving(true);
    triggerHaptic(12);
    try {
      await db.userGoals.put(buildGoalsFromOnboardingDraft(draft, await db.userGoals.get('active')));
      clearOnboardingDraft();
      clearOnboardingDismissedLocally();
      triggerSyncIfUnlocked();
      onClose();
    } catch (err) {
      console.error('Failed to save onboarding plan:', err);
    } finally {
      setIsSaving(false);
    }
  };

  if (!open) return null;

  const stepVariants = {
    enter: (dir: number) => (noMotion ? { opacity: 1, x: 0 } : { opacity: 0, x: dir > 0 ? 32 : -32, scale: 0.99 }),
    center: { opacity: 1, x: 0, scale: 1 },
    exit: (dir: number) => (noMotion ? { opacity: 0 } : { opacity: 0, x: dir > 0 ? -28 : 28, scale: 0.99 }),
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="onboarding-wizard"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="onboarding-dialog fixed inset-0 z-50 m-0 max-w-none max-h-none w-full h-full bg-transparent p-3 sm:p-6 border-0 open:flex items-end sm:items-center justify-center"
    >
      <motion.div
        ref={panelRef}
        initial={noMotion ? false : { opacity: 0, y: 28, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={noMotion ? { duration: 0.14 } : SPRING_EXPRESSIVE}
        className="w-full max-w-xl max-h-[92dvh] surface-elevated-sheet rounded-3xl flex flex-col overflow-hidden text-foreground"
      >
        <div className="px-5 sm:px-6 pt-5 pb-3 border-b border-border/50 flex items-center justify-between gap-4 shrink-0">
          <div className="flex-1 min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span aria-live="polite" className="text-xs font-semibold text-muted-foreground tabular-nums">
                Step {draft.step} of {TOTAL_STEPS}
              </span>
            </div>
            <div
              className="grid grid-cols-5 gap-1.5"
              role="progressbar"
              aria-label="Setup progress"
              aria-valuemin={1}
              aria-valuemax={TOTAL_STEPS}
              aria-valuenow={draft.step}
            >
              {Array.from({ length: TOTAL_STEPS }, (_, idx) => {
                const stepNum = idx + 1;
                const isCompleted = stepNum < draft.step;
                const isCurrent = stepNum === draft.step;
                return (
                  <div key={stepNum} className="h-1.5 rounded-full bg-surface-sub overflow-hidden">
                    <motion.div
                      initial={false}
                      animate={{ scaleX: isCompleted || isCurrent ? 1 : 0, opacity: isCompleted ? 0.65 : isCurrent ? 1 : 0 }}
                      transition={noMotion ? { duration: 0.12 } : SPRING_PILL}
                      style={{ transformOrigin: 'left center' }}
                      className="h-full w-full rounded-full bg-[var(--macro-calories)]"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleSkip()}
            disabled={isSaving}
            className="touch-target tactile-press px-3 py-1.5 rounded-full text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-surface-sub transition-colors shrink-0"
          >
            Skip for now
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-5">
          <AnimatePresence mode={isTest ? 'sync' : 'wait'} custom={direction} initial={false}>
            <motion.div
              key={draft.step}
              custom={direction}
              variants={isTest ? undefined : stepVariants}
              initial={isTest ? false : 'enter'}
              animate={isTest ? undefined : 'center'}
              exit={isTest ? undefined : 'exit'}
              transition={noMotion ? { duration: 0.12 } : { duration: 0.24, ease: EASE_EXPRESSIVE }}
              className="space-y-5"
            >
              {draft.step === 1 ? (
                <OnboardingStepWelcome
                  titleId={titleId}
                  noMotion={noMotion}
                  unitSystem={draft.unitSystem}
                  isLocalOnly={isLocalOnly}
                  isLockedByServer={isLockedByServer}
                  isCheckingLocalOnly={isCheckingSyncSession}
                  allowOnlineFoodSearch={allowOnlineFoodSearch}
                  onSelectUnitSystem={handleSelectUnitSystem}
                  onSetLocalOnly={(enabled) => void handleSetLocalOnly(enabled)}
                  onSetAllowOnlineFoodSearch={setAllowOnlineFoodSearch}
                />
              ) : draft.step === 2 ? (
                <OnboardingStepGoal
                  titleId={titleId}
                  noMotion={noMotion}
                  goalType={draft.goalType}
                  goalDeltaKcal={draft.goalDeltaKcal}
                  activeGoalOption={activeGoalOption}
                  onSelectGoal={handleSelectGoal}
                  onSelectPace={(deltaKcal) => {
                    triggerHaptic(6);
                    patchFormulaDraft({ goalDeltaKcal: deltaKcal });
                  }}
                />
              ) : draft.step === 3 ? (
                <OnboardingStepSnapshot
                  titleId={titleId}
                  noMotion={noMotion}
                  draft={draft}
                  ageInput={ageInput}
                  weightInput={weightInput}
                  heightCmInput={heightCmInput}
                  heightFtInput={heightFtInput}
                  heightInInput={heightInInput}
                  onSelectSex={(sex) => {
                    triggerHaptic(6);
                    patchFormulaDraft({ sex });
                  }}
                  onAgeChange={handleAgeChange}
                  onAgeBlur={handleAgeBlur}
                  onWeightChange={handleWeightChange}
                  onHeightCmChange={handleHeightCmChange}
                  onImperialHeightChange={handleImperialHeightChange}
                  onImperialHeightBlur={handleImperialHeightBlur}
                  onSelectActivity={(activityMultiplier) => {
                    triggerHaptic(6);
                    patchFormulaDraft({ activityMultiplier });
                  }}
                />
              ) : draft.step === 4 ? (
                <OnboardingStepFoodStyle
                  titleId={titleId}
                  noMotion={noMotion}
                  isLocalOnly={isLocalOnly}
                  dietaryPreferences={draft.dietaryPreferences}
                  allergies={draft.allergies}
                  dietaryNote={draft.dietaryNote}
                  onToggleChip={toggleChip}
                  onNoteChange={(dietaryNote) => setDraft((prev) => ({ ...prev, dietaryNote }))}
                />
              ) : (
                <OnboardingStepPlanReveal
                  titleId={titleId}
                  noMotion={noMotion}
                  planSummarySentence={planSummarySentence}
                  previewTargets={previewTargets}
                  showQuickTweak={showQuickTweak}
                  tweakCaloriesInput={tweakCaloriesInput}
                  tweakProteinInput={tweakProteinInput}
                  onToggleQuickTweak={handleToggleQuickTweak}
                  onResetQuickTweak={handleResetQuickTweak}
                  onTweakCaloriesChange={(raw) => handleTweakChange('customCalories', setTweakCaloriesInput, 500, 10000, raw)}
                  onTweakCaloriesBlur={() => handleTweakBlur('customCalories', 'dailyCalories', tweakCaloriesInput, setTweakCaloriesInput, 500, 10000)}
                  onTweakProteinChange={(raw) => handleTweakChange('customProteinG', setTweakProteinInput, 20, 500, raw)}
                  onTweakProteinBlur={() => handleTweakBlur('customProteinG', 'proteinG', tweakProteinInput, setTweakProteinInput, 20, 500)}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="px-5 sm:px-6 py-4 border-t border-border/50 flex items-center justify-between gap-3 shrink-0 bg-surface-elevated/40">
          {draft.step > 1 ? (
            <button
              type="button"
              onClick={() => {
                triggerHaptic(6);
                setDirection(-1);
                setDraft((prev) => ({ ...prev, step: Math.max(1, prev.step - 1) }));
              }}
              className="touch-target tactile-press inline-flex items-center gap-1.5 px-4 py-2.5 rounded-full liquid-pill-glass text-xs sm:text-sm font-semibold text-foreground"
            >
              <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              <span>Back</span>
            </button>
          ) : (
            <span aria-hidden="true" />
          )}

          {draft.step < TOTAL_STEPS ? (
            <button
              type="button"
              onClick={() => {
                triggerHaptic(8);
                setDirection(1);
                setDraft((prev) => ({ ...prev, step: Math.min(TOTAL_STEPS, prev.step + 1) }));
              }}
              className="touch-target inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full liquid-pill-primary text-xs sm:text-sm font-semibold"
            >
              <span>{draft.step === 4 ? 'See My Plan' : 'Continue'}</span>
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleComplete()}
              className="touch-target inline-flex items-center gap-1.5 px-6 py-2.5 rounded-full liquid-pill-primary text-xs sm:text-sm font-semibold disabled:opacity-60"
            >
              <span>{isSaving ? 'Saving...' : 'Start Tracking'}</span>
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </motion.div>
    </dialog>
  );
}
