"use client";

import React, { useState, useRef, useEffect } from 'react';
import { X, Sparkles, Loader2, Save, AlertCircle } from 'lucide-react';
import { db, generateId } from '@/lib/db/opencalory-db';
import { resolveNewMealSlot } from '@/lib/nutrition/meal-category';
import { compressImageToJpeg } from '@/lib/media/image-compress';
import { SyncUnlockCard } from '@/components/auth/sync-unlock-modal';
import { buildServingOptions } from '@/components/recipes/custom-food-modal';
import { useLoggerStore } from '@/stores/logger-store';
import { isLocalOnlyMode, useLocalOnlyConfig } from '@/lib/config/local-only';
import { triggerHaptic } from '@/lib/motion';
import type { FoodItem, FoodLogEntry, NutritionBasis } from '@/types/nutrition';

export interface AddBarcodeProductModalProps {
  open: boolean;
  barcode: string;
  date?: string;
  mealSlot?: string;
  onClose: () => void;
  onSaved?: (item: FoodItem) => void;
}

type NutrientKey = 'calories' | 'protein' | 'carbs' | 'fat' | 'fiber' | 'sodiumMg';
const NUTRIENT_FIELDS: Array<{ key: NutrientKey; id: string; label: string; ariaLabel: string; required?: boolean }> = [
  { key: 'calories', id: 'calories', label: 'Calories (kcal) *', ariaLabel: 'Calories', required: true },
  { key: 'protein', id: 'protein', label: 'Protein (g) *', ariaLabel: 'Protein', required: true },
  { key: 'carbs', id: 'carbs', label: 'Carbs (g)', ariaLabel: 'Carbs' },
  { key: 'fat', id: 'fat', label: 'Fat (g)', ariaLabel: 'Fat' },
  { key: 'fiber', id: 'fiber', label: 'Fiber (g)', ariaLabel: 'Fiber' },
  { key: 'sodiumMg', id: 'sodium', label: 'Sodium (mg)', ariaLabel: 'Sodium' },
];
const EMPTY_NUTRIENTS: Record<NutrientKey, string> = {
  calories: '', protein: '', carbs: '', fat: '', fiber: '', sodiumMg: '',
};
const INPUT_CLS =
  'w-full px-3 py-2 text-base sm:text-xs rounded-xl bg-surface-sub border border-border focus:border-border-focus focus:outline-none text-foreground';
const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;

export function AddBarcodeProductModal({
  open, barcode, date, mealSlot, onClose, onSaved,
}: AddBarcodeProductModalProps) {
  const storeDate = useLoggerStore((s) => s.activeDate);
  const storeMealSlot = useLoggerStore((s) => s.activeMealSlot);
  const syncAuthLocked = useLoggerStore((s) => s.syncAuthLocked);
  const { isLocalOnly } = useLocalOnlyConfig();
  const effectiveDate = date ?? storeDate ?? '2026-11-14';
  const effectiveMealSlot = mealSlot ?? storeMealSlot ?? 'log';

  const [name, setName] = useState('');
  const [brand, setBrand] = useState('');
  const [servingSize, setServingSize] = useState('100');
  const [servingUnit, setServingUnit] = useState<'g' | 'ml' | 'serving'>('g');
  const [servingWeightGrams, setServingWeightGrams] = useState('');
  const [nutrients, setNutrients] = useState<Record<NutrientKey, string>>(EMPTY_NUTRIENTS);
  const [isOcrLoading, setIsOcrLoading] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [servingError, setServingError] = useState<string | null>(null);
  const [touchedName, setTouchedName] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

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
      if (data.name) setName(data.name);
      if (data.brand) setBrand(data.brand);
      if (data.servingSize !== undefined) setServingSize(String(data.servingSize));
      if (data.servingUnit && ['g', 'ml', 'serving'].includes(data.servingUnit)) setServingUnit(data.servingUnit);
      if (data.servingWeightGrams !== undefined) setServingWeightGrams(String(data.servingWeightGrams));
      setNutrients((prev) => {
        const next = { ...prev };
        for (const f of NUTRIENT_FIELDS) {
          if (data[f.key] !== undefined) next[f.key] = String(data[f.key]);
        }
        return next;
      });
    } catch (err: unknown) {
      setOcrError(err instanceof Error ? err.message : 'Failed to scan nutrition label.');
    } finally {
      setIsOcrLoading(false);
      if (e.target) e.target.value = '';
    }
  };

  const handleSaveAndLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving || !name.trim()) return;

    setIsSaving(true);
    try {
      const cleanBarcode = barcode.trim();
      const parsedSize = parseFloat(servingSize);
      if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
        setServingError('Serving size must be a positive number. Enter a value above 0 matching the package label.');
        return;
      }
      setServingError(null);
      const parsePos = (v: string) => Math.max(0, parseFloat(v) || 0);
      const parsedCal = parsePos(nutrients.calories);
      const parsedP = parsePos(nutrients.protein);
      const parsedC = parsePos(nutrients.carbs);
      const parsedF = parsePos(nutrients.fat);
      const parsedFib = parsePos(nutrients.fiber);
      const parsedSod = nutrients.sodiumMg.trim() !== '' ? parsePos(nutrients.sodiumMg) : undefined;
      const rawWeight = servingWeightGrams.trim() !== '' ? parseFloat(servingWeightGrams) : undefined;
      const validWeight = rawWeight !== undefined && Number.isFinite(rawWeight) && rawWeight > 0 ? round2(rawWeight) : undefined;

      const basis: NutritionBasis = servingUnit === 'ml' ? 'per100ml' : servingUnit === 'serving' ? 'perServing' : 'per100g';
      const factor = basis === 'perServing' ? 1 : 100 / parsedSize;
      const servingOptions = buildServingOptions({ basis, servingSize: parsedSize, servingUnit, servingWeightGrams: validWeight });

      const foodItem: FoodItem = {
        id: `custom_barcode:${cleanBarcode}`,
        barcode: cleanBarcode,
        source: 'custom_barcode',
        name: name.trim(),
        brand: brand.trim() || undefined,
        basis,
        servingSize: parsedSize,
        servingUnit,
        ...(validWeight !== undefined ? { servingWeightGrams: validWeight } : {}),
        ...(servingOptions ? { servingOptions } : {}),
        nutrientsPerBasis: {
          calories: round2(parsedCal * factor),
          protein: round2(parsedP * factor),
          carbs: round2(parsedC * factor),
          fat: round2(parsedF * factor),
          fiber: round2(parsedFib * factor),
        },
        micronutrientsPerBasis: parsedSod !== undefined ? { sodiumMg: round2(parsedSod * factor) } : {},
        updatedAt: Date.now(),
      };

      const logEntry: FoodLogEntry = {
        id: generateId(),
        date: effectiveDate,
        mealSlot: resolveNewMealSlot(effectiveMealSlot),
        foodId: foodItem.id,
        name: foodItem.name,
        source: 'custom_barcode',
        amount: parsedSize,
        unit: servingUnit,
        nutritionSnapshot: {
          calories: round2(parsedCal),
          protein: round2(parsedP),
          carbs: round2(parsedC),
          fat: round2(parsedF),
          fiber: round2(parsedFib),
          micros: parsedSod !== undefined ? { sodiumMg: round2(parsedSod) } : {},
        },
        createdAt: Date.now(),
      };

      await db.transaction('rw', db.foodsCache, db.foodLogs, async () => {
        await db.foodsCache.put(foodItem);
        await db.foodLogs.add(logEntry);
      });
      triggerHaptic(10);
      onSaved?.(foodItem);
      onClose();
    } catch (err) {
      console.error('Failed to save and log custom product:', err);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Add Missing Product"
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
            <h2 className="text-sm font-semibold text-foreground">Add Missing Product</h2>
            <p className="text-[11px] text-muted-foreground font-mono">
              Barcode: <span className="text-foreground">{barcode}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close add product modal"
            className="touch-target tactile-press p-1.5 rounded-full text-muted-foreground hover:text-foreground hover:bg-surface-sub"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {!isLocalOnly && (
          <div className="pt-3 pb-2 space-y-2">
            <input ref={fileInputRef} data-testid="ocr-file-input" type="file" accept="image/*" aria-label="Upload nutrition label" className="hidden" onChange={handleOcrFile} />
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

        <form noValidate onSubmit={handleSaveAndLog} className="flex-1 overflow-y-auto overscroll-contain space-y-3 pt-1 pr-0.5">
          <div className="space-y-1">
            <label htmlFor="product-name" className="text-xs font-semibold text-foreground">Product Name *</label>
            <input
              id="product-name"
              aria-label="Product Name"
              type="text"
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setTouchedName(true)}
              placeholder="e.g. Whey Isolate, Greek Yogurt"
              className={`${INPUT_CLS} placeholder:text-muted-foreground/50`}
            />
            {touchedName && !name.trim() && (
              <p className="text-[11px] text-[var(--neutral-over)]">Enter the product name from the package front to enable saving.</p>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="brand" className="text-xs font-semibold text-foreground">Brand</label>
            <input
              id="brand"
              aria-label="Brand"
              type="text"
              value={brand}
              onChange={(e) => setBrand(e.target.value)}
              placeholder="e.g. Optimum Nutrition, Chobani"
              className={`${INPUT_CLS} placeholder:text-muted-foreground/50`}
            />
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <label htmlFor="serving-size" className="text-xs font-semibold text-foreground">Serving Size *</label>
              <input
                id="serving-size"
                aria-label="Serving Size"
                type="number"
                step="any"
                min="0.001"
                required
                value={servingSize}
                onChange={(e) => { setServingSize(e.target.value); setServingError(null); }}
                onBlur={() => {
                  const parsed = parseFloat(servingSize);
                  if (!Number.isFinite(parsed) || parsed <= 0) {
                    setServingError('Serving size must be a positive number. Enter a value above 0 matching the package label.');
                  }
                }}
                className={`${INPUT_CLS} tabular-nums`}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="serving-unit" className="text-xs font-semibold text-foreground">Serving Unit *</label>
              <select
                id="serving-unit"
                aria-label="Serving Unit"
                value={servingUnit}
                onChange={(e) => setServingUnit(e.target.value as 'g' | 'ml' | 'serving')}
                className={INPUT_CLS}
              >
                <option value="g">g</option>
                <option value="ml">ml</option>
                <option value="serving">serving</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="serving-weight" className="text-xs font-semibold text-foreground">Weight (g)</label>
              <input
                id="serving-weight"
                aria-label="Weight (g)"
                type="number"
                step="any"
                min="0"
                value={servingWeightGrams}
                onChange={(e) => setServingWeightGrams(e.target.value)}
                placeholder="Optional"
                className={`${INPUT_CLS} tabular-nums placeholder:text-muted-foreground/50`}
              />
            </div>
          </div>
          {servingError && <p className="text-[11px] text-[var(--neutral-over)]">{servingError}</p>}

          <div className="grid grid-cols-2 gap-2">
            {NUTRIENT_FIELDS.map((f) => (
              <div key={f.key} className="space-y-1">
                <label htmlFor={f.id} className="text-xs font-semibold text-foreground">{f.label}</label>
                <input
                  id={f.id}
                  aria-label={f.ariaLabel}
                  type="number"
                  step="any"
                  min="0"
                  required={f.required}
                  value={nutrients[f.key]}
                  onChange={(e) => setNutrients((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  placeholder="0"
                  className={`${INPUT_CLS} tabular-nums`}
                />
              </div>
            ))}
          </div>

          <div className="pt-3 pb-1">
            <button
              type="submit"
              disabled={isSaving || !name.trim()}
              className="tactile-press w-full py-2.5 px-4 rounded-full bg-foreground text-background font-semibold text-xs hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-1.5 shadow-xs"
            >
              {isSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Save className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>Save &amp; Log</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
