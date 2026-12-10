'use client';

import React, { useCallback, useId, useMemo, useSyncExternalStore } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, CopyPlus, Pencil, Plus, StickyNote, Trash2, Utensils } from 'lucide-react';
import {
  MEAL_CATEGORIES,
  getMealCategoryLabel,
  normalizeMealCategory,
  type MealCategory,
} from '@/lib/nutrition/meal-category';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/segmented-control';
import { SPRING_EXPRESSIVE, isTestEnvironment, triggerHaptic } from '@/lib/motion';
import type { FoodLogEntry } from '@/types/nutrition';

export type DiaryViewMode = 'timeline' | 'meals';

export const DIARY_VIEW_MODE_STORAGE_KEY = 'opencalory:diary-view-mode';
const DIARY_VIEW_MODE_EVENT = 'opencalory:diary-view-mode-change';

const DIARY_VIEW_OPTIONS: readonly SegmentedOption<DiaryViewMode>[] = [
  { value: 'timeline', label: 'Timeline' },
  { value: 'meals', label: 'Meals' },
] as const;

let fallbackDiaryViewMode: DiaryViewMode = 'timeline';
const parseDiaryViewMode = (raw: string | null): DiaryViewMode => (raw === 'meals' ? 'meals' : 'timeline');

function readStoredDiaryViewMode(): DiaryViewMode {
  if (typeof window === 'undefined') return 'timeline';
  try {
    return parseDiaryViewMode(window.localStorage.getItem(DIARY_VIEW_MODE_STORAGE_KEY));
  } catch {
    return fallbackDiaryViewMode;
  }
}

function subscribeDiaryViewMode(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === DIARY_VIEW_MODE_STORAGE_KEY) callback();
  };
  window.addEventListener(DIARY_VIEW_MODE_EVENT, callback);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(DIARY_VIEW_MODE_EVENT, callback);
    window.removeEventListener('storage', onStorage);
  };
}

export function useDiaryViewMode(): [DiaryViewMode, (mode: DiaryViewMode) => void] {
  const viewMode = useSyncExternalStore(subscribeDiaryViewMode, readStoredDiaryViewMode, () => 'timeline' as DiaryViewMode);
  const setViewMode = useCallback((nextMode: DiaryViewMode) => {
    fallbackDiaryViewMode = nextMode;
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(DIARY_VIEW_MODE_STORAGE_KEY, nextMode);
    } catch {}
    window.dispatchEvent(new CustomEvent<DiaryViewMode>(DIARY_VIEW_MODE_EVENT, { detail: nextMode }));
  }, []);
  return [viewMode, setViewMode];
}

export function cloneEntrySnapshot(entry: FoodLogEntry): FoodLogEntry {
  return {
    ...entry,
    nutritionSnapshot: entry.nutritionSnapshot
      ? {
          ...entry.nutritionSnapshot,
          micros: entry.nutritionSnapshot.micros ? { ...entry.nutritionSnapshot.micros } : {},
        }
      : entry.nutritionSnapshot,
  };
}

export function EmptyDiaryPlateIcon() {
  return (
    <svg viewBox="0 0 64 64" className="w-12 h-12 mx-auto mb-3 text-muted-foreground/75" aria-hidden="true">
      <circle cx="32" cy="34" r="20" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="84 126" strokeLinecap="round" transform="rotate(150 32 34)" />
      <circle cx="32" cy="34" r="11" fill="none" stroke="var(--macro-calories)" strokeWidth="2" strokeOpacity="0.65" />
      <circle cx="32" cy="34" r="2.5" fill="var(--macro-calories)" />
    </svg>
  );
}

export interface DiaryLogEntryRowProps {
  entry: FoodLogEntry;
  index: number;
  showMealPill: boolean;
  isExpanded: boolean;
  isSelectMode?: boolean;
  isSelected?: boolean;
  variant?: 'log' | 'home';
  onToggleExpand: () => void;
  onToggleSelect?: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onTouchStart?: (e: React.TouchEvent) => void;
  onTouchEnd?: (e: React.TouchEvent) => void;
}

export function DiaryLogEntryRow({
  entry, index, showMealPill, isExpanded, isSelectMode = false, isSelected = false,
  variant = 'log', onToggleExpand, onToggleSelect, onEdit, onDuplicate, onDelete, onTouchStart, onTouchEnd,
}: DiaryLogEntryRowProps) {
  const entryTime =
    Number.isFinite(entry.createdAt) && entry.createdAt > 0
      ? new Date(entry.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : null;
  const amountText = Number.isFinite(entry.amount) ? String(Number(entry.amount.toFixed(1))) : '0';
  const micros = entry.nutritionSnapshot?.micros;
  const trimmedNote = entry.note?.trim();
  const isHome = variant === 'home';
  const fmt = (n: number) => (isHome ? Math.round(n).toLocaleString() : String(Math.round(n)));
  const actionBtnCls = isHome
    ? 'touch-target inline-flex items-center gap-1 px-2.5 py-1 rounded-full liquid-pill-glass text-foreground font-medium'
    : 'touch-target tactile-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-card border border-border text-foreground font-medium hover:bg-surface-elevated';

  return (
    <motion.li
      layout={!isTestEnvironment()}
      initial={isTestEnvironment() ? false : { opacity: 0, y: isHome ? 14 : 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={isTestEnvironment() ? undefined : { opacity: 0, x: isHome ? -28 : -32, scale: 0.97 }}
      transition={{ ...SPRING_EXPRESSIVE, delay: isTestEnvironment() ? 0 : Math.min(index, isHome ? 5 : 6) * (isHome ? 0.04 : 0.045) }}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      className={`${isHome ? '' : 'stagger-item '}transition-colors ${isSelected ? 'bg-surface-sub/65' : 'hover:bg-surface-sub/40'}`}
    >
      <div className={`flex items-center justify-between gap-3 px-4 py-3 ${isHome ? 'sm:px-[18px]' : 'sm:px-5'} sm:py-3.5`}>
        {isSelectMode && (
          <input
            type="checkbox"
            checked={isSelected}
            onChange={onToggleSelect}
            onClick={(e) => e.stopPropagation()}
            aria-label={`Select ${entry.name}`}
            className="w-4 h-4 rounded accent-[var(--macro-calories)] shrink-0 cursor-pointer"
          />
        )}
        <button
          type="button"
          onClick={isSelectMode ? onToggleSelect : onToggleExpand}
          aria-expanded={isSelectMode ? undefined : isExpanded}
          className="min-w-0 flex-1 text-left group"
        >
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-foreground truncate">{entry.name}</span>
            {trimmedNote && <StickyNote className="w-3 h-3 text-muted-foreground/75 shrink-0" aria-hidden="true" />}
            {!isSelectMode && (
              <ChevronDown
                className={`w-3.5 h-3.5 text-muted-foreground transition-transform duration-150 ${
                  isExpanded ? 'rotate-180 text-foreground' : 'opacity-60 group-hover:opacity-100'
                }`}
                aria-hidden="true"
              />
            )}
          </div>
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums mt-0.5 min-w-0">
            <span className="truncate">
              {amountText} {entry.unit}
              {entryTime ? ` · ${entryTime}` : ''}
            </span>
            {showMealPill && <MealCategoryPill slot={entry.mealSlot} />}
          </div>
        </button>

        <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
          <div className="text-right tabular-nums">
            <div className="text-sm font-bold" style={{ color: 'var(--macro-calories)' }}>
              {fmt(entry.nutritionSnapshot?.calories ?? 0)} kcal
            </div>
            <div className="text-[11px] text-muted-foreground">
              <span className="text-[var(--macro-protein)]">{fmt(entry.nutritionSnapshot?.protein ?? 0)}P</span> ·{' '}
              <span className="text-[var(--macro-carbs)]">{fmt(entry.nutritionSnapshot?.carbs ?? 0)}C</span> ·{' '}
              <span className="text-[var(--macro-fat)]">{fmt(entry.nutritionSnapshot?.fat ?? 0)}F</span>
            </div>
          </div>

          {!isSelectMode && (
            <button
              type="button"
              onClick={onDelete}
              aria-label={`Delete ${entry.name}`}
              className={
                isHome
                  ? 'touch-target tactile-press ml-0.5 w-8 h-8 rounded-full border border-transparent hover:border-border/60 flex items-center justify-center text-muted-foreground/75 hover:text-foreground hover:bg-surface-sub transition-colors'
                  : 'touch-target tactile-press w-8 h-8 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-surface-sub'
              }
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="accordion-grid" data-open={isExpanded ? 'true' : 'false'} aria-hidden={!isExpanded}>
        <div className="accordion-inner">
          <div className={`px-4 pb-3 pt-1.5 ${isHome ? 'sm:px-[18px]' : 'sm:px-5'} space-y-2 text-[11px] text-muted-foreground border-t border-border/40 bg-surface-sub/35`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                <span>
                  Fiber: <strong className="text-foreground">{Math.round((entry.nutritionSnapshot?.fiber ?? 0) * 10) / 10}g</strong>
                </span>
                {micros?.sodiumMg !== undefined && (
                  <span>Sodium: <strong className="text-foreground">{Math.round(micros.sodiumMg)}mg</strong></span>
                )}
                {micros?.potassiumMg !== undefined && (
                  <span>Potassium: <strong className="text-foreground">{Math.round(micros.potassiumMg)}mg</strong></span>
                )}
                <span className="uppercase tracking-wider text-[10px]">{entry.source.replace('_', ' ')}</span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button type="button" tabIndex={isExpanded ? 0 : -1} onClick={onEdit} className={actionBtnCls}>
                  <Pencil className="w-3 h-3" aria-hidden="true" />
                  <span>Edit</span>
                </button>
                <button type="button" tabIndex={isExpanded ? 0 : -1} onClick={onDuplicate} className={actionBtnCls}>
                  <CopyPlus className="w-3 h-3" aria-hidden="true" />
                  <span>Log Again</span>
                </button>
              </div>
            </div>

            {trimmedNote && (
              <div className="flex items-start gap-1.5 pt-1.5 border-t border-border/40 text-[11px] text-foreground/85">
                <StickyNote className="w-3 h-3 text-muted-foreground shrink-0 mt-0.5" aria-hidden="true" />
                <p className="leading-relaxed break-words whitespace-pre-wrap">{trimmedNote}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </motion.li>
  );
}

export interface MealCategoryPillProps {
  slot?: string;
  className?: string;
}

export function MealCategoryPill({ slot, className = '' }: MealCategoryPillProps) {
  const label = getMealCategoryLabel(slot);
  if (!label) return null;
  return (
    <span
      data-meal-category={normalizeMealCategory(slot)}
      className={`inline-flex items-center px-1.5 py-0.5 rounded-full bg-surface-sub/85 border border-border/60 text-[10px] font-medium leading-none text-muted-foreground shrink-0 ${className}`.trim()}
    >
      {label}
    </span>
  );
}

export interface MealCategorySelectProps {
  value: string;
  onChange: (value: string) => void;
  auto?: boolean;
  id?: string;
  label?: string;
  compact?: boolean;
  className?: string;
}

export function MealCategorySelect({
  value, onChange, auto = false, id, label = 'Meal', compact = false, className = '',
}: MealCategorySelectProps) {
  const generatedId = useId();
  const selectId = id ?? `meal-category-select-${generatedId}`;
  const trimmed = value?.trim() || 'log';
  const normalized = normalizeMealCategory(trimmed);
  const isCustomSlot = normalized === 'log' && trimmed.toLowerCase() !== 'log';
  const resolvedValue = isCustomSlot ? trimmed : normalized;

  const options = (
    <>
      <option value="log">{auto ? 'Auto (by time)' : 'Unassigned'}</option>
      {MEAL_CATEGORIES.map((c) => (
        <option key={c.id} value={c.id}>{c.label}</option>
      ))}
      {isCustomSlot && <option value={trimmed}>{trimmed}</option>}
    </>
  );

  if (compact) {
    return (
      <div className={`relative inline-flex items-center ${className}`.trim()}>
        <label htmlFor={selectId} className="sr-only">{label}</label>
        <select
          id={selectId}
          name="mealSlot"
          value={resolvedValue}
          onChange={(e) => onChange(e.target.value)}
          className="appearance-none pl-2.5 pr-6 py-1 text-base sm:text-[11px] font-medium rounded-full bg-surface-sub border border-border text-foreground focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer"
        >
          {options}
        </select>
        <ChevronDown className="w-3 h-3 text-muted-foreground pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className={`bg-surface-sub border border-border rounded-xl p-3 flex items-center justify-between gap-3 ${className}`.trim()}>
      <label htmlFor={selectId} className="flex items-center gap-2 text-xs font-semibold text-foreground shrink-0">
        <Utensils className="w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />
        <span>{label}</span>
      </label>
      <div className="relative">
        <select
          id={selectId}
          name="mealSlot"
          value={resolvedValue}
          onChange={(e) => onChange(e.target.value)}
          className="appearance-none pl-3 pr-7 py-1.5 text-base sm:text-xs font-medium rounded-lg bg-card border border-border text-foreground focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer"
        >
          {options}
        </select>
        <ChevronDown className="w-3.5 h-3.5 text-muted-foreground pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
      </div>
    </div>
  );
}

export interface DiaryViewToggleProps {
  value: DiaryViewMode;
  onChange: (mode: DiaryViewMode) => void;
  className?: string;
}

export function DiaryViewToggle({ value, onChange, className = '' }: DiaryViewToggleProps) {
  const handleChange = useCallback(
    (next: DiaryViewMode) => {
      if (next === value) return;
      triggerHaptic(6);
      onChange(next);
    },
    [value, onChange]
  );

  return (
    <SegmentedControl
      options={DIARY_VIEW_OPTIONS}
      value={value}
      onChange={handleChange}
      role="group"
      ariaLabel="Diary view mode"
      dataTestId="diary-view-toggle"
      className={`p-0.5 bg-surface-sub ${className}`.trim()}
      buttonClassName="px-2.5 py-1 text-[11px] min-h-[30px] sm:min-h-0"
    />
  );
}

export interface DiaryEntryRenderContext {
  showMealPill: boolean;
}

export interface DiaryEntriesViewProps {
  entries: FoodLogEntry[];
  viewMode: DiaryViewMode;
  onAddForMeal?: (mealId: MealCategory) => void;
  renderEntry: (entry: FoodLogEntry, index: number, context: DiaryEntryRenderContext) => React.ReactNode;
  emptyState?: React.ReactNode;
  isSelectMode?: boolean;
}

export function DiaryEntriesView({
  entries, viewMode, onAddForMeal, renderEntry, emptyState, isSelectMode = false,
}: DiaryEntriesViewProps) {
  const instanceId = useId();
  const grouped = useMemo(() => {
    const buckets: Record<MealCategory | 'unassigned', { entries: FoodLogEntry[]; calories: number }> = {
      breakfast: { entries: [], calories: 0 },
      lunch: { entries: [], calories: 0 },
      dinner: { entries: [], calories: 0 },
      snack: { entries: [], calories: 0 },
      unassigned: { entries: [], calories: 0 },
    };
    for (const entry of entries) {
      const category = normalizeMealCategory(entry.mealSlot);
      const bucket = category === 'log' ? buckets.unassigned : buckets[category];
      bucket.entries.push(entry);
      bucket.calories += Number(entry.nutritionSnapshot?.calories) || 0;
    }
    return buckets;
  }, [entries]);

  if (viewMode === 'timeline') {
    if (entries.length === 0) return <>{emptyState ?? null}</>;
    return (
      <ul data-testid="diary-timeline-list" className="rounded-2xl bg-card border border-border/50 overflow-hidden divide-y divide-border/60">
        <AnimatePresence initial={false}>
          {entries.map((entry, idx) => renderEntry(entry, idx, { showMealPill: true }))}
        </AnimatePresence>
      </ul>
    );
  }

  return (
    <div data-testid="diary-meals-view" className="space-y-3">
      {MEAL_CATEGORIES.map((category) => {
        const bucket = grouped[category.id];
        const roundedKcal = Math.round(bucket.calories);
        const headingId = `meal-group-heading-${instanceId}-${category.id}`;
        return (
          <section key={category.id} aria-labelledby={headingId} data-testid={`meal-group-${category.id}`} className="rounded-2xl bg-card border border-border/50 overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-[18px]">
              <div className="flex items-baseline gap-2 min-w-0">
                <h3 id={headingId} className="text-xs font-bold tracking-tight text-foreground">{category.label}</h3>
                {bucket.entries.length > 0 && (
                  <span className="text-[11px] font-medium text-muted-foreground tabular-nums">{bucket.entries.length}</span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span data-testid={`meal-group-calories-${category.id}`} className={`text-xs font-semibold tabular-nums ${roundedKcal > 0 ? 'text-[var(--macro-calories)]' : 'text-muted-foreground'}`}>
                  {roundedKcal.toLocaleString('en-US')} kcal
                </span>
                {onAddForMeal && !isSelectMode && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic(8);
                      onAddForMeal(category.id);
                    }}
                    aria-label={`Add food to ${category.label}`}
                    title={`Add to ${category.label}`}
                    className="touch-target tactile-press w-7 h-7 rounded-full liquid-pill-glass text-muted-foreground hover:text-foreground inline-flex items-center justify-center shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
            {bucket.entries.length > 0 && (
              <ul className="divide-y divide-border/60 border-t border-border/50">
                <AnimatePresence initial={false}>
                  {bucket.entries.map((entry, idx) => renderEntry(entry, idx, { showMealPill: false }))}
                </AnimatePresence>
              </ul>
            )}
          </section>
        );
      })}

      {grouped.unassigned.entries.length > 0 && (
        <section
          aria-labelledby={`meal-group-heading-${instanceId}-unassigned`}
          data-testid="meal-group-unassigned"
          className="rounded-2xl bg-card border border-border/50 overflow-hidden"
        >
          <div className="flex items-center justify-between gap-2 px-4 py-2.5 sm:px-[18px]">
            <div className="flex items-baseline gap-2 min-w-0">
              <h3 id={`meal-group-heading-${instanceId}-unassigned`} className="text-xs font-bold tracking-tight text-muted-foreground">Unassigned</h3>
              <span className="text-[11px] font-medium text-muted-foreground tabular-nums">{grouped.unassigned.entries.length}</span>
            </div>
            <span data-testid="meal-group-calories-unassigned" className="text-xs font-semibold tabular-nums text-[var(--macro-calories)] shrink-0">
              {Math.round(grouped.unassigned.calories).toLocaleString('en-US')} kcal
            </span>
          </div>
          <ul className="divide-y divide-border/60 border-t border-border/50">
            <AnimatePresence initial={false}>
              {grouped.unassigned.entries.map((entry, idx) => renderEntry(entry, idx, { showMealPill: true }))}
            </AnimatePresence>
          </ul>
        </section>
      )}
    </div>
  );
}
