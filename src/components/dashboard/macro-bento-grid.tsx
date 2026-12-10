'use client';

import React, { useState, useRef } from 'react';
import { motion } from 'motion/react';
import type { DailySummary, MacroMetric } from '@/lib/nutrition/daily-summary';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { AnimatedNumber } from '@/components/motion/motion-primitives';
import { EASE_EXPRESSIVE, isTestEnvironment, triggerHaptic } from '@/lib/motion';

export interface DayNutritionPoint {
  date: string;
  dayLetter: string;
  calories: number;
  protein: number;
  fat: number;
  carbs: number;
  caloriesTarget: number;
  proteinTarget: number;
  fatTarget: number;
  carbsTarget: number;
  isSelected?: boolean;
}

export interface MacroBentoGridProps {
  summary: DailySummary;
  weeklyDays?: DayNutritionPoint[];
  onSelectDate?: (isoDate: string) => void;
  className?: string;
}

type DisplayMode = 'consumed' | 'remaining';
type HeroView = 'daily' | 'weekly';

const formatMetricVal = (m: MacroMetric, mode: DisplayMode): string =>
  mode === 'consumed'
    ? m.consumed.toLocaleString()
    : m.overTarget
      ? `+${m.delta.toLocaleString()}`
      : m.remaining.toLocaleString();

function MacroColumnBar({
  label, metric, fillVar, mode, delay = 0,
}: {
  label: string;
  metric: MacroMetric;
  fillVar: string;
  mode: DisplayMode;
  delay?: number;
}) {
  const clampedPct = Math.min(100, Math.max(0, metric.percent));
  const isTest = isTestEnvironment();
  return (
    <div className="flex flex-col items-center gap-1.5 min-w-0">
      <span className="text-xs font-medium text-muted-foreground truncate">{label}</span>
      <div className="relative w-full h-1.5 rounded-full bg-surface-sub overflow-hidden">
        <progress className="sr-only" max={100} value={clampedPct} aria-label={`${label} progress`} />
        <motion.div
          aria-hidden="true"
          initial={isTest ? false : { scaleX: 0 }}
          animate={{ scaleX: clampedPct / 100 }}
          transition={{ duration: 0.65, delay: isTest ? 0 : delay, ease: EASE_EXPRESSIVE }}
          style={{ transformOrigin: 'left center', backgroundColor: fillVar }}
          className="h-full w-full rounded-full"
        />
      </div>
      <span className="hero-macro-readout font-semibold tabular-nums text-foreground whitespace-nowrap">
        {`${formatMetricVal(metric, mode)} / ${metric.target.toLocaleString()}g`}
      </span>
    </div>
  );
}

export function MacroBentoGrid({ summary, weeklyDays = [], onSelectDate, className = '' }: MacroBentoGridProps) {
  const [mode, setMode] = useState<DisplayMode>('consumed');
  const [heroView, setHeroView] = useState<HeroView>('daily');
  const swipeStartX = useRef<number | null>(null);

  const switchHeroView = (nextView: HeroView) => {
    if (nextView === heroView) return;
    triggerHaptic(8);
    setHeroView(nextView);
  };

  const { calories, protein, carbs, fat, fiber } = summary;
  const size = 180, cx = 90, cy = 94, radius = 78, strokeWidth = 11;
  const circumference = 2 * Math.PI * radius;
  const arcSpan = circumference * (240 / 360);
  const activeSpan = arcSpan * (Math.min(100, Math.max(0, calories.percent)) / 100);
  const centerPrimaryText = formatMetricVal(calories, mode);
  const centerSubLabel = mode === 'consumed' ? 'Consumed' : calories.overTarget ? 'Surplus' : 'Remaining';

  const days =
    weeklyDays.length > 0
      ? weeklyDays
      : [
          {
            date: 'today',
            dayLetter: 'T',
            calories: calories.consumed,
            protein: protein.consumed,
            fat: fat.consumed,
            carbs: carbs.consumed,
            caloriesTarget: calories.target,
            proteinTarget: protein.target,
            fatTarget: fat.target,
            carbsTarget: carbs.target,
            isSelected: true,
          },
        ];

  const weeklySummaryRows = [
    { metric: calories, unit: 'kcal', unitCls: 'font-normal text-muted-foreground', targetSuffix: '' },
    { metric: protein, unit: 'P', unitCls: 'font-semibold text-[var(--macro-protein)]', targetSuffix: 'g' },
    { metric: fat, unit: 'F', unitCls: 'font-semibold text-[var(--macro-fat)]', targetSuffix: 'g' },
    { metric: carbs, unit: 'C', unitCls: 'font-semibold text-[var(--macro-carbs)]', targetSuffix: 'g' },
  ];

  return (
    <section
      aria-label="Daily Nutrition Summary"
      onTouchStart={(e) => { swipeStartX.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={(e) => {
        if (swipeStartX.current === null) return;
        const dx = (e.changedTouches[0]?.clientX ?? swipeStartX.current) - swipeStartX.current;
        swipeStartX.current = null;
        if (Math.abs(dx) < 52) return;
        if (dx < 0 && heroView === 'daily') switchHeroView('weekly');
        if (dx > 0 && heroView === 'weekly') switchHeroView('daily');
      }}
      className={`hero-container rounded-2xl bg-card border border-border/50 p-4 sm:p-5 lg:p-6 flex flex-col justify-between gap-4 min-w-0 ${className}`}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <h2 className="flex-1 text-base font-bold tracking-tight text-foreground truncate min-w-0">
          {heroView === 'daily' ? 'Daily Nutrition' : 'Nutrition & Targets'}
        </h2>
        <SegmentedControl
          role="tablist"
          ariaLabel="Nutrition hero view"
          value={heroView}
          onChange={switchHeroView}
          className="bg-surface-sub/90 p-1 shrink-0"
          buttonClassName="px-3 py-1.5 sm:py-1 text-xs sm:text-[11px]"
          options={[
            { value: 'daily', id: 'hero-daily-tab', label: 'Today' },
            { value: 'weekly', id: 'hero-weekly-tab', label: '7-Day' },
          ]}
        />
      </div>

      <div className="grid overflow-hidden">
        <div
          role="tabpanel"
          aria-labelledby="hero-daily-tab"
          aria-hidden={heroView !== 'daily'}
          inert={heroView !== 'daily' ? true : undefined}
          className={`[grid-area:1/1] space-y-5 hero-panel-slide ${
            heroView === 'daily' ? 'hero-panel-active' : 'hero-panel-off-left pointer-events-none select-none'
          }`}
        >
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5 sm:gap-3 pt-1">
            <div className="text-center min-w-0">
              <div className="hero-flank-value font-bold tabular-nums text-foreground truncate">
                <AnimatedNumber
                  value={calories.overTarget ? calories.delta : calories.remaining}
                  format={(n) => (calories.overTarget ? `+${Math.round(n).toLocaleString()}` : Math.round(n).toLocaleString())}
                />
              </div>
              <div className="text-xs font-medium text-muted-foreground mt-0.5">
                {calories.overTarget ? 'Surplus' : 'Remaining'}
              </div>
            </div>

            <div className="relative flex items-center justify-center hero-arc-box shrink-0">
              <svg viewBox={`0 0 ${size} ${size}`} className="w-full h-full overflow-visible" aria-label={`Calorie intake ${calories.consumed} of ${calories.target} kcal`}>
                <circle
                  cx={cx} cy={cy} r={radius} fill="none" stroke="var(--surface-sub)" strokeWidth={strokeWidth}
                  strokeDasharray={`${arcSpan} ${circumference}`} strokeLinecap="round" transform={`rotate(150 ${cx} ${cy})`}
                />
                {activeSpan > 0 && (
                  <motion.circle
                    cx={cx} cy={cy} r={radius} fill="none" stroke="var(--macro-calories)" strokeWidth={strokeWidth}
                    strokeDasharray={`${arcSpan} ${circumference}`}
                    initial={isTestEnvironment() ? false : { strokeDashoffset: arcSpan }}
                    animate={{ strokeDashoffset: arcSpan - activeSpan }}
                    transition={{ duration: 0.78, ease: EASE_EXPRESSIVE }}
                    strokeLinecap="round" transform={`rotate(150 ${cx} ${cy})`}
                  />
                )}
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center pt-2 px-4 text-center pointer-events-none">
                <span data-digits={centerPrimaryText.length >= 6 ? 'long' : undefined} className="hero-center-value font-bold tracking-tight tabular-nums text-foreground">
                  <AnimatedNumber
                    value={mode === 'consumed' ? calories.consumed : calories.overTarget ? calories.delta : calories.remaining}
                    format={(n) => (mode === 'remaining' && calories.overTarget ? `+${Math.round(n).toLocaleString()}` : Math.round(n).toLocaleString())}
                  />
                </span>
                <span className="text-xs font-medium text-muted-foreground mt-0.5">{centerSubLabel}</span>
              </div>
            </div>

            <div className="text-center min-w-0">
              <div className="hero-flank-value font-bold tabular-nums text-foreground truncate">
                <AnimatedNumber value={calories.target} />
              </div>
              <div className="text-xs font-medium text-muted-foreground mt-0.5">Target</div>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 sm:gap-3.5 min-w-0">
            <MacroColumnBar label="Protein" metric={protein} fillVar="var(--macro-protein)" mode={mode} delay={0.08} />
            <MacroColumnBar label="Fat" metric={fat} fillVar="var(--macro-fat)" mode={mode} delay={0.16} />
            <MacroColumnBar label="Carbs" metric={carbs} fillVar="var(--macro-carbs)" mode={mode} delay={0.24} />
          </div>

          <div className="flex items-center justify-center text-xs text-muted-foreground tabular-nums">
            <span>
              Fiber: <strong className="text-foreground font-semibold">{formatMetricVal(fiber, mode)}</strong> / {fiber.target.toLocaleString()}g
            </span>
          </div>
        </div>

        <div
          role="tabpanel"
          aria-labelledby="hero-weekly-tab"
          aria-hidden={heroView !== 'weekly'}
          inert={heroView !== 'weekly' ? true : undefined}
          className={`[grid-area:1/1] space-y-4 pt-1 hero-panel-slide ${
            heroView === 'weekly' ? 'hero-panel-active' : 'hero-panel-off-right pointer-events-none select-none'
          }`}
        >
          <div className="hero-weekly-grid">
            <div className="grid grid-cols-7 gap-1 sm:gap-1.5 min-w-0">
              {days.map((day) => {
                const pct = (v: number, t: number) => Math.min(100, t > 0 ? Math.round((v / t) * 100) : 0);
                const bars = [
                  { pct: pct(day.calories, day.caloriesTarget), color: 'var(--macro-calories)' },
                  { pct: pct(day.protein, day.proteinTarget), color: 'var(--macro-protein)' },
                  { pct: pct(day.fat, day.fatTarget), color: 'var(--macro-fat)' },
                  { pct: pct(day.carbs, day.carbsTarget), color: 'var(--macro-carbs)' },
                ];
                return (
                  <button
                    key={day.date}
                    type="button"
                    tabIndex={heroView === 'weekly' ? 0 : -1}
                    onClick={() => onSelectDate?.(day.date)}
                    disabled={!onSelectDate}
                    className={`tactile-press min-h-[44px] flex flex-col items-center gap-1.5 py-1.5 px-1 rounded-xl transition-colors ${
                      day.isSelected ? 'border border-foreground/45 bg-surface-sub/45' : 'border border-transparent hover:bg-surface-sub/35'
                    }`}
                    aria-label={`Select ${day.date}`}
                  >
                    {bars.map((bar, idx) => (
                      <div key={idx} className="w-2 h-6 rounded-sm bg-surface-sub overflow-hidden">
                        <div className="w-full h-full rounded-sm macro-bar-fill-y" style={{ transform: `scaleY(${bar.pct / 100})`, backgroundColor: bar.color }} />
                      </div>
                    ))}
                    <span className="text-[11px] font-semibold text-muted-foreground mt-0.5">{day.dayLetter}</span>
                  </button>
                );
              })}
            </div>

            <div className="hero-weekly-summary tabular-nums">
              {weeklySummaryRows.map((row) => (
                <div key={row.unit}>
                  <div className="text-xs font-bold text-foreground">
                    {formatMetricVal(row.metric, mode)}{' '}
                    <span className={`text-[11px] ${row.unitCls}`}>{row.unit}</span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    of {row.metric.target.toLocaleString()}{row.targetSuffix}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="flex justify-center pt-1">
        <SegmentedControl
          role="group"
          ariaLabel="Nutrition metric display mode"
          value={mode}
          onChange={(next) => { triggerHaptic(6); setMode(next); }}
          className="bg-surface-sub p-1"
          buttonClassName="px-4 py-2 sm:py-1.5 text-xs"
          options={[
            { value: 'consumed', label: 'Consumed' },
            { value: 'remaining', label: 'Remaining' },
          ]}
        />
      </div>
    </section>
  );
}
