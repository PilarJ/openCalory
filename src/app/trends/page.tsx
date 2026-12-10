'use client';

import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Activity, BarChart3, Plus, Scale } from 'lucide-react';
import { db } from '@/lib/db/opencalory-db';
import { DEFAULT_RDA_MICROS, resolveGoalsForDate } from '@/lib/nutrition/goals';
import { aggregateDailySummary } from '@/lib/nutrition/daily-summary';
import {
  buildWeeklyCheckInProposal,
  computeAdaptiveTdee,
  toLocalIsoDate,
  type AdaptiveTdeeResult,
} from '@/lib/nutrition/adaptive-tdee';
import { computeRangeAnalytics, type RangeDays } from '@/lib/nutrition/analytics';
import { offsetIsoDate } from '@/lib/recipes/recipe-builder';
import { AppShell } from '@/components/shell/app-shell';
import { SettingsHeaderLink } from '@/components/shell/settings-header-link';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { InfoPopover } from '@/components/ui/info-popover';
import { WeightTrendChart } from '@/components/trends/weight-trend-chart';
import { TdeeChart } from '@/components/trends/tdee-chart';
import { IntakeTrendChart } from '@/components/trends/intake-trend-chart';
import { WeeklyCheckInCard } from '@/components/trends/weekly-checkin-card';
import { WeightHistoryList } from '@/components/trends/weight-history-list';
import { formatInt } from '@/components/trends/chart-utils';
import { formatWeight, resolveUnitSystem } from '@/lib/nutrition/unit-conversion';
import { MicronutrientPanel } from '@/components/dashboard/micronutrient-panel';
import { AnimatedNumber, PageStagger, ScrollReveal, StaggerItem } from '@/components/motion/motion-primitives';
import { useLoggerStore } from '@/stores/logger-store';
import { triggerHaptic } from '@/lib/motion';
import type { FoodLogEntry, UserGoals, WeightLogEntry } from '@/types/nutrition';

const RANGE_OPTIONS = [
  { value: '7', label: '7D' },
  { value: '14', label: '14D' },
  { value: '30', label: '30D' },
  { value: '90', label: '90D' },
] as const;

const INTAKE_MODE_OPTIONS = [
  { value: 'calories', label: 'Calories' },
  { value: 'macros', label: 'Macros' },
] as const;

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

const EMPTY_SUBSCRIBE = () => () => {};

function computeRollingWeeklySummary(logs: FoodLogEntry[], goals: UserGoals) {
  const loggedDays = new Set(logs.map((l) => l.date)).size;
  if (loggedDays <= 1) return aggregateDailySummary(logs, goals);
  const factor = 1 / loggedDays;
  return aggregateDailySummary(
    logs.map((l) => {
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
    }),
    goals
  );
}

const formatSignedKcal = (val: number): string => {
  const r = Math.round(val);
  return r > 0 ? `+${formatInt(r)}` : r < 0 ? `-${formatInt(Math.abs(r))}` : '0';
};

export default function TrendsPage() {
  const isClient = React.useSyncExternalStore(EMPTY_SUBSCRIBE, () => true, () => false);
  const [clientNowMs] = useState(() => Date.now());
  const nowMs = isClient ? clientNowMs : 0;
  const today = useMemo(() => toLocalIsoDate(clientNowMs), [clientNowMs]);
  const queryStartDate = useMemo(() => offsetIsoDate(today, -89), [today]);

  const [rangeStr, setRangeStr] = useState<'7' | '14' | '30' | '90'>('30');
  const [intakeMode, setIntakeMode] = useState<'calories' | 'macros'>('calories');
  const openSheet = useLoggerStore((s) => s.openSheet);
  const setEditingWeight = useLoggerStore((s) => s.setEditingWeight);

  const rangeDays = Number(rangeStr) as RangeDays;
  const rangeStartDate = useMemo(() => offsetIsoDate(today, -(rangeDays - 1)), [today, rangeDays]);
  const weekStartDate = useMemo(() => offsetIsoDate(today, -6), [today]);

  const foodLogs = useLiveQuery(
    () => db.foodLogs.where('date').between(queryStartDate, today, true, true).toArray(),
    [queryStartDate, today]
  );
  const weightLogs = useLiveQuery(() => db.weightLogs.toArray(), []);
  const userGoals = useLiveQuery(() => db.userGoals.get('active'), []);

  const activeGoals = userGoals ?? FALLBACK_GOALS;
  const weightUnit: 'kg' | 'lb' = resolveUnitSystem(activeGoals) === 'imperial' ? 'lb' : 'kg';
  const safeFoodLogs = useMemo(() => foodLogs ?? [], [foodLogs]);
  const safeWeightLogs = useMemo(() => weightLogs ?? [], [weightLogs]);

  const adaptive = useMemo(
    () => computeAdaptiveTdee({ weights: safeWeightLogs, foodLogs: safeFoodLogs, goals: activeGoals, today }),
    [safeWeightLogs, safeFoodLogs, activeGoals, today]
  );
  const proposal = useMemo(() => buildWeeklyCheckInProposal(activeGoals, adaptive, nowMs), [activeGoals, adaptive, nowMs]);
  const analytics = useMemo(
    () => computeRangeAnalytics(safeFoodLogs, activeGoals, today, rangeDays, adaptive.latestTrendKg),
    [safeFoodLogs, activeGoals, today, rangeDays, adaptive.latestTrendKg]
  );
  const visibleWeightPoints = useMemo(
    () => adaptive.weightSeries.filter((p) => p.date >= rangeStartDate && p.date <= today),
    [adaptive.weightSeries, rangeStartDate, today]
  );
  const rangedAdaptive: AdaptiveTdeeResult = useMemo(() => {
    if (adaptive.status !== 'ready') return adaptive;
    const filtered = adaptive.tdeeSeries.filter((p) => p.date >= rangeStartDate && p.date <= today);
    return { ...adaptive, tdeeSeries: filtered.length > 0 ? filtered : adaptive.tdeeSeries };
  }, [adaptive, rangeStartDate, today]);

  const todayLogs = useMemo(() => safeFoodLogs.filter((l) => l.date === today), [safeFoodLogs, today]);
  const weeklyLogs = useMemo(
    () => safeFoodLogs.filter((l) => l.date >= weekStartDate && l.date <= today),
    [safeFoodLogs, weekStartDate, today]
  );
  const todaySummary = useMemo(
    () => aggregateDailySummary(todayLogs, resolveGoalsForDate(activeGoals, today)),
    [todayLogs, activeGoals, today]
  );
  const weeklyMicroSummary = useMemo(() => computeRollingWeeklySummary(weeklyLogs, activeGoals), [weeklyLogs, activeGoals]);

  const openWeighIn = (entry: WeightLogEntry | null) => {
    triggerHaptic(8);
    setEditingWeight(entry);
    openSheet('weight');
  };

  const macroSplitCols = [
    { pct: analytics.macroPct.protein, avg: analytics.avgProtein, code: 'P', color: 'var(--macro-protein)', round: 'rounded-l-full' },
    { pct: analytics.macroPct.carbs, avg: analytics.avgCarbs, code: 'C', color: 'var(--macro-carbs)', round: '' },
    { pct: analytics.macroPct.fat, avg: analytics.avgFat, code: 'F', color: 'var(--macro-fat)', round: 'rounded-r-full' },
  ];

  return (
    <AppShell>
      <PageStagger className="flex flex-col gap-5 sm:gap-6 px-4 sm:px-6 lg:px-8 pt-3 sm:pt-6 pb-8">
        <StaggerItem>
          <header className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Trends</h1>
              <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">
                Weight trend, observed expenditure &amp; multi-day nutrition
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                role="group"
                ariaLabel="Analytics time range"
                value={rangeStr}
                onChange={(next) => { triggerHaptic(6); setRangeStr(next); }}
                className="bg-card border border-border/50 p-0.5"
                buttonClassName="px-3 py-2 sm:py-1 text-xs"
                options={RANGE_OPTIONS}
              />
              <button
                type="button"
                onClick={() => openWeighIn(null)}
                className="touch-target tactile-press inline-flex items-center gap-1 px-3.5 min-h-[44px] sm:min-h-[36px] py-2 sm:py-1.5 rounded-full bg-foreground text-background text-xs font-semibold hover:opacity-90 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Weigh In</span>
              </button>
              <SettingsHeaderLink />
            </div>
          </header>
        </StaggerItem>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-4 sm:gap-5 lg:gap-6 items-start">
          {proposal?.eligible && (
            <StaggerItem className="md:col-span-12">
              <WeeklyCheckInCard goals={activeGoals} proposal={proposal} unit={weightUnit} />
            </StaggerItem>
          )}

          <StaggerItem className="md:col-span-12 grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div className="col-span-2 lg:col-span-1 macro-card-interactive bg-card border border-border/50 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground whitespace-nowrap">
                  <span>Weekly Calorie Bank</span>
                  <InfoPopover
                    label="Weekly Calorie Bank"
                    description="Tracks your cumulative calorie balance across the week so higher- and lower-intake days average out naturally."
                  />
                </div>
                <span className="lg:hidden text-[11px] font-medium text-muted-foreground tabular-nums whitespace-nowrap">
                  Last 7D · {analytics.rolling7dSummary.loggedDays}/7 logged
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-xl font-bold tabular-nums text-foreground">
                  <AnimatedNumber value={analytics.weeklyNetBalance} format={formatSignedKcal} />{' '}
                  <span className="text-xs font-normal text-muted-foreground">kcal</span>
                </div>
                <span className="lg:hidden text-[11px] text-muted-foreground tabular-nums">
                  {analytics.weeklyNetBalance > 0 ? 'Net surplus' : analytics.weeklyNetBalance < 0 ? 'Net deficit' : 'On target'}
                </span>
              </div>
              <div className="hidden lg:block text-[11px] text-muted-foreground tabular-nums">
                Last 7D ({analytics.rolling7dSummary.loggedDays}/7 logged)
              </div>
            </div>

            <div className="col-span-1 macro-card-interactive bg-card border border-border/50 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">Daily Avg Intake</div>
              <div className="text-lg sm:text-xl font-bold tabular-nums text-foreground whitespace-nowrap">
                <AnimatedNumber value={analytics.avgCalories} format={formatInt} />{' '}
                <span className="text-xs font-normal text-muted-foreground">kcal</span>
              </div>
              <div className="text-[11px] text-muted-foreground tabular-nums truncate">
                Target {formatInt(analytics.avgTargetCalories)} kcal
              </div>
            </div>

            <div className="col-span-1 macro-card-interactive bg-card border border-border/50 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between gap-1.5 min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">Density &amp; Protein</div>
              <div className="text-lg sm:text-xl font-bold tabular-nums text-foreground whitespace-nowrap">
                {analytics.proteinPerKg !== null ? analytics.proteinPerKg.toFixed(2) : '—'}{' '}
                <span className="text-xs font-normal text-muted-foreground">g/kg</span>
              </div>
              <div className="text-[11px] text-muted-foreground tabular-nums truncate">
                Fiber {analytics.fiberPer1000Kcal !== null ? `${analytics.fiberPer1000Kcal.toFixed(1)} g / 1k` : '—'}
              </div>
            </div>

            <div className="col-span-2 lg:col-span-1 macro-card-interactive bg-card border border-border/50 rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between gap-2.5 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Macro Split</span>
                <span className="lg:hidden text-[11px] text-muted-foreground tabular-nums">Daily avg ({rangeDays}D)</span>
              </div>
              <div aria-hidden="true" className="w-full h-2 rounded-full bg-surface-sub overflow-hidden flex gap-0.5">
                {macroSplitCols.map((m) =>
                  m.pct > 0 ? <div key={m.code} className={`h-full ${m.round}`} style={{ width: `${m.pct}%`, backgroundColor: m.color }} /> : null
                )}
              </div>
              <div className="grid grid-cols-3 gap-2 tabular-nums">
                {macroSplitCols.map((m) => (
                  <div key={m.code} className="min-w-0">
                    <div className="text-sm font-bold whitespace-nowrap" style={{ color: m.color }}>
                      <AnimatedNumber value={m.pct} />% {m.code}
                    </div>
                    <div className="text-[11px] text-muted-foreground whitespace-nowrap">{Math.round(m.avg)}g/d</div>
                  </div>
                ))}
              </div>
            </div>
          </StaggerItem>

          <ScrollReveal className="md:col-span-7 self-stretch flex">
            <section className="w-full flex flex-col bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-[var(--macro-fiber)]/15 flex items-center justify-center text-[var(--macro-fiber)] shrink-0">
                    <Scale className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <h2 className="text-base font-bold text-foreground tracking-tight">Weight &amp; EMA Trend</h2>
                      <InfoPopover label="EMA Trend" description="Exponential Moving Average smooths daily water-weight swings to reveal your true body-weight trajectory." />
                    </div>
                    <p className="text-xs text-muted-foreground">Smoothed trend line &amp; scale weigh-ins ({rangeDays}D)</p>
                  </div>
                </div>
                {adaptive.latestTrendKg !== null && (
                  <div className="text-right tabular-nums shrink-0">
                    <div className="text-sm font-bold" style={{ color: 'var(--macro-calories)' }}>
                      {formatWeight(adaptive.latestTrendKg, weightUnit)}
                    </div>
                    <div className="text-[11px] text-muted-foreground">EMA trend</div>
                  </div>
                )}
              </div>
              <WeightTrendChart points={visibleWeightPoints} unit={weightUnit} onLogFirst={() => openWeighIn(null)} />
            </section>
          </ScrollReveal>

          <ScrollReveal delay={0.08} className="md:col-span-5 self-stretch flex">
            <section className="w-full flex flex-col bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-[var(--macro-calories)]/15 flex items-center justify-center text-[var(--macro-calories)] shrink-0">
                    <Activity className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <h2 className="text-base font-bold text-foreground tracking-tight">Observed TDEE</h2>
                      <InfoPopover label="Observed TDEE" description="Your real-world daily calorie burn calculated from your logged intake and body-weight trend over time." align="right" />
                    </div>
                    <p className="text-xs text-muted-foreground">Rolling 21-day expenditure estimate</p>
                  </div>
                </div>
                {adaptive.status === 'ready' && adaptive.observedTdee !== null && (
                  <div className="text-right tabular-nums shrink-0">
                    <div className="text-sm font-bold text-foreground">
                      {formatInt(adaptive.observedTdee)} <span className="text-[11px] font-normal text-muted-foreground">kcal</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground">Observed</div>
                  </div>
                )}
              </div>
              <TdeeChart result={rangedAdaptive} />
            </section>
          </ScrollReveal>

          <ScrollReveal className="md:col-span-12">
            <section className="bg-card border border-border/50 rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-[var(--macro-carbs)]/15 flex items-center justify-center text-[var(--macro-carbs)] shrink-0">
                    <BarChart3 className="w-4 h-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-bold text-foreground tracking-tight">Intake History</h2>
                    <p className="text-xs text-muted-foreground">Daily intake vs cycling-aware target ({rangeDays}D)</p>
                  </div>
                </div>
                <SegmentedControl
                  role="group"
                  ariaLabel="Intake chart display mode"
                  value={intakeMode}
                  onChange={(next) => { triggerHaptic(6); setIntakeMode(next); }}
                  className="bg-surface-sub p-0.5"
                  buttonClassName="px-2.5 py-1 text-[11px]"
                  options={INTAKE_MODE_OPTIONS}
                />
              </div>
              <IntakeTrendChart days={analytics.days} mode={intakeMode} />
            </section>
          </ScrollReveal>

          <ScrollReveal className="md:col-span-12">
            <MicronutrientPanel
              defaultWindow="7d"
              columns={2}
              micros={todaySummary.micros}
              weeklyMicros={weeklyMicroSummary.micros}
              netCarbsG={todaySummary.netCarbsG}
              weeklyNetCarbsG={weeklyMicroSummary.netCarbsG}
              potassiumSodiumRatio={todaySummary.potassiumSodiumRatio}
              weeklyPotassiumSodiumRatio={weeklyMicroSummary.potassiumSodiumRatio}
              todayLogs={todayLogs}
              weeklyLogs={weeklyLogs}
            />
          </ScrollReveal>

          <ScrollReveal className="md:col-span-12">
            <WeightHistoryList
              entries={safeWeightLogs}
              weightSeries={adaptive.weightSeries}
              unit={weightUnit}
              onEdit={openWeighIn}
              onLogFirst={() => openWeighIn(null)}
            />
          </ScrollReveal>
        </div>
      </PageStagger>
    </AppShell>
  );
}
