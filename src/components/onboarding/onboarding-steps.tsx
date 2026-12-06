'use client';

import React from 'react';
import { motion } from 'motion/react';
import {
  Armchair,
  Bike,
  Check,
  CheckCircle2,
  Droplets,
  Dumbbell,
  Flame,
  Footprints,
  Globe,
  Leaf,
  Ruler,
  Scale,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  TrendingDown,
  Wheat,
} from 'lucide-react';
import type { UnitSystem } from '@/lib/nutrition/unit-conversion';
import {
  ONBOARDING_ACTIVITY_PRESETS,
  ONBOARDING_ALLERGY_PRESETS,
  ONBOARDING_DIETARY_PRESETS,
  ONBOARDING_GOALS,
  type OnboardingDraft,
  type OnboardingGoalOption,
  type OnboardingGoalType,
} from '@/lib/nutrition/onboarding';
import { AnimatedNumber } from '@/components/motion/motion-primitives';
import {
  SPRING_EXPRESSIVE,
  SPRING_SNAPPY,
  triggerHaptic,
} from '@/lib/motion';

const GOAL_ICON_MAP = {
  lose: TrendingDown,
  maintain: Scale,
  gain: Dumbbell,
} as const;

const ACTIVITY_ICON_LIST = [Armchair, Footprints, Bike, Flame] as const;

const UNIT_OPTIONS = [
  {
    id: 'metric' as const,
    title: 'Metric',
    detail: 'kg · cm',
    note: 'Kilograms & centimeters',
  },
  {
    id: 'imperial' as const,
    title: 'Imperial',
    detail: 'lb · ft·in',
    note: 'Pounds, feet & inches',
  },
] as const;

export interface OnboardingStepWelcomeProps {
  titleId: string;
  noMotion: boolean;
  unitSystem: UnitSystem;
  isLocalOnly: boolean;
  isLockedByServer: boolean;
  isCheckingLocalOnly?: boolean;
  localOnlyNotice?: { text: string; canRetry: boolean } | null;
  allowOnlineFoodSearch: boolean;
  onSelectUnitSystem: (unit: UnitSystem) => void;
  onSetLocalOnly: (enabled: boolean) => void;
  onSetAllowOnlineFoodSearch: (allowed: boolean) => void;
}

export function OnboardingStepWelcome({
  titleId,
  noMotion,
  unitSystem,
  isLocalOnly,
  isLockedByServer,
  isCheckingLocalOnly = false,
  localOnlyNotice = null,
  allowOnlineFoodSearch,
  onSelectUnitSystem,
  onSetLocalOnly,
  onSetAllowOnlineFoodSearch,
}: OnboardingStepWelcomeProps) {
  return (
    <>
      <div className="space-y-1.5">
        <h1
          id={titleId}
          className="text-xl sm:text-2xl font-bold tracking-tight text-foreground"
        >
          Let&apos;s personalize your daily plan
        </h1>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Takes about 30 seconds — no guesswork, and nothing is locked in.
        </p>
      </div>

      {/* Units Selection */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Ruler className="w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />
          <span>How do you prefer to measure?</span>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          {UNIT_OPTIONS.map((unit) => {
            const selected = unitSystem === unit.id;
            return (
              <motion.button
                key={unit.id}
                type="button"
                whileTap={noMotion ? undefined : { scale: 0.98 }}
                transition={SPRING_SNAPPY}
                aria-pressed={selected}
                onClick={() => onSelectUnitSystem(unit.id)}
                className={`touch-target text-left rounded-2xl p-3.5 border transition-colors ${
                  selected
                    ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                    : 'bg-surface-sub/60 border-border/60 hover:border-border-focus'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-foreground">
                    {unit.title}
                  </span>
                  <span
                    className={`w-5 h-5 rounded-full flex items-center justify-center border ${
                      selected
                        ? 'bg-foreground text-background border-foreground'
                        : 'border-border-hairline text-transparent'
                    }`}
                  >
                    <Check className="w-3 h-3" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-xs font-semibold text-[var(--macro-calories)] mt-1 tabular-nums">
                  {unit.detail}
                </div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  {unit.note}
                </div>
              </motion.button>
            );
          })}
        </div>
      </div>

      {/* Privacy & Sync Mode */}
      {isLockedByServer ? (
        <div className="rounded-2xl bg-surface-sub/60 border border-border/60 p-3.5 flex items-start gap-2.5">
          <ShieldCheck
            className="w-4 h-4 text-[var(--macro-carbs)] shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <div className="text-xs text-muted-foreground leading-relaxed">
            <span className="font-semibold text-foreground">
              Local-Only Mode is active
            </span>{' '}
            on this server — your nutrition data stays privately on this device.
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <ShieldCheck
              className="w-3.5 h-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <span>Choose how openCalory connects</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <motion.button
              type="button"
              whileTap={noMotion ? undefined : { scale: 0.98 }}
              transition={SPRING_SNAPPY}
              aria-pressed={!isLocalOnly}
              disabled={isCheckingLocalOnly}
              onClick={() => {
                triggerHaptic(6);
                onSetLocalOnly(false);
              }}
              className={`touch-target text-left rounded-2xl p-3.5 border transition-colors disabled:opacity-60 ${
                !isLocalOnly
                  ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                  : 'bg-surface-sub/60 border-border/60 hover:border-border-focus'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-bold text-foreground">
                  <Sparkles
                    className="w-3.5 h-3.5 text-[var(--macro-calories)]"
                    aria-hidden="true"
                  />
                  <span>Standard Mode</span>
                </span>
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                    !isLocalOnly
                      ? 'bg-foreground text-background border-foreground'
                      : 'border-border-hairline text-transparent'
                  }`}
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground mt-1 leading-snug">
                Cloud sync &amp; optional AI meal tools when configured on your server.
              </p>
            </motion.button>

            <motion.button
              type="button"
              whileTap={noMotion ? undefined : { scale: 0.98 }}
              transition={SPRING_SNAPPY}
              aria-pressed={isLocalOnly}
              disabled={isCheckingLocalOnly}
              onClick={() => {
                triggerHaptic(6);
                onSetLocalOnly(true);
              }}
              className={`touch-target text-left rounded-2xl p-3.5 border transition-colors disabled:opacity-60 ${
                isLocalOnly
                  ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                  : 'bg-surface-sub/60 border-border/60 hover:border-border-focus'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-bold text-foreground">
                  <ShieldCheck
                    className="w-3.5 h-3.5 text-[var(--macro-carbs)]"
                    aria-hidden="true"
                  />
                  <span>Local-Only Mode</span>
                </span>
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                    isLocalOnly
                      ? 'bg-foreground text-background border-foreground'
                      : 'border-border-hairline text-transparent'
                  }`}
                >
                  <Check className="w-3 h-3" aria-hidden="true" />
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground mt-1 leading-snug">
                Everything stays on this device. Hides cloud sync and AI features.
              </p>
            </motion.button>
          </div>

          {localOnlyNotice ? (
            <div
              role="alert"
              data-testid="onboarding-local-only-notice"
              className="rounded-2xl bg-surface-sub/70 border border-border/60 p-3 text-xs text-foreground space-y-2"
            >
              <p>{localOnlyNotice.text}</p>
              {localOnlyNotice.canRetry ? (
                <button
                  type="button"
                  disabled={isCheckingLocalOnly}
                  onClick={() => onSetLocalOnly(false)}
                  className="touch-target rounded-full border border-border px-3 py-1.5 font-semibold disabled:opacity-60"
                >
                  Retry
                </button>
              ) : null}
            </div>
          ) : null}

          {isLocalOnly ? (
            <motion.label
              initial={noMotion ? false : { opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={SPRING_SNAPPY}
              className="flex items-start gap-3 rounded-2xl bg-surface-sub/70 border border-border/60 p-3 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={allowOnlineFoodSearch}
                onChange={(e) => {
                  triggerHaptic(6);
                  onSetAllowOnlineFoodSearch(e.target.checked);
                }}
                className="mt-0.5 h-4 w-4 rounded border-border accent-foreground shrink-0"
              />
              <div className="min-w-0">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Globe className="w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />
                  <span>Allow online food search (Open Food Facts / USDA)</span>
                </span>
                <span className="block text-[11px] text-muted-foreground mt-0.5">
                  Off by default — searches only your built-in offline food catalog.
                </span>
              </div>
            </motion.label>
          ) : null}
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        {isLockedByServer
          ? 'You can change your units anytime in Settings.'
          : 'You can change these anytime in Settings.'}
      </p>
    </>
  );
}

export interface OnboardingStepGoalProps {
  titleId: string;
  noMotion: boolean;
  goalType: OnboardingGoalType;
  goalDeltaKcal: number;
  activeGoalOption: OnboardingGoalOption;
  onSelectGoal: (goalId: OnboardingGoalType) => void;
  onSelectPace: (deltaKcal: number) => void;
}

export function OnboardingStepGoal({
  titleId,
  noMotion,
  goalType,
  goalDeltaKcal,
  activeGoalOption,
  onSelectGoal,
  onSelectPace,
}: OnboardingStepGoalProps) {
  return (
    <>
      <div className="space-y-1.5">
        <h1
          id={titleId}
          className="text-xl sm:text-2xl font-bold tracking-tight text-foreground"
        >
          What are you aiming for?
        </h1>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Pick what feels right today — we&apos;ll keep your pace comfortable and sustainable.
        </p>
      </div>

      <div className="space-y-2.5">
        {ONBOARDING_GOALS.map((goal) => {
          const Icon = GOAL_ICON_MAP[goal.id];
          const selected = goalType === goal.id;
          return (
            <motion.button
              key={goal.id}
              type="button"
              whileTap={noMotion ? undefined : { scale: 0.985 }}
              transition={SPRING_SNAPPY}
              aria-pressed={selected}
              onClick={() => onSelectGoal(goal.id)}
              className={`touch-target w-full text-left rounded-2xl p-4 border flex items-center gap-3.5 transition-colors ${
                selected
                  ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                  : 'bg-surface-sub/60 border-border/60 hover:border-border-focus'
              }`}
            >
              <div
                className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
                  selected
                    ? 'bg-foreground text-background'
                    : 'liquid-pill-glass text-foreground'
                }`}
              >
                <Icon className="w-4.5 h-4.5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-bold text-foreground">
                  {goal.title}
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {goal.subtitle}
                </div>
              </div>
              <span
                className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                  selected
                    ? 'bg-foreground text-background border-foreground'
                    : 'border-border-hairline text-transparent'
                }`}
              >
                <Check className="w-3 h-3" aria-hidden="true" />
              </span>
            </motion.button>
          );
        })}
      </div>

      {/* Pace Selection */}
      <div className="space-y-2 pt-1">
        <span className="block text-xs font-semibold text-foreground">
          Choose a comfortable pace
        </span>
        <div
          className={`grid gap-2.5 ${
            activeGoalOption.paces.length > 1
              ? 'grid-cols-1 sm:grid-cols-2'
              : 'grid-cols-1'
          }`}
        >
          {activeGoalOption.paces.map((pace) => {
            const selected = goalDeltaKcal === pace.deltaKcal;
            return (
              <motion.button
                key={pace.id}
                type="button"
                whileTap={noMotion ? undefined : { scale: 0.98 }}
                transition={SPRING_SNAPPY}
                aria-pressed={selected}
                onClick={() => onSelectPace(pace.deltaKcal)}
                className={`touch-target text-left rounded-2xl p-3.5 border transition-colors ${
                  selected
                    ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                    : 'bg-surface-sub/50 border-border/60 hover:border-border-focus'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-foreground">
                    {pace.label}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-surface-sub text-[var(--macro-calories)] tabular-nums">
                    {pace.badge}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground mt-1 leading-snug">
                  {pace.description}
                </p>
              </motion.button>
            );
          })}
        </div>
      </div>
    </>
  );
}

export interface OnboardingStepSnapshotProps {
  titleId: string;
  noMotion: boolean;
  draft: OnboardingDraft;
  ageInput: string;
  weightInput: string;
  heightCmInput: string;
  heightFtInput: string;
  heightInInput: string;
  onSelectSex: (sex: 'male' | 'female') => void;
  onAgeChange: (raw: string) => void;
  onAgeBlur: () => void;
  onWeightChange: (raw: string) => void;
  onHeightCmChange: (raw: string) => void;
  onImperialHeightChange: (rawFt: string, rawIn: string) => void;
  onImperialHeightBlur: () => void;
  onSelectActivity: (multiplier: number) => void;
}

export function OnboardingStepSnapshot({
  titleId,
  noMotion,
  draft,
  ageInput,
  weightInput,
  heightCmInput,
  heightFtInput,
  heightInInput,
  onSelectSex,
  onAgeChange,
  onAgeBlur,
  onWeightChange,
  onHeightCmChange,
  onImperialHeightChange,
  onImperialHeightBlur,
  onSelectActivity,
}: OnboardingStepSnapshotProps) {
  return (
    <>
      <div className="space-y-1.5">
        <h1
          id={titleId}
          className="text-xl sm:text-2xl font-bold tracking-tight text-foreground"
        >
          A quick snapshot of you
        </h1>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Used only to estimate your everyday energy needs.
        </p>
      </div>

      {/* Biological Sex (with transparent formula note) */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-1">
          <span className="text-xs font-semibold text-foreground">
            Biological sex
          </span>
          <span className="text-[11px] text-muted-foreground">
            Only used for the Mifflin-St Jeor calorie formula
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          {(['female', 'male'] as const).map((sexValue) => {
            const selected = draft.sex === sexValue;
            return (
              <button
                key={sexValue}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelectSex(sexValue)}
                className={`touch-target tactile-press h-10 rounded-xl text-sm font-semibold border transition-colors ${
                  selected
                    ? 'bg-foreground text-background border-foreground'
                    : 'bg-surface-sub/60 text-foreground border-border/60 hover:border-border-focus'
                }`}
              >
                {sexValue === 'female' ? 'Female' : 'Male'}
              </button>
            );
          })}
        </div>
      </div>

      {/* Age, Height, Weight */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label
            htmlFor="onboarding-age"
            className="block text-xs font-medium text-muted-foreground mb-1.5"
          >
            Age (years)
          </label>
          <input
            id="onboarding-age"
            type="number"
            inputMode="numeric"
            min={12}
            max={120}
            value={ageInput}
            onChange={(e) => onAgeChange(e.target.value)}
            onBlur={onAgeBlur}
            className="w-full h-10 px-3.5 text-sm tabular-nums rounded-xl bg-surface-sub border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>

        {draft.unitSystem === 'imperial' ? (
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label
                htmlFor="onboarding-height-ft"
                className="block text-xs font-medium text-muted-foreground mb-1.5"
              >
                Height (ft)
              </label>
              <input
                id="onboarding-height-ft"
                type="number"
                inputMode="numeric"
                min={3}
                max={8}
                value={heightFtInput}
                onChange={(e) =>
                  onImperialHeightChange(e.target.value, heightInInput)
                }
                onBlur={onImperialHeightBlur}
                className="w-full h-10 px-3 text-sm tabular-nums rounded-xl bg-surface-sub border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div>
              <label
                htmlFor="onboarding-height-in"
                className="block text-xs font-medium text-muted-foreground mb-1.5"
              >
                Height (in)
              </label>
              <input
                id="onboarding-height-in"
                type="number"
                inputMode="decimal"
                min={0}
                max={11}
                value={heightInInput}
                onChange={(e) =>
                  onImperialHeightChange(heightFtInput, e.target.value)
                }
                onBlur={onImperialHeightBlur}
                className="w-full h-10 px-3 text-sm tabular-nums rounded-xl bg-surface-sub border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        ) : (
          <div>
            <label
              htmlFor="onboarding-height-cm"
              className="block text-xs font-medium text-muted-foreground mb-1.5"
            >
              Height (cm)
            </label>
            <input
              id="onboarding-height-cm"
              type="number"
              inputMode="decimal"
              min={100}
              max={250}
              value={heightCmInput}
              onChange={(e) => onHeightCmChange(e.target.value)}
              className="w-full h-10 px-3.5 text-sm tabular-nums rounded-xl bg-surface-sub border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        )}

        <div>
          <label
            htmlFor="onboarding-weight"
            className="block text-xs font-medium text-muted-foreground mb-1.5"
          >
            Weight ({draft.unitSystem === 'imperial' ? 'lb' : 'kg'})
          </label>
          <input
            id="onboarding-weight"
            type="number"
            inputMode="decimal"
            step="0.1"
            min={20}
            max={660}
            value={weightInput}
            onChange={(e) => onWeightChange(e.target.value)}
            className="w-full h-10 px-3.5 text-sm tabular-nums rounded-xl bg-surface-sub border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
      </div>

      {/* 4 Everyday Movement Cards */}
      <div className="space-y-2">
        <span className="block text-xs font-semibold text-foreground">
          How active is a typical week for you?
        </span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {ONBOARDING_ACTIVITY_PRESETS.map((preset, idx) => {
            const Icon = ACTIVITY_ICON_LIST[idx] ?? Footprints;
            const selected = draft.activityMultiplier === preset.value;
            return (
              <motion.button
                key={preset.value}
                type="button"
                whileTap={noMotion ? undefined : { scale: 0.98 }}
                transition={SPRING_SNAPPY}
                aria-pressed={selected}
                onClick={() => onSelectActivity(preset.value)}
                className={`touch-target text-left rounded-2xl p-3 border flex items-start gap-2.5 transition-colors ${
                  selected
                    ? 'bg-surface-card border-foreground/45 ring-1 ring-foreground/25'
                    : 'bg-surface-sub/60 border-border/60 hover:border-border-focus'
                }`}
              >
                <span
                  className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 mt-0.5 ${
                    selected
                      ? 'bg-foreground text-background'
                      : 'liquid-pill-glass text-foreground'
                  }`}
                >
                  <Icon className="w-4 h-4" aria-hidden="true" />
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-bold text-foreground">
                    {preset.title}
                  </span>{' '}
                  <span className="block text-[11px] text-muted-foreground mt-0.5 leading-snug">
                    {preset.subtitle}
                  </span>
                </span>
              </motion.button>
            );
          })}
        </div>
      </div>
    </>
  );
}

export interface OnboardingStepFoodStyleProps {
  titleId: string;
  noMotion: boolean;
  isLocalOnly: boolean;
  dietaryPreferences: string[];
  allergies: string[];
  dietaryNote: string;
  onToggleChip: (field: 'dietaryPreferences' | 'allergies', value: string) => void;
  onNoteChange: (note: string) => void;
}

export function OnboardingStepFoodStyle({
  titleId,
  noMotion,
  isLocalOnly,
  dietaryPreferences,
  allergies,
  dietaryNote,
  onToggleChip,
  onNoteChange,
}: OnboardingStepFoodStyleProps) {
  return (
    <>
      <div className="space-y-1.5">
        <h1
          id={titleId}
          className="text-xl sm:text-2xl font-bold tracking-tight text-foreground"
        >
          How do you like to eat?
        </h1>
        <p className="text-sm text-muted-foreground leading-relaxed">
          {isLocalOnly
            ? 'Optional — saved to your profile on this device so your food preferences stay organized.'
            : 'Optional — helps personalize AI Meal Ideas and keeps your food preferences handy.'}
        </p>
      </div>

      {/* Food Style Chips */}
      <div className="space-y-2">
        <span className="block text-xs font-semibold text-foreground">
          Eating style (pick any that fit)
        </span>
        <div className="flex flex-wrap gap-2">
          {ONBOARDING_DIETARY_PRESETS.map((item) => {
            const selected = dietaryPreferences.includes(item.id);
            return (
              <motion.button
                key={item.id}
                type="button"
                whileTap={noMotion ? undefined : { scale: 0.95 }}
                transition={SPRING_SNAPPY}
                aria-pressed={selected}
                onClick={() => onToggleChip('dietaryPreferences', item.id)}
                className={`touch-target inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold border transition-colors ${
                  selected
                    ? 'bg-foreground text-background border-foreground'
                    : 'bg-surface-sub/70 text-foreground border-border/60 hover:border-border-focus'
                }`}
              >
                {selected ? <Check className="w-3 h-3" aria-hidden="true" /> : null}
                <span>{item.label}</span>
              </motion.button>
            );
          })}
        </div>
      </div>

      {/* Allergies Chips */}
      <div className="space-y-2">
        <span className="block text-xs font-semibold text-foreground">
          Allergies or ingredients to avoid
        </span>
        <div className="flex flex-wrap gap-2">
          {ONBOARDING_ALLERGY_PRESETS.map((item) => {
            const selected = allergies.includes(item.id);
            return (
              <motion.button
                key={item.id}
                type="button"
                whileTap={noMotion ? undefined : { scale: 0.95 }}
                transition={SPRING_SNAPPY}
                aria-pressed={selected}
                onClick={() => onToggleChip('allergies', item.id)}
                className={`touch-target inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold border transition-colors ${
                  selected
                    ? 'bg-foreground text-background border-foreground'
                    : 'bg-surface-sub/70 text-foreground border-border/60 hover:border-border-focus'
                }`}
              >
                {selected ? <Check className="w-3 h-3" aria-hidden="true" /> : null}
                <span>{item.label}</span>
              </motion.button>
            );
          })}
        </div>
      </div>

      {/* Optional Note */}
      <div className="space-y-1.5">
        <label
          htmlFor="onboarding-dietary-note"
          className="block text-xs font-medium text-muted-foreground"
        >
          Anything else to keep in mind? (optional)
        </label>
        <input
          id="onboarding-dietary-note"
          type="text"
          maxLength={140}
          placeholder="e.g. No cilantro, quick weekday lunches"
          value={dietaryNote}
          onChange={(e) => onNoteChange(e.target.value)}
          className="w-full h-10 px-3.5 text-sm rounded-xl bg-surface-sub border border-border/60 text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </div>
    </>
  );
}

export interface OnboardingStepPlanRevealProps {
  titleId: string;
  noMotion: boolean;
  planSummarySentence: string;
  previewTargets: {
    dailyCalories: number;
    proteinG: number;
    carbsG: number;
    fatG: number;
    fiberG: number;
    isCustomTweaked: boolean;
  };
  showQuickTweak: boolean;
  tweakCaloriesInput: string;
  tweakProteinInput: string;
  onToggleQuickTweak: () => void;
  onResetQuickTweak: () => void;
  onTweakCaloriesChange: (raw: string) => void;
  onTweakCaloriesBlur: () => void;
  onTweakProteinChange: (raw: string) => void;
  onTweakProteinBlur: () => void;
}

export function OnboardingStepPlanReveal({
  titleId,
  noMotion,
  planSummarySentence,
  previewTargets,
  showQuickTweak,
  tweakCaloriesInput,
  tweakProteinInput,
  onToggleQuickTweak,
  onResetQuickTweak,
  onTweakCaloriesChange,
  onTweakCaloriesBlur,
  onTweakProteinChange,
  onTweakProteinBlur,
}: OnboardingStepPlanRevealProps) {
  const macroTiles = [
    {
      label: 'Protein',
      value: previewTargets.proteinG,
      color: 'var(--macro-protein)',
      Icon: Dumbbell,
    },
    {
      label: 'Carbs',
      value: previewTargets.carbsG,
      color: 'var(--macro-carbs)',
      Icon: Wheat,
    },
    {
      label: 'Fat',
      value: previewTargets.fatG,
      color: 'var(--macro-fat)',
      Icon: Droplets,
    },
    {
      label: 'Fiber',
      value: previewTargets.fiberG,
      color: 'var(--macro-fiber)',
      Icon: Leaf,
    },
  ] as const;

  return (
    <>
      <div className="text-center space-y-2">
        <motion.div
          initial={noMotion ? false : { scale: 0.72, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={noMotion ? { duration: 0.14 } : SPRING_EXPRESSIVE}
          className="w-12 h-12 rounded-full liquid-pill-glass mx-auto flex items-center justify-center text-[var(--macro-carbs)]"
        >
          <CheckCircle2 className="w-6 h-6" aria-hidden="true" />
        </motion.div>
        <h1
          id={titleId}
          className="text-xl sm:text-2xl font-bold tracking-tight text-foreground"
        >
          Your daily plan is ready
        </h1>
        <p className="text-xs sm:text-sm text-muted-foreground max-w-md mx-auto leading-relaxed">
          {planSummarySentence}
        </p>
      </div>

      {/* Hero Calorie Reveal */}
      <motion.div
        initial={noMotion ? false : { opacity: 0, scale: 0.94, y: 12 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={noMotion ? { duration: 0.14 } : SPRING_EXPRESSIVE}
        data-testid="onboarding-calories-reveal"
        className="rounded-3xl surface-glass-card p-5 text-center space-y-1"
      >
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--macro-calories)]">
          <Flame className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Daily Energy Target</span>
        </div>
        <div className="text-4xl sm:text-5xl font-bold tracking-tight text-foreground tabular-nums">
          <AnimatedNumber value={previewTargets.dailyCalories} />
          <span className="text-base sm:text-lg font-semibold text-muted-foreground ml-1.5">
            kcal
          </span>
        </div>
      </motion.div>

      {/* 4 Staggered Macro Tiles */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {macroTiles.map((macro, idx) => (
          <motion.div
            key={macro.label}
            initial={noMotion ? false : { opacity: 0, y: 14, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={
              noMotion
                ? { duration: 0.12 }
                : { ...SPRING_EXPRESSIVE, delay: 0.05 + idx * 0.05 }
            }
            className="rounded-2xl bg-surface-sub/80 border border-border/60 p-3 text-center"
          >
            <div
              className="inline-flex items-center justify-center gap-1 text-xs font-semibold"
              style={{ color: macro.color }}
            >
              <macro.Icon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{macro.label}</span>
            </div>
            <div className="text-lg font-bold text-foreground tabular-nums mt-0.5">
              <AnimatedNumber value={macro.value} />g
            </div>
          </motion.div>
        ))}
      </div>

      {/* Optional Quick Tweak */}
      <div className="rounded-2xl bg-surface-sub/55 border border-border/50 p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={showQuickTweak}
            onClick={onToggleQuickTweak}
            className="touch-target inline-flex items-center gap-1.5 text-xs font-semibold text-foreground hover:opacity-90"
          >
            <SlidersHorizontal
              className="w-3.5 h-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <span>Quick tweak</span>
          </button>
          {previewTargets.isCustomTweaked ? (
            <button
              type="button"
              onClick={onResetQuickTweak}
              className="text-[11px] font-semibold text-[var(--macro-calories)] hover:underline"
            >
              Reset to calculated
            </button>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              Adjust anytime in Settings
            </span>
          )}
        </div>

        {showQuickTweak ? (
          <div className="grid grid-cols-2 gap-3 pt-1">
            <div>
              <label
                htmlFor="onboarding-tweak-calories"
                className="block text-[11px] font-medium text-muted-foreground mb-1"
              >
                Daily Calories (kcal)
              </label>
              <input
                id="onboarding-tweak-calories"
                type="number"
                inputMode="numeric"
                min={500}
                max={10000}
                step={50}
                value={tweakCaloriesInput}
                onChange={(e) => onTweakCaloriesChange(e.target.value)}
                onBlur={onTweakCaloriesBlur}
                className="w-full h-9 px-3 text-sm tabular-nums rounded-xl bg-card border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div>
              <label
                htmlFor="onboarding-tweak-protein"
                className="block text-[11px] font-medium text-muted-foreground mb-1"
              >
                Protein (g)
              </label>
              <input
                id="onboarding-tweak-protein"
                type="number"
                inputMode="numeric"
                min={20}
                max={500}
                step={5}
                value={tweakProteinInput}
                onChange={(e) => onTweakProteinChange(e.target.value)}
                onBlur={onTweakProteinBlur}
                className="w-full h-9 px-3 text-sm tabular-nums rounded-xl bg-card border border-border/60 text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
