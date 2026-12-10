"use client";

import React, { useState, useRef, useEffect } from 'react';
import { X, Sparkles, Loader2, Save, AlertCircle, ChevronDown, ChevronUp } from 'lucide-react';
import { db, generateId } from '@/lib/db/opencalory-db';
import { compressImageToJpeg } from '@/lib/media/image-compress';
import { getServingOptionsForFood, scaleFoodByOption } from '@/lib/nutrition/scaling';
import { resolveNewMealSlot } from '@/lib/nutrition/meal-category';
import { SyncUnlockCard } from '@/components/auth/sync-unlock-modal';
import { useLoggerStore, getTodayIsoDate } from '@/stores/logger-store';
import { isLocalOnlyMode, useLocalOnlyConfig } from '@/lib/config/local-only';
import { triggerHaptic } from '@/lib/motion';
import type {
  FoodItem,
  FoodLogEntry,
  FoodServingOption,
  Micronutrients,
  NutritionBasis,
} from '@/types/nutrition';

export interface CustomFoodModalProps {
  open: boolean;
  initialFood?: FoodItem | null;
  defaultBarcode?: string;
  logOnSave?: boolean;
  date?: string;
  onClose: () => void;
  onSaved?: (item: FoodItem) => void;
}

type MacroKey = 'calories' | 'protein' | 'carbs' | 'fat' | 'fiber';
type MicroKey =
  | 'sodiumMg'
  | 'potassiumMg'
  | 'calciumMg'
  | 'ironMg'
  | 'vitaminCMg'
  | 'sugarG'
  | 'addedSugarG'
  | 'saturatedFatG'
  | 'cholesterolMg'
  | 'caffeineMg'
  | 'alcoholG';

interface FieldDef<K extends string> {
  key: K;
  id: string;
  label: string;
  ariaLabel: string;
  required?: boolean;
}

const PRIMARY_MACRO_FIELDS: FieldDef<MacroKey>[] = [
  { key: 'calories', id: 'custom-food-calories', label: 'Calories (kcal) *', ariaLabel: 'Calories', required: true },
  { key: 'protein', id: 'custom-food-protein', label: 'Protein (g) *', ariaLabel: 'Protein', required: true },
];
const SECONDARY_MACRO_FIELDS: FieldDef<MacroKey>[] = [
  { key: 'carbs', id: 'custom-food-carbs', label: 'Carbs (g)', ariaLabel: 'Carbs' },
  { key: 'fat', id: 'custom-food-fat', label: 'Fat (g)', ariaLabel: 'Fat' },
  { key: 'fiber', id: 'custom-food-fiber', label: 'Fiber (g)', ariaLabel: 'Fiber' },
];
const CORE_MICRO_FIELDS: FieldDef<MicroKey>[] = [
  { key: 'sodiumMg', id: 'custom-food-sodium', label: 'Sodium (mg)', ariaLabel: 'Sodium' },
  { key: 'potassiumMg', id: 'custom-food-potassium', label: 'Potassium (mg)', ariaLabel: 'Potassium' },
  { key: 'calciumMg', id: 'custom-food-calcium', label: 'Calcium (mg)', ariaLabel: 'Calcium' },
  { key: 'ironMg', id: 'custom-food-iron', label: 'Iron (mg)', ariaLabel: 'Iron' },
  { key: 'vitaminCMg', id: 'custom-food-vitamin-c', label: 'Vitamin C (mg)', ariaLabel: 'Vitamin C' },
];
const EXTENDED_MICRO_FIELDS: FieldDef<MicroKey>[] = [
  { key: 'sugarG', id: 'custom-food-sugar', label: 'Sugar (g)', ariaLabel: 'Sugar' },
  { key: 'addedSugarG', id: 'custom-food-added-sugar', label: 'Added Sugar (g)', ariaLabel: 'Added Sugar' },
  { key: 'saturatedFatG', id: 'custom-food-saturated-fat', label: 'Saturated Fat (g)', ariaLabel: 'Saturated Fat' },
  { key: 'cholesterolMg', id: 'custom-food-cholesterol', label: 'Cholesterol (mg)', ariaLabel: 'Cholesterol' },
  { key: 'caffeineMg', id: 'custom-food-caffeine', label: 'Caffeine (mg)', ariaLabel: 'Caffeine' },
  { key: 'alcoholG', id: 'custom-food-alcohol', label: 'Alcohol (g)', ariaLabel: 'Alcohol' },
];

const ALL_MACRO_KEYS: MacroKey[] = ['calories', 'protein', 'carbs', 'fat', 'fiber'];
const ALL_MICRO_KEYS: MicroKey[] = [...CORE_MICRO_FIELDS, ...EXTENDED_MICRO_FIELDS].map((f) => f.key);
const UNIT_OPTIONS = ['serving', 'pack', 'scoop', 'piece', 'pc', 'slice', 'cup', 'bar', 'bottle', 'can', 'sachet', 'g', 'ml'];

const EMPTY_MACROS: Record<MacroKey, string> = { calories: '', protein: '', carbs: '', fat: '', fiber: '' };
const EMPTY_MICROS: Record<MicroKey, string> = Object.fromEntries(ALL_MICRO_KEYS.map((k) => [k, ''])) as Record<MicroKey, string>;

const INPUT_CLS =
  'w-full px-3 py-2 text-base sm:text-xs rounded-xl bg-surface-sub border border-border focus:border-border-focus focus:outline-none text-foreground';
const MICRO_INPUT_CLS =
  'w-full px-2.5 py-1.5 text-base sm:text-xs rounded-xl bg-surface-sub border border-border focus:border-border-focus focus:outline-none text-foreground tabular-nums';

const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;
const numToStr = (val: number | undefined): string =>
  typeof val === 'number' && Number.isFinite(val) ? String(val) : '';

export function buildServingOptions(params: {
  basis: NutritionBasis;
  servingSize: number;
  servingUnit: string;
  servingWeightGrams?: number;
}): FoodServingOption[] | undefined {
  const unit =
    (params.servingUnit || '').trim() ||
    (params.basis === 'per100ml' ? 'ml' : params.basis === 'per100g' ? 'g' : 'serving');
  const unitLower = unit.toLowerCase();
  const metricUnit = params.basis === 'per100ml' || unitLower === 'ml' ? 'ml' : 'g';
  const weight =
    typeof params.servingWeightGrams === 'number' &&
    Number.isFinite(params.servingWeightGrams) &&
    params.servingWeightGrams > 0
      ? round2(params.servingWeightGrams)
      : undefined;
  const count =
    typeof params.servingSize === 'number' && Number.isFinite(params.servingSize) && params.servingSize > 0
      ? params.servingSize
      : 1;

  if (unitLower !== 'g' && unitLower !== 'ml') {
    if (!weight) return undefined;
    const perUnitGrams = round2(weight / count);
    if (perUnitGrams <= 0) return undefined;
    return [
      { id: unit, label: `${unit} (${perUnitGrams}${metricUnit})`, unit, grams: perUnitGrams, defaultAmount: count },
      { id: metricUnit, label: metricUnit, unit: metricUnit, grams: 1, defaultAmount: 100 },
    ];
  }

  if (weight && weight !== 100) {
    return [
      { id: 'serving', label: `serving (${weight}${metricUnit})`, unit: 'serving', grams: weight, defaultAmount: 1 },
      { id: metricUnit, label: metricUnit, unit: metricUnit, grams: 1, defaultAmount: 100 },
    ];
  }
  return undefined;
}

export function CustomFoodModal({
  open,
  initialFood,
  defaultBarcode,
  logOnSave = false,
  date,
  onClose,
  onSaved,
}: CustomFoodModalProps) {
  const storeDate = useLoggerStore((s) => s.activeDate);
  const storeMealSlot = useLoggerStore((s) => s.activeMealSlot);
  const syncAuthLocked = useLoggerStore((s) => s.syncAuthLocked);
  const { isLocalOnly } = useLocalOnlyConfig();

  const effectiveDate = date ?? storeDate ?? getTodayIsoDate();
  const effectiveMealSlot = storeMealSlot ?? 'log';

  const [name, setName] = useState('');
  const [brand, setBrand] = useState('');
  const [barcode, setBarcode] = useState('');
  const [basis, setBasis] = useState<'perServing' | 'per100g'>('perServing');
  const [per100Unit, setPer100Unit] = useState<'g' | 'ml'>('g');
  const [servingSize, setServingSize] = useState('1');
  const [servingUnit, setServingUnit] = useState('serving');
  const [servingWeightGrams, setServingWeightGrams] = useState('');
  const [macros, setMacros] = useState<Record<MacroKey, string>>(EMPTY_MACROS);
  const [micros, setMicros] = useState<Record<MicroKey, string>>(EMPTY_MICROS);
  const [showExtended, setShowExtended] = useState(false);

  const [isOcrLoading, setIsOcrLoading] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [servingError, setServingError] = useState<string | null>(null);
  const [touchedName, setTouchedName] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const modalInitKey = `${open}:${initialFood?.id ?? 'new'}:${initialFood?.updatedAt ?? 0}:${defaultBarcode ?? ''}`;
  const [prevInitKey, setPrevInitKey] = useState('');

  if (modalInitKey !== prevInitKey) {
    setPrevInitKey(modalInitKey);
    if (open) {
      setTouchedName(false);
      setServingError(null);
      setOcrError(null);
      if (initialFood) {
        const countableOpt = initialFood.servingOptions?.find((o) => o.unit !== 'g' && o.unit !== 'ml');
        const initBasis: 'perServing' | 'per100g' = initialFood.basis === 'perServing' ? 'perServing' : 'per100g';
        const isCountableUnit = Boolean(
          initialFood.servingUnit && initialFood.servingUnit !== 'g' && initialFood.servingUnit !== 'ml'
        );
        const initUnit = isCountableUnit
          ? initialFood.servingUnit!
          : countableOpt
            ? countableOpt.unit
            : initialFood.servingUnit || (initBasis === 'perServing' ? 'serving' : 'g');
        const initSize = isCountableUnit
          ? initialFood.servingSize || 1
          : countableOpt
            ? countableOpt.defaultAmount ?? 1
            : initBasis === 'per100g'
              ? 100
              : initialFood.servingSize || 1;
        const initWeight =
          initialFood.servingWeightGrams ??
          (countableOpt && countableOpt.grams > 0
            ? round2(countableOpt.grams * (countableOpt.defaultAmount ?? 1))
            : undefined);

        setName(initialFood.name || '');
        setBrand(initialFood.brand || '');
        setBarcode(initialFood.barcode ?? defaultBarcode ?? '');
        setBasis(initBasis);
        setPer100Unit(
          initialFood.basis === 'per100ml' || initialFood.servingUnit?.toLowerCase() === 'ml' ? 'ml' : 'g'
        );
        setServingSize(String(initSize));
        setServingUnit(initUnit);
        setServingWeightGrams(initWeight ? String(initWeight) : '');
        setMacros(
          Object.fromEntries(
            ALL_MACRO_KEYS.map((k) => [k, numToStr(initialFood.nutrientsPerBasis?.[k])])
          ) as Record<MacroKey, string>
        );
        const m = initialFood.micronutrientsPerBasis ?? {};
        setMicros(
          Object.fromEntries(ALL_MICRO_KEYS.map((k) => [k, numToStr(m[k])])) as Record<MicroKey, string>
        );
        setShowExtended(EXTENDED_MICRO_FIELDS.some((f) => typeof m[f.key] === 'number'));
      } else {
        setName('');
        setBrand('');
        setBarcode(defaultBarcode ?? '');
        setBasis('perServing');
        setPer100Unit('g');
        setServingSize('1');
        setServingUnit('serving');
        setServingWeightGrams('');
        setMacros(EMPTY_MACROS);
        setMicros(EMPTY_MICROS);
        setShowExtended(false);
      }
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const trimmedUnitLower = servingUnit.trim().toLowerCase();
  const isPer100MetricMode =
    basis === 'per100g' && (trimmedUnitLower === '' || trimmedUnitLower === 'g' || trimmedUnitLower === 'ml');
  const effectiveMetricUnit: 'g' | 'ml' =
    trimmedUnitLower === 'ml' ? 'ml' : trimmedUnitLower === 'g' ? 'g' : per100Unit;

  const parsedPreviewSize = parseFloat(servingSize);
  const parsedPreviewWeight = parseFloat(servingWeightGrams);
  const parsedPreviewCal = parseFloat(macros.calories);
  const countablePreview =
    basis === 'per100g' &&
    trimmedUnitLower.length > 0 &&
    trimmedUnitLower !== 'g' &&
    trimmedUnitLower !== 'ml' &&
    Number.isFinite(parsedPreviewSize) &&
    parsedPreviewSize > 0 &&
    Number.isFinite(parsedPreviewWeight) &&
    parsedPreviewWeight > 0 &&
    Number.isFinite(parsedPreviewCal) &&
    parsedPreviewCal >= 0
      ? `1 ${servingUnit.trim()} (${round2(parsedPreviewWeight / parsedPreviewSize)}${effectiveMetricUnit}) = ${round2((parsedPreviewCal * (parsedPreviewWeight / parsedPreviewSize)) / 100)} kcal`
      : null;

  const handleBasisChange = (nextBasis: 'perServing' | 'per100g') => {
    setBasis(nextBasis);
    setServingError(null);
    const unitLow = servingUnit.trim().toLowerCase();
    if (nextBasis === 'per100g') {
      if ((unitLow === 'serving' && servingSize === '1') || unitLow === 'g' || unitLow === 'ml' || unitLow === '') {
        setServingSize('100');
        setServingUnit(unitLow === 'ml' ? 'ml' : unitLow === 'g' ? 'g' : per100Unit);
      }
    } else if (servingSize === '100' && (unitLow === 'g' || unitLow === 'ml')) {
      setServingSize('1');
      setServingUnit('serving');
    }
  };

  const handleOcrFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isLocalOnlyMode()) return;
    const file = e.target.files?.[0];
    if (!file) return;

    setIsOcrLoading(true);
    setOcrError(null);

    try {
      const imageDataUrl = await compressImageToJpeg(file, 1024, 0.8);
      const res = await fetch('/api/ai/label-ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl }),
      });

      if (res.status === 401) {
        useLoggerStore.getState().setSyncAuthLocked(true);
        setOcrError('Sync & AI locked. Unlock below to scan nutrition labels.');
        return;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const detail = typeof errData?.error === 'string' && errData.error.trim() ? `: ${errData.error.trim()}` : '';
        throw new Error(`OCR service failed (${res.status})${detail}`);
      }

      const data = await res.json();
      if (data.name) setName(String(data.name));
      if (data.brand) setBrand(String(data.brand));

      const rawUnitStr = typeof data.servingUnit === 'string' ? data.servingUnit.trim() : '';
      const unitLower = rawUnitStr.toLowerCase();
      const isMetricOcr = unitLower === 'g' || unitLower === 'ml';
      const parsedOcrSize = data.servingSize !== undefined ? parseFloat(String(data.servingSize)) : NaN;
      const validOcrSize = Number.isFinite(parsedOcrSize) && parsedOcrSize > 0 ? parsedOcrSize : undefined;
      const ocrFactor = isMetricOcr && validOcrSize ? 100 / validOcrSize : 1;

      if (isMetricOcr) {
        const metricUnit: 'g' | 'ml' = unitLower === 'ml' ? 'ml' : 'g';
        setBasis('per100g');
        setPer100Unit(metricUnit);
        setServingSize('100');
        setServingUnit(metricUnit);
        setServingWeightGrams(
          data.servingWeightGrams !== undefined
            ? String(data.servingWeightGrams)
            : validOcrSize !== undefined && validOcrSize !== 100
              ? String(round2(validOcrSize))
              : ''
        );
      } else {
        if (validOcrSize !== undefined || data.servingSize !== undefined) {
          setServingSize(String(validOcrSize ?? data.servingSize));
        }
        if (rawUnitStr) {
          setServingUnit(rawUnitStr);
          setBasis('perServing');
        }
        if (data.servingWeightGrams !== undefined) setServingWeightGrams(String(data.servingWeightGrams));
      }

      const scaleOcr = (raw: unknown): string | undefined => {
        if (raw === undefined || raw === null || raw === '') return undefined;
        const parsed = typeof raw === 'number' ? raw : parseFloat(String(raw));
        return Number.isFinite(parsed) ? String(round2(parsed * ocrFactor)) : undefined;
      };

      setMacros((prev) => {
        const next = { ...prev };
        for (const k of ALL_MACRO_KEYS) {
          const val = scaleOcr(data[k]);
          if (val !== undefined) next[k] = val;
        }
        return next;
      });

      let foundExtended = false;
      setMicros((prev) => {
        const next = { ...prev };
        for (const k of ALL_MICRO_KEYS) {
          const val = scaleOcr(data[k]);
          if (val !== undefined) {
            next[k] = val;
            if (EXTENDED_MICRO_FIELDS.some((f) => f.key === k)) foundExtended = true;
          }
        }
        return next;
      });
      if (foundExtended) setShowExtended(true);
    } catch (err: unknown) {
      setOcrError(err instanceof Error ? err.message : 'Failed to scan nutrition label.');
    } finally {
      setIsOcrLoading(false);
      if (e.target) e.target.value = '';
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving || !name.trim()) return;

    const rawServingSize = parseFloat(servingSize);
    if (!Number.isFinite(rawServingSize) || rawServingSize <= 0) {
      setServingError('Serving size must be a positive number. Enter a value above 0 matching the package label.');
      return;
    }

    const cleanUnit = servingUnit.trim() || (basis === 'perServing' ? 'serving' : effectiveMetricUnit);
    const unitLower = cleanUnit.toLowerCase();
    const rawWeight = servingWeightGrams.trim() !== '' ? parseFloat(servingWeightGrams) : undefined;
    const validWeight = rawWeight !== undefined && Number.isFinite(rawWeight) && rawWeight > 0 ? round2(rawWeight) : undefined;

    if (basis === 'per100g' && unitLower !== 'g' && unitLower !== 'ml' && validWeight === undefined) {
      setServingError(
        `Enter the ${effectiveMetricUnit} weight for this countable serving (e.g. 25${effectiveMetricUnit} per ${cleanUnit}), or set Serving Unit to ${effectiveMetricUnit}.`
      );
      return;
    }

    setServingError(null);
    setIsSaving(true);

    try {
      const cleanBarcode = barcode.trim();
      const effectiveBasis: NutritionBasis =
        basis === 'perServing' ? 'perServing' : effectiveMetricUnit === 'ml' ? 'per100ml' : 'per100g';
      const parseNutrient = (raw: string): number => round2(Math.max(0, parseFloat(raw) || 0));

      const nextMicros: Micronutrients = { ...(initialFood?.micronutrientsPerBasis ?? {}) };
      for (const k of ALL_MICRO_KEYS) {
        const raw = micros[k];
        const parsed = raw.trim() === '' ? NaN : parseFloat(raw);
        if (Number.isFinite(parsed) && parsed >= 0) nextMicros[k] = round2(parsed);
        else delete nextMicros[k];
      }

      const itemId = initialFood
        ? cleanBarcode && (initialFood.id.startsWith('custom_barcode:') || initialFood.id.startsWith('custom_food:'))
          ? `custom_barcode:${cleanBarcode}`
          : !cleanBarcode && initialFood.id.startsWith('custom_barcode:')
            ? `custom_food:${generateId()}`
            : initialFood.id
        : cleanBarcode
          ? `custom_barcode:${cleanBarcode}`
          : `custom_food:${generateId()}`;

      const servingOptions = buildServingOptions({
        basis: effectiveBasis,
        servingSize: rawServingSize,
        servingUnit: cleanUnit,
        servingWeightGrams: validWeight,
      });

      const foodItem: FoodItem = {
        id: itemId,
        ...(cleanBarcode ? { barcode: cleanBarcode } : {}),
        source: cleanBarcode ? 'custom_barcode' : 'custom_food',
        name: name.trim(),
        ...(brand.trim() ? { brand: brand.trim() } : {}),
        basis: effectiveBasis,
        servingSize: effectiveBasis === 'perServing' ? rawServingSize : 100,
        servingUnit: effectiveBasis === 'perServing' ? cleanUnit : effectiveMetricUnit,
        ...(validWeight !== undefined ? { servingWeightGrams: validWeight } : {}),
        ...(servingOptions ? { servingOptions } : {}),
        nutrientsPerBasis: {
          calories: parseNutrient(macros.calories),
          protein: parseNutrient(macros.protein),
          carbs: parseNutrient(macros.carbs),
          fat: parseNutrient(macros.fat),
          fiber: parseNutrient(macros.fiber),
        },
        micronutrientsPerBasis: nextMicros,
        updatedAt: Date.now(),
      };

      await db.transaction('rw', db.foodsCache, db.foodLogs, async () => {
        if (initialFood && initialFood.id !== foodItem.id) await db.foodsCache.delete(initialFood.id);
        await db.foodsCache.put(foodItem);

        if (logOnSave) {
          const firstOpt = getServingOptionsForFood(foodItem)[0];
          const logAmount =
            firstOpt?.defaultAmount ?? (foodItem.basis === 'perServing' ? foodItem.servingSize || 1 : 100);
          const scaled = scaleFoodByOption(foodItem, logAmount, firstOpt);
          const logEntry: FoodLogEntry = {
            id: generateId(),
            date: effectiveDate,
            mealSlot: resolveNewMealSlot(effectiveMealSlot),
            foodId: foodItem.id,
            name: foodItem.name,
            source: foodItem.source,
            amount: logAmount,
            unit: firstOpt?.unit || foodItem.servingUnit || 'g',
            nutritionSnapshot: { ...scaled.macros, micros: scaled.micros },
            createdAt: Date.now(),
          };
          await db.foodLogs.add(logEntry);
        }
      });

      triggerHaptic(10);
      onSaved?.(foodItem);
      onClose();
    } catch (err) {
      console.error('Failed to save custom food:', err);
    } finally {
      setIsSaving(false);
    }
  };

  const renderMicroFields = (fields: FieldDef<MicroKey>[]) =>
    fields.map((f) => (
      <div key={f.key} className="space-y-1">
        <label htmlFor={f.id} className="text-[11px] font-medium text-foreground">
          {f.label}
        </label>
        <input
          id={f.id}
          aria-label={f.ariaLabel}
          type="number"
          step="any"
          min="0"
          value={micros[f.key]}
          onChange={(e) => setMicros((prev) => ({ ...prev, [f.key]: e.target.value }))}
          placeholder="0"
          className={MICRO_INPUT_CLS}
        />
      </div>
    ));

  const renderMacroFields = (fields: FieldDef<MacroKey>[]) =>
    fields.map((f) => (
      <div key={f.key} className="space-y-1">
        <label htmlFor={f.id} className="text-xs font-semibold text-foreground">
          {f.label}
        </label>
        <input
          id={f.id}
          aria-label={f.ariaLabel}
          type="number"
          step="any"
          min="0"
          required={f.required}
          value={macros[f.key]}
          onChange={(e) => setMacros((prev) => ({ ...prev, [f.key]: e.target.value }))}
          placeholder="0"
          className={`${INPUT_CLS} tabular-nums`}
        />
      </div>
    ));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={initialFood ? 'Edit Custom Food' : 'Create Custom Food'}
      className="modal-viewport-overlay z-50 flex flex-col justify-end sm:items-center sm:justify-center sm:p-6 bg-black/72 animate-backdrop-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg mx-auto surface-elevated-sheet rounded-t-3xl sm:rounded-3xl px-4 sm:px-5 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-5 animate-sheet-in sm:animate-modal-in max-h-[90dvh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-9 h-1 rounded-full bg-border mx-auto mb-3 shrink-0 sm:hidden" aria-hidden="true" />
        <div className="flex items-center justify-between pb-3 border-b border-border">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              {initialFood ? 'Edit Custom Food' : 'New Custom Food'}
            </h2>
            <p className="text-[11px] text-muted-foreground">
              {barcode.trim() ? `Barcode: ${barcode.trim()}` : 'Standalone custom food or barcode product'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close custom food modal"
            className="touch-target tactile-press p-1.5 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-sub"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {!isLocalOnly && (
          <div className="pt-3 pb-2 space-y-2">
            <input
              ref={fileInputRef}
              data-testid="ocr-file-input"
              type="file"
              accept="image/*"
              aria-label="Upload nutrition label"
              className="hidden"
              onChange={handleOcrFile}
            />
            <button
              type="button"
              disabled={isOcrLoading}
              onClick={() => fileInputRef.current?.click()}
              className="tactile-press w-full py-2.5 px-4 rounded-full bg-[var(--macro-calories)]/15 hover:bg-[var(--macro-calories)]/25 text-[var(--macro-calories)] font-semibold text-xs flex items-center justify-center gap-2 disabled:opacity-50"
            >
              {isOcrLoading ? (
                <Loader2 className="w-4 h-4 animate-spin text-[var(--macro-calories)]" aria-hidden="true" />
              ) : (
                <Sparkles className="w-4 h-4 text-[var(--macro-calories)]" aria-hidden="true" />
              )}
              <span>{isOcrLoading ? 'Scanning Label with AI...' : 'Scan Nutrition Label (AI OCR)'}</span>
            </button>

            {syncAuthLocked && <SyncUnlockCard compact onUnlocked={() => setOcrError(null)} />}

            {ocrError && !syncAuthLocked && (
              <div className="p-2.5 rounded-xl bg-surface-sub border border-border text-[var(--neutral-over)] text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-0.5">
                  <p>{ocrError}</p>
                  <p className="text-[11px] text-muted-foreground">
                    Check AI service setup in Settings or enter the label nutrition values manually below.
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        <form noValidate onSubmit={handleSave} className="flex-1 overflow-y-auto overscroll-contain space-y-3 pt-1 pr-0.5">
          <div className="space-y-1">
            <label htmlFor="custom-food-name" className="text-xs font-semibold text-foreground">
              Food Name *
            </label>
            <input
              id="custom-food-name"
              aria-label="Food Name"
              type="text"
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setTouchedName(true)}
              placeholder="e.g. Homemade Granola, Whey Isolate"
              className={`${INPUT_CLS} placeholder:text-muted-foreground/50`}
            />
            {touchedName && !name.trim() && (
              <p className="text-[11px] text-[var(--neutral-over)]">Enter a food name to enable saving.</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="space-y-1">
              <label htmlFor="custom-food-brand" className="text-xs font-semibold text-foreground">
                Brand
              </label>
              <input
                id="custom-food-brand"
                aria-label="Brand"
                type="text"
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                placeholder="e.g. Home Kitchen, Fage"
                className={`${INPUT_CLS} placeholder:text-muted-foreground/50`}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="custom-food-barcode" className="text-xs font-semibold text-foreground">
                Barcode (optional)
              </label>
              <input
                id="custom-food-barcode"
                aria-label="Barcode"
                type="text"
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                placeholder="Optional UPC / EAN..."
                className={`${INPUT_CLS} placeholder:text-muted-foreground/50 font-mono`}
              />
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-xs font-semibold text-foreground block">Nutrition Basis</span>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-surface-sub rounded-full border border-border/60">
              {([['perServing', 'Per Serving'], ['per100g', 'Per 100g']] as const).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={basis === val}
                  onClick={() => handleBasisChange(val)}
                  className={`tactile-press py-1.5 px-3 rounded-full text-xs font-semibold transition-colors ${
                    basis === val ? 'bg-foreground text-background shadow-xs' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-xs font-semibold text-foreground">
                {basis === 'perServing' ? 'Serving Definition' : `Optional Countable Serving (${effectiveMetricUnit})`}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {basis === 'perServing'
                  ? 'Nutrition values below are per this serving'
                  : `Optional shortcut e.g. 1 pack = 25${effectiveMetricUnit}`}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <label htmlFor="custom-food-serving-size" className="text-xs font-semibold text-foreground">
                  Serving Size *
                </label>
                <input
                  id="custom-food-serving-size"
                  aria-label="Serving Size"
                  type="number"
                  step="any"
                  min="0.001"
                  required
                  readOnly={isPer100MetricMode}
                  value={isPer100MetricMode ? '100' : servingSize}
                  onChange={(e) => {
                    if (isPer100MetricMode) return;
                    setServingSize(e.target.value);
                    setServingError(null);
                  }}
                  onBlur={() => {
                    if (isPer100MetricMode) return;
                    const parsed = parseFloat(servingSize);
                    if (!Number.isFinite(parsed) || parsed <= 0) {
                      setServingError('Serving size must be a positive number. Enter a value above 0 matching the package label.');
                    }
                  }}
                  className={`${INPUT_CLS} tabular-nums ${isPer100MetricMode ? 'opacity-70 cursor-not-allowed' : ''}`}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="custom-food-serving-unit" className="text-xs font-semibold text-foreground">
                  Serving Unit *
                </label>
                <input
                  id="custom-food-serving-unit"
                  aria-label="Serving Unit"
                  type="text"
                  list="custom-food-unit-options"
                  value={servingUnit}
                  onChange={(e) => {
                    const val = e.target.value;
                    const prevLow = servingUnit.trim().toLowerCase();
                    const nextLow = val.trim().toLowerCase();
                    setServingUnit(val);
                    setServingError(null);
                    if (nextLow === 'ml' || nextLow === 'g') setPer100Unit(nextLow);
                    if (basis === 'per100g') {
                      if (nextLow === 'g' || nextLow === 'ml' || nextLow === '') setServingSize('100');
                      else if ((prevLow === 'g' || prevLow === 'ml' || prevLow === '') && servingSize === '100') {
                        setServingSize('1');
                      }
                    }
                  }}
                  placeholder="e.g. pack, scoop, g"
                  className={INPUT_CLS}
                />
                <datalist id="custom-food-unit-options">
                  {UNIT_OPTIONS.map((opt) => (
                    <option key={opt} value={opt} />
                  ))}
                </datalist>
              </div>

              <div className="space-y-1">
                <label htmlFor="custom-food-serving-weight" className="text-xs font-semibold text-foreground">
                  Serving Weight ({basis === 'per100g' ? effectiveMetricUnit : 'g'})
                </label>
                <input
                  id="custom-food-serving-weight"
                  aria-label="Serving Weight (g)"
                  type="number"
                  step="any"
                  min="0"
                  value={servingWeightGrams}
                  onChange={(e) => {
                    setServingWeightGrams(e.target.value);
                    setServingError(null);
                  }}
                  placeholder="e.g. 25"
                  className={`${INPUT_CLS} tabular-nums placeholder:text-muted-foreground/50`}
                />
              </div>
            </div>
          </div>
          {servingError && <p className="text-[11px] text-[var(--neutral-over)]">{servingError}</p>}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-xs font-semibold text-foreground">
              {basis === 'perServing'
                ? `Nutrition Values (per ${servingSize || '1'} ${servingUnit.trim() || 'serving'})`
                : `Nutrition Values (per 100${effectiveMetricUnit})`}
            </span>
            {countablePreview && <span className="text-[11px] text-muted-foreground tabular-nums">{countablePreview}</span>}
          </div>

          <div className="grid grid-cols-2 gap-2">{renderMacroFields(PRIMARY_MACRO_FIELDS)}</div>
          <div className="grid grid-cols-3 gap-2">{renderMacroFields(SECONDARY_MACRO_FIELDS)}</div>

          <div className="pt-1 space-y-2">
            <span className="text-[11px] font-semibold text-muted-foreground block">Core Micronutrients (optional)</span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">{renderMicroFields(CORE_MICRO_FIELDS)}</div>
          </div>

          <div className="pt-1 border-t border-border/60">
            <button
              type="button"
              aria-expanded={showExtended}
              onClick={() => setShowExtended((prev) => !prev)}
              className="tactile-press w-full py-1.5 flex items-center justify-between text-xs font-semibold text-muted-foreground hover:text-foreground"
            >
              <span>Extended Nutrients (Sugar, Sat Fat, Caffeine, Alcohol)</span>
              {showExtended ? <ChevronUp className="w-4 h-4" aria-hidden="true" /> : <ChevronDown className="w-4 h-4" aria-hidden="true" />}
            </button>
            {showExtended && <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2">{renderMicroFields(EXTENDED_MICRO_FIELDS)}</div>}
          </div>

          <div className="pt-3 pb-1">
            <button
              type="submit"
              disabled={isSaving || !name.trim()}
              className="tactile-press w-full py-2.5 px-4 rounded-full bg-foreground text-background font-semibold text-xs hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-xs"
            >
              {isSaving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{logOnSave ? 'Save & Log' : 'Save Food'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
