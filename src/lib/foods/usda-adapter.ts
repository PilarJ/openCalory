import type { FoodItem, FoodServingOption, Micronutrients, MacroNutrients } from '@/types/nutrition';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';
import { db } from '@/lib/db/opencalory-db';

export interface UsdaNutrientEntry {
  nutrientId?: number;
  nutrientNumber?: string;
  nutrientName?: string;
  unitName?: string;
  value?: number;
  amount?: number;
  nutrient?: { id?: number; number?: string; name?: string; unitName?: string };
}

export interface UsdaFoodMeasure {
  disseminationText?: string;
  gramWeight?: number;
  measureUnitAbbreviation?: string;
  measureUnitName?: string;
}

export interface UsdaFoodPortion {
  portionDescription?: string;
  gramWeight?: number;
  amount?: number;
  modifier?: string;
  measureUnit?: { name?: string; abbreviation?: string };
}

export interface UsdaFoodPayload {
  fdcId?: number;
  id?: number;
  description?: string;
  name?: string;
  dataType?: string;
  brandOwner?: string;
  brandName?: string;
  servingSize?: number;
  servingSizeUnit?: string;
  householdServingFullText?: string;
  foodMeasures?: UsdaFoodMeasure[];
  foodPortions?: UsdaFoodPortion[];
  foodNutrients?: UsdaNutrientEntry[];
  [key: string]: unknown;
}

const MICRO_BY_ID: Record<number, keyof Micronutrients> = {
  1093: 'sodiumMg', 1092: 'potassiumMg', 1087: 'calciumMg', 1089: 'ironMg', 1090: 'magnesiumMg', 1095: 'zincMg',
  1106: 'vitaminAMcg', 1162: 'vitaminCMg', 1114: 'vitaminDMcg', 1175: 'vitaminB6Mg', 1178: 'vitaminB12Mcg',
  1177: 'folateMcg', 1235: 'addedSugarG', 1258: 'saturatedFatG', 1253: 'cholesterolMg', 1057: 'caffeineMg', 1018: 'alcoholG',
};
const MICRO_BY_NUM: Record<string, keyof Micronutrients> = {
  '307': 'sodiumMg', '306': 'potassiumMg', '301': 'calciumMg', '303': 'ironMg', '304': 'magnesiumMg', '309': 'zincMg',
  '320': 'vitaminAMcg', '401': 'vitaminCMg', '328': 'vitaminDMcg', '415': 'vitaminB6Mg', '418': 'vitaminB12Mcg',
  '417': 'folateMcg', '539': 'addedSugarG', '606': 'saturatedFatG', '601': 'cholesterolMg', '262': 'caffeineMg', '221': 'alcoholG',
};

const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;

function extractUsdaServingOptions(raw: UsdaFoodPayload): { servingWeightGrams?: number; servingOptions?: FoodServingOption[] } {
  const unitLower = (raw.servingSizeUnit || '').trim().toLowerCase();
  const baseUnit = unitLower === 'ml' ? 'ml' : 'g';
  const countable: FoodServingOption[] = [];
  const seenUnits = new Set<string>();

  const pushOption = (unit: string, perUnitGrams: number) => {
    const grams = round2(perUnitGrams);
    if (!unit || unit === 'g' || unit === 'ml' || grams <= 0 || seenUnits.has(unit)) return;
    seenUnits.add(unit);
    countable.push({ id: unit, label: `${unit} (${grams}${baseUnit})`, unit, grams, defaultAmount: 1 });
  };

  if (typeof raw.servingSize === 'number' && Number.isFinite(raw.servingSize) && raw.servingSize > 0 && (unitLower === 'g' || unitLower === 'grm' || unitLower === 'ml')) {
    const parsed = raw.householdServingFullText ? parseHouseholdServingText(raw.householdServingFullText) : null;
    if (parsed) pushOption(parsed.unit, raw.servingSize / parsed.count);
    else if (raw.dataType === 'Branded' && round2(raw.servingSize) !== 100) pushOption('serving', raw.servingSize);
  }

  for (const portion of Array.isArray(raw.foodPortions) ? raw.foodPortions : []) {
    const gw = portion?.gramWeight;
    if (typeof gw !== 'number' || !Number.isFinite(gw) || gw <= 0) continue;
    const desc = portion.portionDescription || `${portion.amount ?? 1} ${portion.measureUnit?.name || portion.modifier || portion.measureUnit?.abbreviation || ''}`;
    const parsed = parseHouseholdServingText(desc);
    if (parsed) pushOption(parsed.unit, gw / parsed.count);
  }

  for (const measure of Array.isArray(raw.foodMeasures) ? raw.foodMeasures : []) {
    const gw = measure?.gramWeight;
    if (typeof gw !== 'number' || !Number.isFinite(gw) || gw <= 0) continue;
    const parsed = parseHouseholdServingText(measure.disseminationText || measure.measureUnitName || '');
    if (parsed) pushOption(parsed.unit, gw / parsed.count);
  }

  if (countable.length === 0) return {};
  return {
    servingWeightGrams: countable[0].grams,
    servingOptions: [...countable, { id: baseUnit, label: baseUnit, unit: baseUnit, grams: 1, defaultAmount: 100 }],
  };
}

export function mapUsdaFoodToFoodItem(raw: UsdaFoodPayload, sourceOverride?: 'staple' | 'usda'): FoodItem {
  const source = sourceOverride ?? 'usda';
  let calories = 0, protein = 0, carbs = 0, fat = 0, fiber = 0;
  const micros: Micronutrients = {};

  for (const entry of Array.isArray(raw.foodNutrients) ? raw.foodNutrients : []) {
    const nutNum = (typeof entry.nutrient?.number === 'string' && entry.nutrient.number.trim()) ||
      (typeof entry.nutrientNumber === 'string' && entry.nutrientNumber.trim()) || undefined;
    const nutId = typeof entry.nutrient?.id === 'number' ? entry.nutrient.id : typeof entry.nutrientId === 'number' ? entry.nutrientId : undefined;
    const unit = entry.nutrient?.unitName || entry.unitName || '';
    if ((!nutId && !nutNum) || nutId === 1062 || nutNum === '268' || unit.toLowerCase() === 'kj') continue;

    const rawVal = typeof entry.amount === 'number' ? entry.amount : typeof entry.value === 'number' ? entry.value : 0;
    const value = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 0;

    if (nutId === 1008 || nutNum === '208') calories = value;
    else if (nutId === 1003 || nutNum === '203') protein = value;
    else if (nutId === 1004 || nutNum === '204') fat = value;
    else if (nutId === 1005 || nutNum === '205') carbs = value;
    else if (nutId === 1079 || nutNum === '291') fiber = value;
    else if (nutId === 2000 || nutId === 1063 || nutNum === '269' || nutNum === '269.3') {
      if (micros.sugarG === undefined || value > 0) micros.sugarG = round2(value);
    } else {
      const key = (nutId !== undefined ? MICRO_BY_ID[nutId] : undefined) ?? (nutNum ? MICRO_BY_NUM[nutNum] : undefined);
      if (key) micros[key] = round2(value);
    }
  }

  const nutrientsPerBasis: MacroNutrients = {
    calories: round2(calories), protein: round2(protein), carbs: round2(carbs), fat: round2(fat), fiber: round2(fiber),
  };
  const { servingWeightGrams, servingOptions } = extractUsdaServingOptions(raw);

  return {
    id: `${source}:${raw.fdcId ?? raw.id ?? 0}`,
    source,
    name: (raw.description || raw.name || 'Unknown Food').trim(),
    brand: raw.brandOwner || raw.brandName || undefined,
    basis: 'per100g',
    servingSize: 100,
    servingUnit: 'g',
    ...(servingWeightGrams ? { servingWeightGrams } : {}),
    ...(servingOptions ? { servingOptions } : {}),
    nutrientsPerBasis,
    micronutrientsPerBasis: micros,
    updatedAt: Date.now(),
  };
}

export async function searchUsdaFoods(query: string, options?: { signal?: AbortSignal; includeBranded?: boolean }): Promise<FoodItem[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  let url = `/api/usda/foods/search?query=${encodeURIComponent(trimmed)}`;
  if (options?.includeBranded) url += `&dataType=${encodeURIComponent('Foundation,SR Legacy,Survey (FNDDS),Branded')}`;
  const res = await fetch(url, { signal: options?.signal });
  if (!res.ok) throw new Error(`USDA search request failed with status ${res.status}`);
  const data = await res.json();
  return (Array.isArray(data.foods) ? (data.foods as UsdaFoodPayload[]) : []).map((f) => mapUsdaFoodToFoodItem(f, 'usda'));
}

export async function fetchAndCacheUsdaFood(fdcId: number): Promise<FoodItem> {
  const cached = await db.foodsCache.get(`usda:${fdcId}`);
  if (cached) return cached;
  const res = await fetch(`/api/usda/food/${fdcId}`);
  if (!res.ok) throw new Error(`USDA food fetch failed with status ${res.status}`);
  const item = mapUsdaFoodToFoodItem((await res.json()) as UsdaFoodPayload, 'usda');
  await db.foodsCache.put(item);
  return item;
}
