'use client';

import React, { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { AnimatePresence, motion } from 'motion/react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, generateId } from '@/lib/db/opencalory-db';
import { getTodayIsoDate, useLoggerStore } from '@/stores/logger-store';
import { useLocalOnlyConfig } from '@/lib/config/local-only';
import { DEFAULT_RDA_MICROS, resolveGoalsForDate } from '@/lib/nutrition/goals';
import { aggregateDailySummary } from '@/lib/nutrition/daily-summary';
import { computeAdaptiveTdee } from '@/lib/nutrition/adaptive-tdee';
import { computeRangeAnalytics } from '@/lib/nutrition/analytics';
import { formatWeight, resolveUnitSystem } from '@/lib/nutrition/unit-conversion';
import { offsetIsoDate } from '@/lib/recipes/recipe-builder';
import { MacroBentoGrid, type DayNutritionPoint } from '@/components/dashboard/macro-bento-grid';
import { HabitsAnalyticsGrid, type LoggedDayDot } from '@/components/dashboard/habits-analytics-grid';
import { MicronutrientPanel } from '@/components/dashboard/micronutrient-panel';
import { AppShell } from '@/components/shell/app-shell';
import { SettingsHeaderLink } from '@/components/shell/settings-header-link';
import { DatePickerPopover } from '@/components/log/date-picker-popover';
import {
  DiaryEntriesView,
  DiaryLogEntryRow,
  DiaryViewToggle,
  EmptyDiaryPlateIcon,
  cloneEntrySnapshot,
  useDiaryViewMode,
} from '@/components/log/diary-entries-view';
import { FoodRowSkeleton } from '@/components/ui/skeleton';
import { PageStagger, ScrollReveal, StaggerItem } from '@/components/motion/motion-primitives';
import { SPRING_EXPRESSIVE, isTestEnvironment, runViewTransition, triggerHaptic } from '@/lib/motion';
import type { FoodLogEntry, UserGoals } from '@/types/nutrition';
import { Calendar, ChevronLeft, ChevronRight, Plus, RotateCcw, Scale, SlidersHorizontal, Sparkles, X } from 'lucide-react';

const FALLBACK_GOALS: UserGoals = {
  id: 'active',
  dailyCalories: 2000,
  proteinG: 150,
  carbsG: 200,
  fatG: 65,
  fiberG: 30,
  micronutrientTargets: { ...DEFAULT_RDA_MICROS },
  mealSlots: [],
  weightUnit: 'kg',
  updatedAt: 0,
};

const nowMs = () => Date.now();

function formatUpperHeaderDate(iso: string): { kicker: string; isToday: boolean } {
  const [y, m, d] = iso.split('-').map(Number);
  return {
    kicker: new Date(y, m - 1, d)
      .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
      .toUpperCase(),
    isToday: iso === getTodayIsoDate(),
  };
}

function computeRollingWeeklySummary(logs: FoodLogEntry[], goals: UserGoals) {
  const loggedDays = new Set(logs.map((l) => l.date)).size;
  if (loggedDays <= 1) return aggregateDailySummary(logs, goals);
  const factor = 1 / loggedDays;
  const scaled: FoodLogEntry[] = logs.map((l) => {
    const snap = l.nutritionSnapshot;
    const scaledMicros: Record<string, number> = {};
    if (snap?.micros) {
      for (const [k, v] of Object.entries(snap.micros)) {
        if (typeof v === 'number' && Number.isFinite(v)) scaledMicros[k] = v * factor;
      }
    }
    return {
      ...l,
      nutritionSnapshot: {
        calories: (snap?.calories ?? 0) * factor,
        protein: (snap?.protein ?? 0) * factor,
        carbs: (snap?.carbs ?? 0) * factor,
        fat: (snap?.fat ?? 0) * factor,
        fiber: (snap?.fiber ?? 0) * factor,
        micros: scaledMicros,
      },
    };
  });
  return aggregateDailySummary(scaled, goals);
}

export default function HomePage() {
  const activeDate = useLoggerStore((s) => s.activeDate);
  const dateDirection = useLoggerStore((s) => s.dateDirection);
  const setActiveDate = useLoggerStore((s) => s.setActiveDate);
  const openSheet = useLoggerStore((s) => s.openSheet);
  const openOnboarding = useLoggerStore((s) => s.openOnboarding);
  const setEditingEntry = useLoggerStore((s) => s.setEditingEntry);
  const showUndoToast = useLoggerStore((s) => s.showUndoToast);
  const { isLocalOnly } = useLocalOnlyConfig();
  const [expandedEntryId, setExpandedEntryId] = useState<string | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [diaryViewMode, setDiaryViewMode] = useDiaryViewMode();
  const headerTouchStartX = useRef<number | null>(null);

  const windowStartDate = useMemo(() => offsetIsoDate(activeDate, -29), [activeDate]);
  const rangeLogs = useLiveQuery(async () => {
    const rows = await db.foodLogs.where('date').between(windowStartDate, activeDate, true, true).toArray();
    setHasLoadedOnce(true);
    return rows;
  }, [windowStartDate, activeDate]);
  const userGoals = useLiveQuery(() => db.userGoals.get('active'), []);
  const weightLogs = useLiveQuery(() => db.weightLogs.toArray(), []);

  const [targetsPromptDismissed, setTargetsPromptDismissed] = useState(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage?.getItem('opencalory-onboard-targets-dismissed') === '1';
    } catch {
      return false;
    }
  });

  const showFirstRunTargetsCard =
    !targetsPromptDismissed &&
    userGoals !== undefined &&
    Boolean(userGoals?.onboardingDismissedAt) &&
    !userGoals?.onboardingCompletedAt &&
    !userGoals?.profile &&
    userGoals?.targetMode !== 'custom';

  const activeGoals = userGoals ?? FALLBACK_GOALS;
  const weightUnit: 'kg' | 'lb' = resolveUnitSystem(activeGoals) === 'imperial' ? 'lb' : 'kg';
  const resolvedActiveGoals = useMemo(() => resolveGoalsForDate(activeGoals, activeDate), [activeGoals, activeDate]);
  const safeRangeLogs = useMemo(() => rangeLogs ?? [], [rangeLogs]);
  const safeWeightLogs = useMemo(() => weightLogs ?? [], [weightLogs]);

  const adaptive = useMemo(
    () => computeAdaptiveTdee({ weights: safeWeightLogs, foodLogs: safeRangeLogs, goals: activeGoals, today: activeDate }),
    [safeWeightLogs, safeRangeLogs, activeGoals, activeDate]
  );

  const weekStartDate = useMemo(() => offsetIsoDate(activeDate, -6), [activeDate]);
  const logsByDate = useMemo(() => {
    const grouped = new Map<string, FoodLogEntry[]>();
    for (const entry of safeRangeLogs) {
      const bucket = grouped.get(entry.date);
      if (bucket) bucket.push(entry);
      else grouped.set(entry.date, [entry]);
    }
    return grouped;
  }, [safeRangeLogs]);

  const activeLogs = useMemo(() => logsByDate.get(activeDate) ?? [], [logsByDate, activeDate]);
  const weeklyLogs = useMemo(
    () => safeRangeLogs.filter((l) => l.date >= weekStartDate && l.date <= activeDate),
    [safeRangeLogs, weekStartDate, activeDate]
  );
  const summary = useMemo(() => aggregateDailySummary(activeLogs, resolvedActiveGoals), [activeLogs, resolvedActiveGoals]);
  const rolling7d = useMemo(
    () => computeRangeAnalytics(safeRangeLogs, activeGoals, activeDate, 7, adaptive.latestTrendKg),
    [safeRangeLogs, activeGoals, activeDate, adaptive.latestTrendKg]
  );
  const weeklyMicroSummary = useMemo(() => computeRollingWeeklySummary(weeklyLogs, activeGoals), [weeklyLogs, activeGoals]);

  const weeklyDays: DayNutritionPoint[] = useMemo(() => {
    const days: DayNutritionPoint[] = [];
    for (let i = -6; i <= 0; i++) {
      const iso = offsetIsoDate(activeDate, i);
      const dayEntries = logsByDate.get(iso) ?? [];
      const dayGoals = resolveGoalsForDate(activeGoals, iso);
      const [y, m, d] = iso.split('-').map(Number);
      let cal = 0, pro = 0, fat = 0, carbs = 0;
      for (const e of dayEntries) {
        cal += Number(e.nutritionSnapshot?.calories) || 0;
        pro += Number(e.nutritionSnapshot?.protein) || 0;
        fat += Number(e.nutritionSnapshot?.fat) || 0;
        carbs += Number(e.nutritionSnapshot?.carbs) || 0;
      }
      days.push({
        date: iso,
        dayLetter: new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'narrow' }).toUpperCase(),
        calories: Math.round(cal),
        protein: Math.round(pro),
        fat: Math.round(fat),
        carbs: Math.round(carbs),
        caloriesTarget: dayGoals.dailyCalories,
        proteinTarget: dayGoals.proteinG,
        fatTarget: dayGoals.fatG,
        carbsTarget: dayGoals.carbsG,
        isSelected: iso === activeDate,
      });
    }
    return days;
  }, [activeDate, logsByDate, activeGoals]);

  const thirtyDayDots: LoggedDayDot[] = useMemo(() => {
    const dots: LoggedDayDot[] = [];
    for (let i = -29; i <= 0; i++) {
      const iso = offsetIsoDate(activeDate, i);
      const entries = logsByDate.get(iso) ?? [];
      const dayTarget = resolveGoalsForDate(activeGoals, iso).dailyCalories;
      const cal = entries.reduce((sum, e) => sum + (Number(e.nutritionSnapshot?.calories) || 0), 0);
      dots.push({
        date: iso,
        hasLogs: entries.length > 0,
        intensity: entries.length === 0 ? 'none' : dayTarget > 0 && cal < dayTarget * 0.5 ? 'partial' : 'logged',
        calories: Math.round(cal),
        targetCalories: dayTarget,
      });
    }
    return dots;
  }, [activeDate, logsByDate, activeGoals]);

  const sortedLogs = useMemo(() => [...activeLogs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)), [activeLogs]);

  const handleDeleteEntry = async (entry: FoodLogEntry) => {
    const snapshot = cloneEntrySnapshot(entry);
    try {
      await db.foodLogs.delete(entry.id);
      triggerHaptic(12);
      setExpandedEntryId((prev) => (prev === entry.id ? null : prev));
      showUndoToast({
        message: `Removed ${entry.name}`,
        onUndo: async () => {
          await db.foodLogs.put(snapshot);
        },
      });
    } catch (err) {
      console.error('Failed to delete log entry:', err);
    }
  };

  const handleDuplicateEntry = async (entry: FoodLogEntry) => {
    try {
      await db.foodLogs.add({ ...entry, id: generateId(), date: activeDate, createdAt: nowMs() });
      triggerHaptic(10);
    } catch (err) {
      console.error('Failed to duplicate log entry:', err);
    }
  };

  const navigateDate = (iso: string, direction?: 'forward' | 'backward' | null) => {
    triggerHaptic(8);
    runViewTransition(() => setActiveDate(iso), {
      direction: direction ?? (iso > activeDate ? 'forward' : iso < activeDate ? 'backward' : null),
    });
  };

  const dateInfo = formatUpperHeaderDate(activeDate);
  const dateSlideClass =
    dateDirection === 'forward' ? 'slide-enter-right' : dateDirection === 'backward' ? 'slide-enter-left' : '';

  return (
    <AppShell>
      <PageStagger className="flex flex-col gap-5 sm:gap-7 px-4 sm:px-6 lg:px-8 pt-3 sm:pt-6 pb-8">
        <StaggerItem>
          <header
            onTouchStart={(e) => { headerTouchStartX.current = e.touches[0]?.clientX ?? null; }}
            onTouchEnd={(e) => {
              if (headerTouchStartX.current === null) return;
              const dx = (e.changedTouches[0]?.clientX ?? headerTouchStartX.current) - headerTouchStartX.current;
              headerTouchStartX.current = null;
              if (Math.abs(dx) >= 48) navigateDate(offsetIsoDate(activeDate, dx > 0 ? -1 : 1), dx > 0 ? 'backward' : 'forward');
            }}
            className="flex items-center justify-between gap-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2.5">
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground truncate">Dashboard</h1>
                <span className="text-xs font-medium text-muted-foreground hidden sm:inline">openCalory</span>
              </div>
              <div className="flex items-center gap-1.5 min-w-0 mt-1">
                <DatePickerPopover
                  activeDate={activeDate}
                  onSelectDate={(iso) => navigateDate(iso)}
                  align="left"
                  trigger={
                    <button
                      type="button"
                      title="Choose date"
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full liquid-pill-glass text-[11px] font-medium text-muted-foreground hover:text-foreground max-w-full"
                    >
                      <Calendar className="w-3 h-3 text-muted-foreground shrink-0" aria-hidden="true" />
                      <span className="truncate" suppressHydrationWarning>{dateInfo.kicker}</span>
                    </button>
                  }
                />
                {!dateInfo.isToday && (
                  <button
                    type="button"
                    onClick={() => navigateDate(getTodayIsoDate())}
                    className="touch-target inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold liquid-pill-glass text-foreground shrink-0"
                  >
                    <RotateCcw className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>Today</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={() => navigateDate(offsetIsoDate(activeDate, -1), 'backward')}
                aria-label="Previous day"
                className="touch-target w-11 h-11 sm:w-9 sm:h-9 rounded-full flex items-center justify-center liquid-pill-glass text-muted-foreground hover:text-foreground"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => navigateDate(offsetIsoDate(activeDate, 1), 'forward')}
                aria-label="Next day"
                className="touch-target w-11 h-11 sm:w-9 sm:h-9 rounded-full flex items-center justify-center liquid-pill-glass text-muted-foreground hover:text-foreground"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <SettingsHeaderLink />
            </div>
          </header>
        </StaggerItem>

        <AnimatePresence>
          {showFirstRunTargetsCard && (
            <motion.div
              key="first-run-targets-banner"
              initial={isTestEnvironment() ? false : { opacity: 0, y: -12, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={isTestEnvironment() ? undefined : { opacity: 0, y: -10, scale: 0.96 }}
              transition={SPRING_EXPRESSIVE}
              data-testid="first-run-targets-banner"
              className="bg-card border border-border rounded-2xl px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <div className="w-9 h-9 rounded-full liquid-pill-glass flex items-center justify-center text-foreground shrink-0">
                  <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-bold text-foreground">Personalize your daily targets</p>
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    You&apos;re starting on the 2,000 kcal default. Take 30 seconds for a guided plan tailored to you.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => { triggerHaptic(8); openOnboarding(); }}
                  className="touch-target px-4 py-2 rounded-full liquid-pill-primary text-xs font-semibold"
                >
                  Set My Targets
                </button>
                <button
                  type="button"
                  aria-label="Dismiss target calibration prompt"
                  onClick={() => {
                    triggerHaptic(6);
                    setTargetsPromptDismissed(true);
                    try { window.localStorage?.setItem('opencalory-onboard-targets-dismissed', '1'); } catch {}
                  }}
                  className="touch-target tactile-press w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-surface-sub"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div style={{ viewTransitionName: 'date-stage' }} className="space-y-5 sm:space-y-6">
          <div key={`bento-${activeDate}`} className={`grid grid-cols-1 md:grid-cols-12 gap-4 sm:gap-5 lg:gap-6 md:items-stretch ${dateSlideClass}`}>
            <StaggerItem className="md:col-span-6 lg:col-span-5 flex">
              <MacroBentoGrid summary={summary} weeklyDays={weeklyDays} onSelectDate={(iso) => navigateDate(iso)} className="w-full" />
            </StaggerItem>
            <StaggerItem className="md:col-span-6 lg:col-span-7">
              <HabitsAnalyticsGrid summary={summary} weeklyDays={weeklyDays} thirtyDayDots={thirtyDayDots} onSelectDate={(iso) => navigateDate(iso)} />
            </StaggerItem>
          </div>

          <ScrollReveal className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5 lg:gap-6 items-start">
            <div className="lg:col-span-7 space-y-5 sm:space-y-6">
              <div data-testid="dashboard-quick-tools" className={`grid gap-2.5 sm:gap-4 ${isLocalOnly ? 'grid-cols-1' : 'grid-cols-2'}`}>
                {!isLocalOnly && (
                  <button
                    type="button"
                    onClick={() => { triggerHaptic(8); openSheet('meal-ideas'); }}
                    className="touch-target tactile-press macro-card-interactive bg-card border border-border rounded-2xl p-2.5 sm:p-4 text-left flex items-center gap-2 sm:gap-3 min-w-0"
                  >
                    <span className="w-8 h-8 sm:w-9 sm:h-9 rounded-full liquid-pill-glass flex items-center justify-center text-foreground shrink-0">
                      <Sparkles className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs sm:text-sm font-bold text-foreground truncate">AI Meal Ideas</span>
                      <span className="block text-[11px] text-muted-foreground truncate tabular-nums">
                        {summary.calories.remaining > 0 ? `${Math.round(summary.calories.remaining).toLocaleString('en-US')} kcal left` : 'Fill remaining macros'}
                      </span>
                    </span>
                  </button>
                )}

                <div className="macro-card-interactive bg-card border border-border rounded-2xl p-2.5 sm:p-4 flex items-center justify-between gap-1.5 sm:gap-2 min-w-0">
                  <Link
                    href="/trends"
                    onClick={() => triggerHaptic(8)}
                    title={rolling7d.rolling7dSummary.loggedDays > 0 ? `7D avg ${Math.round(rolling7d.avgCalories).toLocaleString('en-US')} kcal — Open Trends` : 'Open Trends'}
                    className="touch-target tactile-press flex items-center gap-2 sm:gap-3 min-w-0 flex-1"
                  >
                    <span className="w-8 h-8 sm:w-9 sm:h-9 rounded-full liquid-pill-glass flex items-center justify-center text-foreground shrink-0">
                      <Scale className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs sm:text-sm font-bold text-foreground whitespace-nowrap">
                        {adaptive.latestTrendKg !== null
                          ? formatWeight(adaptive.latestTrendKg, weightUnit)
                          : adaptive.latestScaleKg !== null
                            ? formatWeight(adaptive.latestScaleKg, weightUnit)
                            : 'Weight'}
                      </span>
                      <span className="block text-[11px] text-muted-foreground whitespace-nowrap">
                        {adaptive.latestTrendKg !== null ? 'EMA trend' : adaptive.latestScaleKg !== null ? 'Latest scale' : 'Trends'}
                      </span>
                    </span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => { triggerHaptic(8); openSheet('weight'); }}
                    aria-label="Log weigh-in"
                    title="Log weigh-in"
                    className="touch-target w-7 h-7 sm:w-9 sm:h-9 rounded-full liquid-pill-glass text-muted-foreground hover:text-foreground inline-flex items-center justify-center shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <section aria-labelledby="logged-entries-heading" className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                  <div className="flex items-baseline gap-2">
                    <h2 id="logged-entries-heading" className="text-base font-bold tracking-tight text-foreground">Logged Entries</h2>
                    {sortedLogs.length > 0 && (
                      <span className="text-xs font-medium text-muted-foreground tabular-nums">
                        {sortedLogs.length} {sortedLogs.length === 1 ? 'item' : 'items'}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 sm:gap-2.5">
                    <DiaryViewToggle value={diaryViewMode} onChange={setDiaryViewMode} />
                    <button
                      type="button"
                      onClick={() => openSheet('search')}
                      aria-label="Add food"
                      className="touch-target flex items-center gap-1 px-3 py-1 rounded-full liquid-pill-glass text-xs font-semibold text-foreground"
                    >
                      <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Add</span>
                    </button>
                    <Link href="/log" className="touch-target py-1 px-1.5 -mr-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground transition-colors">
                      See All
                    </Link>
                  </div>
                </div>

                {hasLoadedOnce && rangeLogs === undefined ? (
                  <FoodRowSkeleton count={3} />
                ) : (
                  <DiaryEntriesView
                    entries={sortedLogs}
                    viewMode={diaryViewMode}
                    onAddForMeal={(mealId) => openSheet('search', mealId)}
                    renderEntry={(log, idx, { showMealPill }) => (
                      <DiaryLogEntryRow
                        key={log.id}
                        entry={log}
                        index={idx}
                        showMealPill={showMealPill}
                        isExpanded={expandedEntryId === log.id}
                        variant="home"
                        onToggleExpand={() => setExpandedEntryId((prev) => (prev === log.id ? null : log.id))}
                        onEdit={() => { triggerHaptic(8); setEditingEntry(log); }}
                        onDuplicate={() => void handleDuplicateEntry(log)}
                        onDelete={() => void handleDeleteEntry(log)}
                      />
                    )}
                    emptyState={
                      <div className="rounded-2xl bg-card border border-border/50 p-6 sm:p-8 text-center">
                        <EmptyDiaryPlateIcon />
                        <p className="text-sm font-semibold text-foreground">No entries logged yet</p>
                        <p className="text-xs text-muted-foreground mt-1 max-w-[34ch] mx-auto">
                          Search offline staples, scan a barcode, or snap a meal photo to log your day.
                        </p>
                        <button
                          type="button"
                          onClick={() => openSheet('search')}
                          className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 rounded-full liquid-pill-primary text-xs font-semibold"
                        >
                          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Log Food</span>
                        </button>
                      </div>
                    }
                  />
                )}
              </section>
            </div>

            <div className="lg:col-span-5 lg:sticky lg:top-[max(1.5rem,env(safe-area-inset-top))]">
              <MicronutrientPanel
                micros={summary.micros}
                weeklyMicros={weeklyMicroSummary.micros}
                netCarbsG={summary.netCarbsG}
                weeklyNetCarbsG={weeklyMicroSummary.netCarbsG}
                potassiumSodiumRatio={summary.potassiumSodiumRatio}
                weeklyPotassiumSodiumRatio={weeklyMicroSummary.potassiumSodiumRatio}
                todayLogs={activeLogs}
                weeklyLogs={weeklyLogs}
              />
            </div>
          </ScrollReveal>
        </div>
      </PageStagger>
    </AppShell>
  );
}
