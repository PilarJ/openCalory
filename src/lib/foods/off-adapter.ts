import type {
  FoodItem,
  FoodServingOption,
  Micronutrients,
  MacroNutrients,
  NutritionBasis,
} from '@/types/nutrition';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';

export interface OffNutriments {
  energy?: number;
  'energy-kcal'?: number;
  'energy-kcal_100g'?: number;
  'energy-kcal_100ml'?: number;
  'energy-kcal_serving'?: number;
  proteins_100g?: number;
  proteins_100ml?: number;
  proteins_serving?: number;
  carbohydrates_100g?: number;
  carbohydrates_100ml?: number;
  carbohydrates_serving?: number;
  fat_100g?: number;
  fat_100ml?: number;
  fat_serving?: number;
  fiber_100g?: number;
  fiber_100ml?: number;
  fiber_serving?: number;
  sodium_100g?: number;
  sodium_100ml?: number;
  sodium_serving?: number;
  salt_100g?: number;
  salt_100ml?: number;
  salt_serving?: number;
  sugars_100g?: number;
  sugars_100ml?: number;
  sugars_serving?: number;
  'added-sugars_100g'?: number;
  'added-sugars_100ml'?: number;
  'added-sugars_serving'?: number;
  'saturated-fat_100g'?: number;
  'saturated-fat_100ml'?: number;
  'saturated-fat_serving'?: number;
  cholesterol_100g?: number;
  cholesterol_100ml?: number;
  cholesterol_serving?: number;
  caffeine_100g?: number;
  caffeine_100ml?: number;
  caffeine_serving?: number;
  alcohol?: number;
  alcohol_100g?: number;
  alcohol_100ml?: number;
  alcohol_serving?: number;
  [key: string]: unknown;
}

export interface OffProduct {
  code?: string;
  product_name?: string;
  product_name_en?: string;
  generic_name?: string;
  brands?: string;
  brand_owner?: string;
  countries_tags?: string[];
  nutriments?: OffNutriments;
  product_quantity_unit?: string;
  serving_quantity_unit?: string;
  serving_quantity?: number | string;
  serving_size?: string;
  [key: string]: unknown;
}

export interface OffApiResponse {
  status?: number;
  status_verbose?: string;
  product?: OffProduct;
  code?: string;
  [key: string]: unknown;
}

const MACRO_KEYS = ['energy-kcal', 'proteins', 'carbohydrates', 'fat', 'fiber'] as const;
const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;

function parseNumeric(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractOffServingOption(
  product: OffProduct,
  basis: NutritionBasis
): { option?: FoodServingOption; servingWeightGrams?: number } {
  const baseUnit = basis === 'per100ml' ? 'ml' : 'g';
  const rawServingSize = typeof product.serving_size === 'string' ? product.serving_size.trim() : '';
  const servingQty = parseNumeric(product.serving_quantity);
  const servingQtyUnit = typeof product.serving_quantity_unit === 'string' ? product.serving_quantity_unit.toLowerCase().trim() : '';

  let metricWeight: number | undefined;
  const metricMatch = rawServingSize.match(/(\d+(?:\.\d+)?)\s*(g|gr|grams|ml)\b/i);
  if (metricMatch) {
    const val = Number(metricMatch[1]);
    if (Number.isFinite(val) && val > 0) metricWeight = val;
  } else if (servingQty && servingQty > 0 && (servingQtyUnit === 'g' || servingQtyUnit === 'ml' || servingQtyUnit === '')) {
    metricWeight = servingQty;
  }
  if (!metricWeight || metricWeight <= 0) return {};

  const parsedText =
    parseHouseholdServingText(rawServingSize) ??
    (servingQtyUnit && servingQtyUnit !== 'g' && servingQtyUnit !== 'ml' ? parseHouseholdServingText(servingQtyUnit) : null);

  let count = 1;
  let unit = 'serving';
  if (parsedText) {
    count = parsedText.count;
    unit = parsedText.unit;
  } else if (!rawServingSize || round2(metricWeight) === 100) {
    return { servingWeightGrams: round2(metricWeight) };
  }

  const perUnitGrams = round2(metricWeight / count);
  if (perUnitGrams <= 0) return {};
  return {
    servingWeightGrams: round2(metricWeight),
    option: { id: unit, label: `${unit} (${perUnitGrams}${baseUnit})`, unit, grams: perUnitGrams, defaultAmount: 1 },
  };
}

/**
 * Parses an Open Food Facts API product payload into openCalory's FoodItem model.
 * Strictly reads `energy-kcal_*` (never kJ `energy`) and converts sodium g -> mg (or salt * 400).
 */
export function parseOffProduct(barcode: string, payload: unknown): FoodItem | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as OffApiResponse;
  if (data.status === 0 || !data.product || typeof data.product !== 'object') return null;

  const product = data.product;
  const cleanBarcode = barcode.trim();
  const nutriments = (product.nutriments && typeof product.nutriments === 'object' ? product.nutriments : {}) as OffNutriments;

  const rawName = product.product_name || product.product_name_en || product.generic_name;
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'Unknown Food';
  const rawBrand = product.brands || product.brand_owner;
  const brand = typeof rawBrand === 'string' && rawBrand.trim() ? rawBrand.trim() : undefined;

  const hasSuffix = (suffix: string) => MACRO_KEYS.some((k) => parseNumeric(nutriments[`${k}_${suffix}`]) !== undefined);
  const has100g = hasSuffix('100g');
  const has100ml = hasSuffix('100ml');
  const hasServing = hasSuffix('serving');

  const isLiquid =
    (typeof product.product_quantity_unit === 'string' && product.product_quantity_unit.toLowerCase().trim() === 'ml') ||
    (typeof product.serving_quantity_unit === 'string' && product.serving_quantity_unit.toLowerCase().trim() === 'ml');

  const basis: NutritionBasis =
    isLiquid && (has100ml || has100g) ? 'per100ml' : has100g ? 'per100g' : has100ml ? 'per100ml' : hasServing ? 'perServing' : 'per100g';

  const pick = (baseKey: string, fallbackBare = false): number | undefined => {
    if (basis === 'perServing') return parseNumeric(nutriments[`${baseKey}_serving`]);
    if (basis === 'per100ml') {
      return parseNumeric(nutriments[`${baseKey}_100ml`]) ?? parseNumeric(nutriments[`${baseKey}_100g`]) ?? (fallbackBare ? parseNumeric(nutriments[baseKey]) : undefined);
    }
    return parseNumeric(nutriments[`${baseKey}_100g`]) ?? (fallbackBare ? parseNumeric(nutriments[baseKey]) : undefined);
  };

  const servingSize = basis === 'perServing' ? (parseNumeric(product.serving_quantity) ?? 1) : 100;
  const servingUnit =
    basis === 'per100ml'
      ? 'ml'
      : basis === 'perServing'
        ? (typeof product.serving_quantity_unit === 'string' && product.serving_quantity_unit.trim()) ||
          (typeof product.serving_size === 'string' && product.serving_size.trim()) ||
          'serving'
        : 'g';

  const micros: Micronutrients = {};
  const rawSodium = pick('sodium');
  const rawSalt = pick('salt');
  if (rawSodium !== undefined) micros.sodiumMg = round2(rawSodium * 1000);
  else if (rawSalt !== undefined) micros.sodiumMg = round2(rawSalt * 400);

  const assignMicro = (key: keyof Micronutrients, base: string, scale = 1, fallbackBare = false) => {
    const raw = pick(base, fallbackBare);
    if (raw !== undefined) micros[key] = round2(Math.max(0, raw) * scale);
  };
  assignMicro('sugarG', 'sugars');
  assignMicro('addedSugarG', 'added-sugars');
  assignMicro('saturatedFatG', 'saturated-fat');
  assignMicro('cholesterolMg', 'cholesterol', 1000);
  assignMicro('caffeineMg', 'caffeine', 1000);
  assignMicro('alcoholG', 'alcohol', 1, true);

  const nutrientsPerBasis: MacroNutrients = {
    calories: round2(Math.max(0, pick('energy-kcal') ?? 0)),
    protein: round2(Math.max(0, pick('proteins') ?? 0)),
    carbs: round2(Math.max(0, pick('carbohydrates') ?? 0)),
    fat: round2(Math.max(0, pick('fat') ?? 0)),
    fiber: round2(Math.max(0, pick('fiber') ?? 0)),
  };

  const region =
    Array.isArray(product.countries_tags) &&
    product.countries_tags.some((tag) => typeof tag === 'string' && tag.toLowerCase().includes('philippines'))
      ? 'PH'
      : undefined;

  const { option: offOption, servingWeightGrams } = extractOffServingOption(product, basis);
  const metricUnit = basis === 'per100ml' ? 'ml' : 'g';
  const servingOptions: FoodServingOption[] | undefined =
    offOption && (basis === 'per100g' || basis === 'per100ml')
      ? [offOption, { id: metricUnit, label: metricUnit, unit: metricUnit, grams: 1, defaultAmount: 100 }]
      : undefined;

  return {
    id: `off:${cleanBarcode}`,
    barcode: cleanBarcode,
    source: 'off',
    name,
    brand,
    ...(region ? { region } : {}),
    basis,
    servingSize,
    servingUnit,
    ...(servingWeightGrams ? { servingWeightGrams } : {}),
    ...(servingOptions ? { servingOptions } : {}),
    nutrientsPerBasis,
    micronutrientsPerBasis: micros,
    updatedAt: Date.now(),
  };
}

export async function searchOffFoods(
  query: string,
  options?: { country?: 'ph' | 'world'; signal?: AbortSignal }
): Promise<FoodItem[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const country = options?.country ?? 'world';
  const res = await fetch(`/api/off/search?query=${encodeURIComponent(trimmed)}&country=${country}`, { signal: options?.signal });
  if (!res.ok) throw new Error(`Open Food Facts search failed with status ${res.status}`);

  const data = await res.json();
  const rawProducts: unknown[] = Array.isArray(data?.products) ? data.products : [];
  const results: FoodItem[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawProducts) {
    if (!raw || typeof raw !== 'object') continue;
    const prod = raw as OffProduct & { code?: string };
    const code = typeof prod.code === 'string' ? prod.code.trim() : '';
    if (!code) continue;

    const item = parseOffProduct(code, { status: 1, product: prod });
    if (!item || item.name === 'Unknown Food') continue;

    const { calories, protein, carbs, fat } = item.nutrientsPerBasis;
    if (calories === 0 && protein === 0 && carbs === 0 && fat === 0) continue;
    if (country === 'ph' && !item.region) item.region = 'PH';
    if (!seenIds.has(item.id)) { seenIds.add(item.id); results.push(item); }
  }

  return results;
}
