"use client";

import React, { useState, useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { X, RefreshCw, Zap, AlertCircle, RotateCcw } from 'lucide-react';
import { db, generateId } from '@/lib/db/opencalory-db';
import { computeMacroCalories } from '@/lib/nutrition/scaling';
import { resolveNewMealSlot } from '@/lib/nutrition/meal-category';
import { MealCategorySelect } from '@/components/log/diary-entries-view';
import { useLoggerStore, formatHumanDate } from '@/stores/logger-store';
import { EASE_EXPRESSIVE, SPRING_SHEET, isTestEnvironment, triggerHaptic } from '@/lib/motion';
import { ShakeOnError } from '@/components/motion/motion-primitives';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import type { FoodLogEntry } from '@/types/nutrition';

const QUICK_ADD_DRAFT_KEY = 'macro_quick_add_draft_v1';

interface QuickAddDraft {
  name: string;
  protein: string;
  carbs: string;
  fat: string;
  fiber: string;
  calories: string;
  isCalorieOverridden: boolean;
}

const MACRO_FIELDS = [
  { key: 'protein', id: 'quick-add-protein', label: 'Protein (g)', ariaLabel: 'Protein', cls: 'text-[var(--macro-protein)]' },
  { key: 'carbs', id: 'quick-add-carbs', label: 'Carbs (g)', ariaLabel: 'Carbs', cls: 'text-[var(--macro-carbs)]' },
  { key: 'fat', id: 'quick-add-fat', label: 'Fat (g)', ariaLabel: 'Fat', cls: 'text-[var(--macro-fat)]' },
] as const;

function readQuickAddDraft(): Partial<QuickAddDraft> {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(QUICK_ADD_DRAFT_KEY) : null;
    return raw ? (JSON.parse(raw) as Partial<QuickAddDraft>) : {};
  } catch {
    return {};
  }
}

const parseSafe = (val: string): number => {
  const num = parseFloat(val);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

export interface QuickAddDrawerProps {
  open: boolean;
  date?: string;
  mealSlot?: string;
  onClose: () => void;
}

function QuickAddContent({ date, mealSlot, onClose }: Omit<QuickAddDrawerProps, 'open'>) {
  const storeDate = useLoggerStore((s) => s.activeDate);
  const storeMealSlot = useLoggerStore((s) => s.activeMealSlot);
  const effectiveDate = date ?? storeDate;
  const [selectedMealSlot, setSelectedMealSlot] = useState(() => mealSlot ?? storeMealSlot ?? 'log');

  const [initialDraft] = useState<Partial<QuickAddDraft>>(readQuickAddDraft);
  const [name, setName] = useState(initialDraft.name ?? 'Quick Add');
  const [macros, setMacros] = useState({
    protein: initialDraft.protein ?? '',
    carbs: initialDraft.carbs ?? '',
    fat: initialDraft.fat ?? '',
  });
  const [fiber, setFiber] = useState(initialDraft.fiber ?? '');
  const [calories, setCalories] = useState(initialDraft.calories ?? '0');
  const [isCalorieOverridden, setIsCalorieOverridden] = useState(Boolean(initialDraft.isCalorieOverridden));
  const [touched, setTouched] = useState<{ calories?: boolean; protein?: boolean; carbs?: boolean; fat?: boolean; fiber?: boolean }>({});
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [confirmHighCalories, setConfirmHighCalories] = useState(false);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(sheetRef, true);

  const isDirty =
    name !== 'Quick Add' || macros.protein !== '' || macros.carbs !== '' || macros.fat !== '' ||
    fiber !== '' || calories !== '0' || isCalorieOverridden;

  useEffect(() => {
    try {
      if (isDirty) {
        window.localStorage.setItem(
          QUICK_ADD_DRAFT_KEY,
          JSON.stringify({ name, ...macros, fiber, calories, isCalorieOverridden })
        );
      } else {
        window.localStorage.removeItem(QUICK_ADD_DRAFT_KEY);
      }
    } catch {}
  }, [isDirty, name, macros, fiber, calories, isCalorieOverridden]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleResetDraft = () => {
    setName('Quick Add');
    setMacros({ protein: '', carbs: '', fat: '' });
    setFiber('');
    setCalories('0');
    setIsCalorieOverridden(false);
    setSelectedMealSlot(mealSlot ?? storeMealSlot ?? 'log');
    setTouched({});
    try { window.localStorage.removeItem(QUICK_ADD_DRAFT_KEY); } catch {}
  };

  const handleMacroChange = (key: 'protein' | 'carbs' | 'fat', val: string) => {
    setConfirmHighCalories(false);
    const next = { ...macros, [key]: val };
    setMacros(next);
    if (!isCalorieOverridden) {
      setCalories(String(computeMacroCalories(parseSafe(next.protein), parseSafe(next.carbs), parseSafe(next.fat))));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;
    const safeCal = parseSafe(calories);
    if (safeCal > 10000 && !confirmHighCalories) {
      setConfirmHighCalories(true);
      setErrorMessage(`Double-check ${Math.round(safeCal).toLocaleString()} kcal — tap "Confirm & Log" if this entry is intentional.`);
      return;
    }

    setIsSaving(true);
    setErrorMessage(null);
    setConfirmHighCalories(false);
    try {
      const entry: FoodLogEntry = {
        id: generateId(),
        date: effectiveDate,
        mealSlot: resolveNewMealSlot(selectedMealSlot),
        foodId: `quick-add-${generateId()}`,
        name: name.trim() || 'Quick Add',
        source: 'quick_add',
        amount: 1,
        unit: 'serving',
        nutritionSnapshot: {
          calories: safeCal,
          protein: parseSafe(macros.protein),
          carbs: parseSafe(macros.carbs),
          fat: parseSafe(macros.fat),
          fiber: parseSafe(fiber),
          micros: {},
        },
        createdAt: Date.now(),
      };
      await db.foodLogs.add(entry);
      try { window.localStorage.removeItem(QUICK_ADD_DRAFT_KEY); } catch {}
      triggerHaptic(10);
      onClose();
    } catch (err) {
      console.error('Failed to log quick add entry:', err);
      setErrorMessage('Unable to save log entry offline. Check browser storage permissions and try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const isTest = isTestEnvironment();

  return (
    <motion.div
      role="dialog"
      aria-modal="true"
      aria-label="Quick Add Macros"
      data-testid="quick-add-drawer"
      initial={isTest ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={isTest ? undefined : { opacity: 0 }}
      transition={{ duration: 0.24, ease: EASE_EXPRESSIVE }}
      className="modal-viewport-overlay z-50 flex flex-col justify-end sm:items-center sm:justify-center sm:p-6 bg-black/72"
      onClick={onClose}
    >
      <motion.div
        ref={sheetRef}
        initial={isTest ? false : { opacity: 0, y: 48, scale: 0.94 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={isTest ? undefined : { opacity: 0, y: 36, scale: 0.95 }}
        transition={SPRING_SHEET}
        className="modal-viewport-sheet w-full max-w-lg mx-auto surface-elevated-sheet rounded-t-3xl sm:rounded-3xl px-4 sm:px-5 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-5 flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-9 h-1 rounded-full bg-border mx-auto mb-3 shrink-0 sm:hidden" aria-hidden="true" />
        <div className="shrink-0 flex items-center justify-between pb-3 border-b border-border">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[var(--macro-fat)]/15 flex items-center justify-center text-[var(--macro-fat)]">
              <Zap className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-foreground">Quick Add Macros</h2>
              <p className="text-[11px] text-muted-foreground">Logging for {formatHumanDate(effectiveDate)}</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {isDirty && (
              <button
                type="button"
                onClick={handleResetDraft}
                className="tactile-press inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-full bg-surface-sub border border-border text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>Reset draft</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close quick add"
              className="touch-target tactile-press p-1.5 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-sub"
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="pt-4 space-y-4 flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div>
            <label htmlFor="quick-add-name" className="block text-[11px] font-medium text-muted-foreground mb-1">Description (Optional)</label>
            <input
              id="quick-add-name"
              aria-label="Description"
              type="text"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Protein shake, Greek yogurt"
              className="w-full px-3 py-2 text-base sm:text-sm rounded-xl bg-surface-sub border border-border focus:outline-none focus:ring-2 focus:ring-ring text-foreground placeholder:text-muted-foreground/50 transition-shadow"
            />
          </div>

          <div className="bg-surface-sub border border-border rounded-xl p-3 space-y-2">
            <div className="flex items-center justify-between">
              <label htmlFor="quick-add-calories" className="text-xs font-semibold text-foreground">Calories (kcal)</label>
              <button
                type="button"
                onClick={() => {
                  setConfirmHighCalories(false);
                  setIsCalorieOverridden(false);
                  setCalories(String(computeMacroCalories(parseSafe(macros.protein), parseSafe(macros.carbs), parseSafe(macros.fat))));
                }}
                aria-label="Sync to macros"
                className="tactile-press inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground px-2.5 py-1 rounded-full bg-card border border-border"
              >
                <RefreshCw className={`w-2.5 h-2.5 ${isCalorieOverridden ? 'text-[var(--macro-calories)]' : ''}`} aria-hidden="true" />
                <span>Sync to macros</span>
              </button>
            </div>
            <input
              id="quick-add-calories"
              aria-label="Calories"
              type="number"
              step="any"
              value={calories}
              onChange={(e) => { setConfirmHighCalories(false); setIsCalorieOverridden(true); setCalories(e.target.value); }}
              onBlur={() => setTouched((prev) => ({ ...prev, calories: true }))}
              className="w-full px-3 py-2 text-base sm:text-sm font-semibold tabular-nums rounded-xl bg-card border border-border focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
            />
            {touched.calories && parseFloat(calories) < 0 && (
              <p className="text-[11px] text-[var(--neutral-over)]">Negative calories will clamp to 0 on save.</p>
            )}
            {isCalorieOverridden && (
              <p className="text-[10px] text-[var(--macro-calories)] font-medium">Manual calorie override active (does not recalculate from macros)</p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="grid grid-cols-3 gap-2">
              {MACRO_FIELDS.map((f) => (
                <div key={f.key} className="bg-surface-sub border border-border rounded-xl p-2.5">
                  <label htmlFor={f.id} className={`block text-[10px] font-semibold ${f.cls} mb-1`}>{f.label}</label>
                  <input
                    id={f.id}
                    aria-label={f.ariaLabel}
                    type="number"
                    step="any"
                    value={macros[f.key]}
                    onChange={(e) => handleMacroChange(f.key, e.target.value)}
                    onBlur={() => setTouched((prev) => ({ ...prev, [f.key]: true }))}
                    placeholder="0"
                    className="w-full px-2 py-1.5 text-base sm:text-xs font-semibold tabular-nums rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
                  />
                </div>
              ))}
            </div>
            {MACRO_FIELDS.some((f) => touched[f.key] && parseFloat(macros[f.key]) < 0) && (
              <p className="text-[11px] text-[var(--neutral-over)] px-1">Negative macro values will clamp to 0 on save.</p>
            )}
          </div>

          <div className="space-y-1">
            <div className="bg-surface-sub border border-border rounded-xl p-2.5 flex items-center justify-between">
              <label htmlFor="quick-add-fiber" className="text-[11px] font-medium text-muted-foreground">Fiber (g, optional)</label>
              <input
                id="quick-add-fiber"
                aria-label="Fiber"
                type="number"
                step="any"
                value={fiber}
                onChange={(e) => setFiber(e.target.value)}
                onBlur={() => setTouched((prev) => ({ ...prev, fiber: true }))}
                placeholder="0"
                className="w-24 px-2 py-1 text-base sm:text-xs tabular-nums text-right rounded-lg bg-card border border-border focus:outline-none focus:ring-2 focus:ring-ring text-foreground"
              />
            </div>
            {touched.fiber && parseFloat(fiber) < 0 && (
              <p className="text-[11px] text-[var(--neutral-over)] px-1">Negative fiber will clamp to 0 on save.</p>
            )}
          </div>

          <MealCategorySelect id="quick-add-meal-slot" value={selectedMealSlot} onChange={setSelectedMealSlot} auto />

          {errorMessage && (
            <ShakeOnError shakeKey={errorMessage}>
              <div role="alert" className="p-2.5 rounded-xl bg-surface-sub border border-border text-[var(--neutral-over)] text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{errorMessage}</span>
              </div>
            </ShakeOnError>
          )}

          <button
            type="submit"
            disabled={isSaving}
            className="tactile-press w-full py-2.5 px-4 rounded-full bg-foreground text-background font-semibold text-xs hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-xs"
          >
            <Zap className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{confirmHighCalories ? 'Confirm & Log' : 'Log Quick Add'}</span>
          </button>
        </form>
      </motion.div>
    </motion.div>
  );
}

export function QuickAddDrawer({ open, date, mealSlot, onClose }: QuickAddDrawerProps) {
  return (
    <AnimatePresence>
      {open && <QuickAddContent key={`${date}-${mealSlot}`} date={date} mealSlot={mealSlot} onClose={onClose} />}
    </AnimatePresence>
  );
}
