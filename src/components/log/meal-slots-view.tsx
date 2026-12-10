'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, generateId } from '@/lib/db/opencalory-db';
import { getTodayIsoDate, useLoggerStore } from '@/stores/logger-store';
import { copyLogsFromDate, foodLogEntriesToRecipeIngredients, offsetIsoDate } from '@/lib/recipes/recipe-builder';
import { DEFAULT_RDA_MICROS, resolveGoalsForDate } from '@/lib/nutrition/goals';
import { FoodRowSkeleton } from '@/components/ui/skeleton';
import { CopyFromDateDrawer } from './copy-from-date-drawer';
import {
  DiaryEntriesView,
  DiaryLogEntryRow,
  DiaryViewToggle,
  EmptyDiaryPlateIcon,
  cloneEntrySnapshot,
  useDiaryViewMode,
} from './diary-entries-view';
import { RecipeBuilderModal } from '@/components/recipes/recipe-builder-modal';
import { triggerHaptic } from '@/lib/motion';
import type { CustomRecipe, CustomRecipeIngredient, FoodLogEntry, UserGoals } from '@/types/nutrition';
import { Plus, RotateCcw, Trash2, Check, CopyPlus, Calendar, ChefHat, CheckSquare, X } from 'lucide-react';

const nowMs = () => Date.now();

const FALLBACK_GOALS: UserGoals = {
  id: 'active',
  dailyCalories: 2000,
  proteinG: 150,
  carbsG: 200,
  fatG: 65,
  fiberG: 30,
  micronutrientTargets: { ...DEFAULT_RDA_MICROS },
  mealSlots: [],
  updatedAt: 0,
};

export function MealSlotsView() {
  const activeDate = useLoggerStore((s) => s.activeDate);
  const openSheet = useLoggerStore((s) => s.openSheet);
  const setEditingEntry = useLoggerStore((s) => s.setEditingEntry);
  const showUndoToast = useLoggerStore((s) => s.showUndoToast);

  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [expandedEntryId, setExpandedEntryId] = useState<string | null>(null);
  const [isCopyDrawerOpen, setIsCopyDrawerOpen] = useState(false);
  const [diaryViewMode, setDiaryViewMode] = useDiaryViewMode();
  const [selectionState, setSelectionState] = useState<{ date: string; active: boolean; ids: string[] }>({
    date: activeDate, active: false, ids: [],
  });
  const [isCopyToDateOpen, setIsCopyToDateOpen] = useState(false);
  const [copyTargetDate, setCopyTargetDate] = useState(() => offsetIsoDate(activeDate, 1));
  const [recipeSeedIngredients, setRecipeSeedIngredients] = useState<CustomRecipeIngredient[] | null>(null);
  const [isPreparingRecipe, setIsPreparingRecipe] = useState(false);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowTouchStartX = useRef<number | null>(null);

  useEffect(() => () => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
  }, []);

  const todayLogs = useLiveQuery(() => db.foodLogs.where('date').equals(activeDate).toArray(), [activeDate]);
  const yesterdayDate = offsetIsoDate(activeDate, -1);
  const yesterdayLogs = useLiveQuery(() => db.foodLogs.where('date').equals(yesterdayDate).toArray(), [yesterdayDate]);
  const userGoals = useLiveQuery(() => db.userGoals.get('active'), []);

  const activeGoals = useMemo(() => resolveGoalsForDate(userGoals ?? FALLBACK_GOALS, activeDate), [userGoals, activeDate]);
  const logs = useMemo(() => todayLogs ?? [], [todayLogs]);
  const sortedLogs = useMemo(() => [...logs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)), [logs]);
  const yesterdayEntries = yesterdayLogs ?? [];

  let totalCalories = 0, totalProtein = 0, totalCarbs = 0, totalFat = 0, totalFiber = 0;
  for (const entry of logs) {
    if (!entry.nutritionSnapshot) continue;
    totalCalories += Number(entry.nutritionSnapshot.calories) || 0;
    totalProtein += Number(entry.nutritionSnapshot.protein) || 0;
    totalCarbs += Number(entry.nutritionSnapshot.carbs) || 0;
    totalFat += Number(entry.nutritionSnapshot.fat) || 0;
    totalFiber += Number(entry.nutritionSnapshot.fiber) || 0;
  }
  const remainingCal = Math.round(activeGoals.dailyCalories - totalCalories);

  const isSelectMode = selectionState.date === activeDate && selectionState.active;
  const selectedIdSet = useMemo(
    () => new Set(selectionState.date === activeDate ? selectionState.ids : []),
    [selectionState, activeDate]
  );
  const activeSelectedEntries = useMemo(
    () => (isSelectMode ? sortedLogs.filter((entry) => selectedIdSet.has(entry.id)) : []),
    [isSelectMode, sortedLogs, selectedIdSet]
  );
  const selectedTotalCalories = useMemo(
    () => activeSelectedEntries.reduce((sum, e) => sum + (Number(e.nutritionSnapshot?.calories) || 0), 0),
    [activeSelectedEntries]
  );

  const showCopyFeedback = (msg: string) => {
    setCopyFeedback(msg);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      setCopyFeedback(null);
      feedbackTimerRef.current = null;
    }, 2500);
  };

  const handleCopyYesterday = async () => {
    try {
      const { count, insertedIds } = await copyLogsFromDate(yesterdayDate, activeDate);
      if (count > 0) {
        triggerHaptic(10);
        showCopyFeedback(`Copied ${count} ${count === 1 ? 'item' : 'items'}`);
        showUndoToast({
          message: `Copied ${count} ${count === 1 ? 'item' : 'items'} from yesterday`,
          onUndo: async () => {
            if (insertedIds.length > 0) await db.foodLogs.bulkDelete(insertedIds);
          },
        });
      }
    } catch (err) {
      console.error("Failed to copy yesterday's logs:", err);
    }
  };

  const handleToggleSelectMode = () => {
    triggerHaptic(6);
    setIsCopyToDateOpen(false);
    setSelectionState((prev) => ({ date: activeDate, active: !(prev.date === activeDate && prev.active), ids: [] }));
  };

  const handleToggleEntrySelection = (entryId: string) => {
    triggerHaptic(6);
    setSelectionState((prev) => {
      const cur = prev.date === activeDate ? prev.ids : [];
      return {
        date: activeDate,
        active: true,
        ids: cur.includes(entryId) ? cur.filter((id) => id !== entryId) : [...cur, entryId],
      };
    });
  };

  const handleToggleSelectAll = () => {
    triggerHaptic(6);
    setSelectionState((prev) => {
      const cur = prev.date === activeDate ? prev.ids : [];
      const allChecked = sortedLogs.length > 0 && sortedLogs.every((e) => cur.includes(e.id));
      return { date: activeDate, active: true, ids: allChecked ? [] : sortedLogs.map((e) => e.id) };
    });
  };

  const handleOpenSaveAsRecipe = async () => {
    if (activeSelectedEntries.length === 0 || isPreparingRecipe) return;
    setIsPreparingRecipe(true);
    triggerHaptic(8);
    try {
      setRecipeSeedIngredients(await foodLogEntriesToRecipeIngredients(activeSelectedEntries));
    } catch (err) {
      console.error('Failed to prepare recipe ingredients:', err);
    } finally {
      setIsPreparingRecipe(false);
    }
  };

  const handleCopySelectedToDate = async () => {
    if (activeSelectedEntries.length === 0 || !copyTargetDate.trim()) return;
    const target = copyTargetDate.trim();
    try {
      const { count, insertedIds } = await copyLogsFromDate(activeDate, target, activeSelectedEntries.map((e) => e.id));
      triggerHaptic(10);
      setIsCopyToDateOpen(false);
      setSelectionState({ date: activeDate, active: false, ids: [] });
      if (count > 0) {
        showCopyFeedback(`Copied ${count} to ${target}`);
        showUndoToast({
          message: `Copied ${count} ${count === 1 ? 'item' : 'items'} to ${target}`,
          onUndo: async () => {
            if (insertedIds.length > 0) await db.foodLogs.bulkDelete(insertedIds);
          },
        });
      }
    } catch (err) {
      console.error('Failed to copy selected entries to date:', err);
    }
  };

  const handleDeleteSelected = async () => {
    if (activeSelectedEntries.length === 0) return;
    const snapshots = activeSelectedEntries.map(cloneEntrySnapshot);
    try {
      await db.foodLogs.bulkDelete(snapshots.map((s) => s.id));
      triggerHaptic(12);
      setIsCopyToDateOpen(false);
      setSelectionState({ date: activeDate, active: false, ids: [] });
      showUndoToast({
        message: `Removed ${snapshots.length} ${snapshots.length === 1 ? 'entry' : 'entries'}`,
        onUndo: async () => {
          await db.foodLogs.bulkPut(snapshots);
        },
      });
    } catch (err) {
      console.error('Failed to delete selected entries:', err);
    }
  };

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

  const macroProgressRows = [
    { label: 'Protein', total: totalProtein, target: activeGoals.proteinG, cls: 'progress-protein', textCls: 'text-[var(--macro-protein)]' },
    { label: 'Fat', total: totalFat, target: activeGoals.fatG, cls: 'progress-fat', textCls: 'text-[var(--macro-fat)]' },
    { label: 'Carbs', total: totalCarbs, target: activeGoals.carbsG, cls: 'progress-carbs', textCls: 'text-[var(--macro-carbs)]' },
  ];

  const showToolbarActions = !isSelectMode && (sortedLogs.length > 0 || diaryViewMode === 'meals');

  return (
    <div className="grid grid-cols-1 md:grid-cols-12 gap-5 lg:gap-6 items-start animate-card-enter">
      <aside
        aria-label="Daily nutrition totals"
        className="md:col-span-5 lg:col-span-4 md:sticky md:top-[max(1.5rem,env(safe-area-inset-top))] bg-card border border-border/50 rounded-2xl p-4 sm:p-5 grid grid-cols-1 gap-4"
      >
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <span className="text-xs text-muted-foreground font-medium">Daily Consumed</span>
              <div className="text-2xl sm:text-3xl font-bold tabular-nums text-foreground mt-0.5">
                {Math.round(totalCalories).toLocaleString()}{' '}
                <span className="text-xs font-normal text-muted-foreground">/ {activeGoals.dailyCalories.toLocaleString()} kcal</span>
              </div>
            </div>
            <span className={`text-xs font-semibold tabular-nums px-2.5 py-1 rounded-full bg-surface-sub shrink-0 ${remainingCal < 0 ? 'text-[var(--neutral-over)]' : 'text-[var(--macro-calories)]'}`}>
              {remainingCal < 0 ? `+${Math.abs(remainingCal).toLocaleString()} surplus` : `${remainingCal.toLocaleString()} left`}
            </span>
          </div>
          <progress
            className="macro-progress progress-calories w-full h-2 block"
            max={Math.max(1, activeGoals.dailyCalories)}
            value={Math.min(activeGoals.dailyCalories, Math.max(0, Math.round(totalCalories)))}
            aria-label="Daily calorie progress"
          />
        </div>

        <div className="space-y-3 md:pt-3 md:border-t md:border-border/60">
          <div className="grid grid-cols-3 md:grid-cols-1 gap-2.5 sm:gap-3.5 md:gap-3">
            {macroProgressRows.map((m) => (
              <div key={m.label} className="flex flex-col items-center text-center gap-1.5 min-w-0 md:grid md:grid-cols-[1fr_auto] md:items-baseline md:text-left md:gap-x-2 md:gap-y-1.5">
                <span className="order-1 text-xs text-muted-foreground font-medium">{m.label}</span>
                <progress
                  className={`order-2 md:order-3 md:col-span-2 macro-progress ${m.cls} w-full h-1.5 block`}
                  max={Math.max(1, m.target)}
                  value={Math.min(m.target, Math.max(0, Math.round(m.total)))}
                  aria-label={`${m.label} progress`}
                />
                <span className={`order-3 md:order-2 text-[11px] sm:text-xs font-semibold tabular-nums ${m.textCls} whitespace-nowrap md:text-right`}>
                  {Math.round(m.total)}
                  <span className="text-[11px] text-muted-foreground font-normal">/{m.target}g</span>
                </span>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between pt-2.5 border-t border-border/60 text-xs tabular-nums">
            <span className="text-muted-foreground">Fiber</span>
            <span className="font-semibold text-[var(--macro-fiber)]">
              {Math.round(totalFiber)}g <span className="text-muted-foreground font-normal">/ {activeGoals.fiberG}g</span>
            </span>
          </div>
        </div>
      </aside>

      <section aria-labelledby="food-log-entries-heading" className="md:col-span-7 lg:col-span-8 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-baseline gap-2">
            <h2 id="food-log-entries-heading" className="text-base font-bold tracking-tight text-foreground">Logged Entries</h2>
            {sortedLogs.length > 0 && (
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {sortedLogs.length} {sortedLogs.length === 1 ? 'item' : 'items'}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {copyFeedback && (
              <span className="animate-check-pop text-[11px] text-[var(--macro-carbs)] flex items-center gap-1 font-semibold">
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
                {copyFeedback}
              </span>
            )}
            <DiaryViewToggle value={diaryViewMode} onChange={setDiaryViewMode} />
            {isSelectMode && sortedLogs.length > 0 && (
              <button type="button" onClick={handleToggleSelectAll} className="touch-target tactile-press flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-surface-sub hover:bg-surface-elevated text-xs text-foreground font-medium">
                <span>{activeSelectedEntries.length === sortedLogs.length ? 'Clear' : 'Select All'}</span>
              </button>
            )}
            {(sortedLogs.length > 0 || isSelectMode) && (
              <button
                type="button"
                onClick={handleToggleSelectMode}
                aria-pressed={isSelectMode}
                className={`touch-target tactile-press flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold ${
                  isSelectMode ? 'bg-foreground text-background shadow-xs' : 'bg-surface-sub hover:bg-surface-elevated text-foreground'
                }`}
              >
                {isSelectMode ? (
                  <><X className="w-3.5 h-3.5" aria-hidden="true" /><span>Cancel</span></>
                ) : (
                  <><CheckSquare className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" /><span>Select</span></>
                )}
              </button>
            )}
            {showToolbarActions && (
              <>
                <button
                  type="button"
                  onClick={() => { triggerHaptic(6); setIsCopyDrawerOpen(true); }}
                  aria-label="Copy From Date"
                  className="touch-target tactile-press flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-surface-sub hover:bg-surface-elevated text-xs text-foreground font-medium"
                >
                  <Calendar className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" />
                  <span>Copy From Date</span>
                </button>
                {yesterdayEntries.length > 0 && (
                  <button
                    type="button"
                    onClick={handleCopyYesterday}
                    aria-label="Copy Yesterday"
                    className="touch-target tactile-press flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-surface-sub hover:bg-surface-elevated text-xs text-foreground font-medium"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" />
                    <span>Copy Yesterday</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">({yesterdayEntries.length})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openSheet('search')}
                  aria-label="Add food"
                  className="touch-target tactile-press flex items-center gap-1 px-3 py-1.5 rounded-full bg-surface-sub hover:bg-foreground hover:text-background text-xs font-semibold text-foreground"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Add</span>
                </button>
              </>
            )}
          </div>
        </div>

        {todayLogs === undefined ? (
          <FoodRowSkeleton count={3} />
        ) : (
          <DiaryEntriesView
            entries={sortedLogs}
            viewMode={diaryViewMode}
            onAddForMeal={(mealId) => openSheet('search', mealId)}
            isSelectMode={isSelectMode}
            renderEntry={(entry, idx, { showMealPill }) => {
              const isExpanded = !isSelectMode && expandedEntryId === entry.id;
              return (
                <DiaryLogEntryRow
                  key={entry.id}
                  entry={entry}
                  index={idx}
                  showMealPill={showMealPill}
                  isExpanded={isExpanded}
                  isSelectMode={isSelectMode}
                  isSelected={isSelectMode && selectedIdSet.has(entry.id)}
                  variant="log"
                  onToggleExpand={() => setExpandedEntryId((prev) => (prev === entry.id ? null : entry.id))}
                  onToggleSelect={() => handleToggleEntrySelection(entry.id)}
                  onEdit={() => { triggerHaptic(8); setEditingEntry(entry); }}
                  onDuplicate={() => void handleDuplicateEntry(entry)}
                  onDelete={() => void handleDeleteEntry(entry)}
                  onTouchStart={(e) => { rowTouchStartX.current = e.touches[0]?.clientX ?? null; }}
                  onTouchEnd={(e) => {
                    if (isSelectMode || rowTouchStartX.current === null) return;
                    const dx = (e.changedTouches[0]?.clientX ?? rowTouchStartX.current) - rowTouchStartX.current;
                    rowTouchStartX.current = null;
                    if (dx < -48) setExpandedEntryId(entry.id);
                    else if (dx > 48 && isExpanded) setExpandedEntryId(null);
                  }}
                />
              );
            }}
            emptyState={
              <div className="rounded-2xl bg-card border border-border/50 p-6 sm:p-8 text-center">
                <EmptyDiaryPlateIcon />
                <p className="text-sm font-semibold text-foreground">No entries logged yet</p>
                <p className="text-xs text-muted-foreground mt-1 max-w-[36ch] mx-auto">
                  Search offline staples, scan a barcode, or copy yesterday&apos;s entries to build your log.
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => { triggerHaptic(6); setIsCopyDrawerOpen(true); }}
                    className="touch-target tactile-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-surface-sub hover:bg-surface-elevated text-xs font-semibold text-foreground"
                  >
                    <Calendar className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" />
                    <span>Copy From Date</span>
                  </button>
                  {yesterdayEntries.length > 0 && (
                    <button
                      type="button"
                      onClick={handleCopyYesterday}
                      aria-label="Copy Yesterday"
                      className="touch-target tactile-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-surface-sub hover:bg-surface-elevated text-xs font-semibold text-foreground"
                    >
                      <RotateCcw className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" />
                      <span>Copy Yesterday ({yesterdayEntries.length})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openSheet('search')}
                    className="touch-target tactile-press inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-foreground text-background text-xs font-semibold hover:opacity-90"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Log Food</span>
                  </button>
                </div>
              </div>
            }
          />
        )}

        {isSelectMode && activeSelectedEntries.length > 0 && (
          <div
            role="region"
            aria-label="Multi-select actions"
            data-testid="multi-select-action-bar"
            className="sticky bottom-[calc(8.75rem+env(safe-area-inset-bottom))] sm:bottom-[calc(9.25rem+env(safe-area-inset-bottom))] z-30 surface-elevated-sheet rounded-2xl p-3 sm:p-3.5 space-y-2.5 animate-sheet-in"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground tabular-nums">
                {activeSelectedEntries.length} selected ·{' '}
                <span className="text-[var(--macro-calories)]">{Math.round(selectedTotalCalories).toLocaleString()} kcal</span>
              </span>
              <button type="button" onClick={handleToggleSelectMode} className="tactile-press text-[11px] font-medium text-muted-foreground hover:text-foreground px-2 py-0.5 rounded-full">
                Cancel
              </button>
            </div>

            {isCopyToDateOpen && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-surface-sub border border-border/60">
                <label htmlFor="multi-copy-target-date" className="text-[11px] font-semibold text-foreground shrink-0">Target Date</label>
                <div className="flex items-center gap-2 flex-1 justify-end">
                  <input
                    id="multi-copy-target-date"
                    aria-label="Target date"
                    type="date"
                    value={copyTargetDate}
                    onChange={(e) => setCopyTargetDate(e.target.value)}
                    className="px-2.5 py-1 text-base sm:text-xs font-medium tabular-nums rounded-lg bg-card border border-border text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopySelectedToDate()}
                    className="touch-target tactile-press px-3 py-1.5 rounded-full bg-foreground text-background text-[11px] font-semibold hover:opacity-90 tabular-nums shrink-0"
                  >
                    Confirm Copy ({activeSelectedEntries.length})
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleOpenSaveAsRecipe()}
                disabled={isPreparingRecipe}
                className="touch-target tactile-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-foreground text-background text-xs font-semibold hover:opacity-90 disabled:opacity-50"
              >
                <ChefHat className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Save as Recipe</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  triggerHaptic(6);
                  const todayIso = getTodayIsoDate();
                  setCopyTargetDate(activeDate < todayIso ? todayIso : offsetIsoDate(activeDate, 1));
                  setIsCopyToDateOpen((prev) => !prev);
                }}
                aria-expanded={isCopyToDateOpen}
                className="touch-target tactile-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-surface-sub border border-border/60 hover:bg-card text-foreground text-xs font-semibold"
              >
                <CopyPlus className="w-3.5 h-3.5 text-[var(--macro-calories)]" aria-hidden="true" />
                <span>Copy to Date...</span>
              </button>

              <button
                type="button"
                onClick={() => void handleDeleteSelected()}
                className="touch-target tactile-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-surface-sub border border-border/60 hover:bg-card text-foreground text-xs font-semibold ml-auto"
              >
                <Trash2 className="w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />
                <span>Delete Selected</span>
              </button>
            </div>
          </div>
        )}
      </section>

      <CopyFromDateDrawer open={isCopyDrawerOpen} targetDate={activeDate} onClose={() => setIsCopyDrawerOpen(false)} />

      <RecipeBuilderModal
        isOpen={Boolean(recipeSeedIngredients)}
        initialIngredients={recipeSeedIngredients}
        onClose={() => setRecipeSeedIngredients(null)}
        onSaved={(saved: CustomRecipe) => {
          setSelectionState({ date: activeDate, active: false, ids: [] });
          setRecipeSeedIngredients(null);
          showCopyFeedback(`Saved "${saved.name}"`);
        }}
      />
    </div>
  );
}
