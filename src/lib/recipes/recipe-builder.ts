import { db, generateId } from '@/lib/db/opencalory-db';
import { formatPortionUnit, getServingOptionsForFood, scaleNutrition } from '@/lib/nutrition/scaling';
import { loadStaples } from '@/lib/foods/staples-search';
import type {
  CustomRecipe, CustomRecipeIngredient, FoodItem, FoodLogEntry,
  MacroNutrients, Micronutrients,
} from '@/types/nutrition';

const FALLBACK_UNIT_GRAMS: Record<string, number> = {
  g: 1, ml: 1, kg: 1000, l: 1000, oz: 28.35, lb: 453.6, tbsp: 15, tsp: 5, cup: 240, cups: 240,
};
const round1 = (n: number) => Math.round((n + Number.EPSILON) * 10) / 10;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

function scaleMicrosMap(micros: Micronutrients | undefined, factor: number): Micronutrients {
  const out: Micronutrients = {};
  if (!micros || typeof micros !== 'object') return out;
  for (const [k, v] of Object.entries(micros)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = round2(v * factor);
  }
  return out;
}

const getEffectiveTotalGrams = (recipe: CustomRecipe): number =>
  typeof recipe.cookedWeightGrams === 'number' && Number.isFinite(recipe.cookedWeightGrams) && recipe.cookedWeightGrams > 0
    ? recipe.cookedWeightGrams : Number(recipe.totalGrams) || 0;

/** Pure local calendar date offset helper (YYYY-MM-DD) without UTC drift. */
export function offsetIsoDate(isoDate: string, days: number): string {
  const parts = (isoDate || '').split('-').map(Number);
  const d = parts.length === 3 && !parts.some(isNaN)
    ? new Date(parts[0], parts[1] - 1, parts[2] + days)
    : (() => { const now = new Date(); now.setDate(now.getDate() + days); return now; })();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface RecipeTotals { totalGrams: number; macros: MacroNutrients; micros: Micronutrients; }
export interface ComputeRecipeNutritionInput {
  ingredients: CustomRecipeIngredient[]; basis?: 'per100g' | 'perServing';
  defaultServings?: number; gramWeights?: number[]; cookedWeightGrams?: number | null;
}
export interface ComputedRecipeNutrition {
  totalGrams: number; cookedWeightGrams?: number; effectiveTotalGrams: number;
  nutrientsPerBasis: MacroNutrients; micronutrientsPerBasis: Micronutrients; totals: RecipeTotals;
}
export interface SaveCustomRecipeInput extends ComputeRecipeNutritionInput { id?: string; name: string; }
export interface LogCustomRecipeParams {
  date: string; mealSlot?: string; servings?: number; grams?: number;
  amount?: number; unit?: 'serving' | 'servings' | 'g'; note?: string;
}

export function calculateRecipeTotals(ingredients: CustomRecipeIngredient[], gramWeights?: number[]): RecipeTotals {
  let totalGrams = 0, calories = 0, protein = 0, carbs = 0, fat = 0, fiber = 0;
  const micros: Micronutrients = {};
  for (let i = 0; i < (ingredients || []).length; i++) {
    const ing = ingredients[i];
    if (!ing) continue;
    const amt = Number(ing.amount) || 0;
    const weight =
      gramWeights && typeof gramWeights[i] === 'number' && Number.isFinite(gramWeights[i]) ? gramWeights[i]
      : typeof ing.gramWeight === 'number' && Number.isFinite(ing.gramWeight) ? ing.gramWeight
      : typeof ing.gramsPerUnit === 'number' && Number.isFinite(ing.gramsPerUnit) ? ing.gramsPerUnit * amt
      : typeof ing.servingSize === 'number' && ing.servingSize > 0 && (ing.unit === 'serving' || ing.unit === 'servings' || ing.unit === 'srv')
        ? ing.servingSize * amt : amt;
    totalGrams += weight;
    const snap = ing.nutritionSnapshot;
    if (snap) {
      calories += Number(snap.calories) || 0;
      protein += Number(snap.protein) || 0;
      carbs += Number(snap.carbs) || 0;
      fat += Number(snap.fat) || 0;
      fiber += Number(snap.fiber) || 0;
      if (snap.micros && typeof snap.micros === 'object') {
        for (const [k, v] of Object.entries(snap.micros)) {
          if (typeof v === 'number' && Number.isFinite(v)) micros[k] = (micros[k] || 0) + v;
        }
      }
    }
  }
  for (const k of Object.keys(micros)) micros[k] = round2(micros[k]!);
  return {
    totalGrams: Math.round(totalGrams),
    macros: { calories: Math.round(calories), protein: round1(protein), carbs: round1(carbs), fat: round1(fat), fiber: round1(fiber) },
    micros,
  };
}

export function computeRecipeNutrition(input: ComputeRecipeNutritionInput): ComputedRecipeNutrition {
  const basis = input.basis || 'perServing';
  const defaultServings = Math.max(1, Number(input.defaultServings) || 1);
  const totals = calculateRecipeTotals(input.ingredients || [], input.gramWeights);
  const cookedWeightGrams =
    typeof input.cookedWeightGrams === 'number' && Number.isFinite(input.cookedWeightGrams) && input.cookedWeightGrams > 0
      ? round2(input.cookedWeightGrams) : undefined;
  const effectiveTotalGrams = cookedWeightGrams ?? totals.totalGrams;
  const scale = basis === 'perServing' ? 1 / defaultServings : effectiveTotalGrams > 0 ? 100 / effectiveTotalGrams : 1;

  return {
    totalGrams: totals.totalGrams,
    ...(cookedWeightGrams !== undefined ? { cookedWeightGrams } : {}),
    effectiveTotalGrams,
    nutrientsPerBasis: {
      calories: Math.round(totals.macros.calories * scale),
      protein: Math.round(totals.macros.protein * scale),
      carbs: Math.round(totals.macros.carbs * scale),
      fat: Math.round(totals.macros.fat * scale),
      fiber: Math.round(totals.macros.fiber * scale),
    },
    micronutrientsPerBasis: scaleMicrosMap(totals.micros, scale),
    totals,
  };
}

export async function saveCustomRecipe(input: SaveCustomRecipeInput): Promise<CustomRecipe> {
  const basis = input.basis || 'perServing';
  const defaultServings = Math.max(1, Number(input.defaultServings) || 1);
  const computed = computeRecipeNutrition(input);
  const recipe: CustomRecipe = {
    id: input.id || generateId(),
    name: input.name.trim(),
    ingredients: input.ingredients,
    basis,
    totalGrams: computed.totalGrams,
    ...(computed.cookedWeightGrams !== undefined ? { cookedWeightGrams: computed.cookedWeightGrams } : {}),
    nutrientsPerBasis: computed.nutrientsPerBasis,
    micronutrientsPerBasis: computed.micronutrientsPerBasis,
    defaultServings,
    createdAt: Date.now(),
  };
  await db.customRecipes.put(recipe);
  return recipe;
}

export async function logCustomRecipe(recipe: CustomRecipe, params: LogCustomRecipeParams): Promise<FoodLogEntry> {
  const effectiveTotalGrams = getEffectiveTotalGrams(recipe);
  const defaultServings = Math.max(1, Number(recipe.defaultServings) || 1);
  const perServingGrams = effectiveTotalGrams > 0 ? round2(effectiveTotalGrams / defaultServings) : 100;
  const isGramsMode =
    params.unit === 'g' || (typeof params.grams === 'number' && params.grams > 0) ||
    (recipe.basis === 'per100g' && params.unit !== 'serving' && params.unit !== 'servings' && !(typeof params.servings === 'number' && params.servings > 0));

  let amount: number, unit: string;
  let scaled: { macros: MacroNutrients; micros: Micronutrients };
  if (isGramsMode) {
    amount = round2(
      typeof params.grams === 'number' && params.grams > 0 ? params.grams
      : typeof params.amount === 'number' && params.amount > 0 ? params.amount
      : effectiveTotalGrams > 0 ? Math.round(effectiveTotalGrams / defaultServings) : 100
    );
    unit = 'g';
    scaled = recipe.basis === 'per100g'
      ? scaleNutrition(recipe.nutrientsPerBasis, recipe.micronutrientsPerBasis, 'per100g', amount)
      : scaleNutrition(recipe.nutrientsPerBasis, recipe.micronutrientsPerBasis, 'perServing', perServingGrams > 0 ? amount / perServingGrams : amount / 100);
  } else {
    amount = round2(
      typeof params.servings === 'number' && params.servings > 0 ? params.servings
      : typeof params.amount === 'number' && params.amount > 0 ? params.amount : 1
    );
    unit = amount === 1 ? 'serving' : 'servings';
    scaled = recipe.basis === 'perServing'
      ? scaleNutrition(recipe.nutrientsPerBasis, recipe.micronutrientsPerBasis, 'perServing', amount)
      : scaleNutrition(recipe.nutrientsPerBasis, recipe.micronutrientsPerBasis, 'per100g', amount * perServingGrams);
  }

  const cleanNote = typeof params.note === 'string' && params.note.trim() ? params.note.trim() : undefined;
  const entry: FoodLogEntry = {
    id: generateId(), date: params.date, mealSlot: params.mealSlot ?? 'log',
    foodId: `recipe:${recipe.id}`, name: recipe.name, source: 'recipe', amount, unit,
    nutritionSnapshot: { ...scaled.macros, micros: scaled.micros }, note: cleanNote, createdAt: Date.now(),
  };
  await db.foodLogs.put(entry);
  return entry;
}

export async function copyLogsFromDate(
  sourceDate: string, targetDate: string, entryIds?: string[]
): Promise<{ count: number; insertedIds: string[] }> {
  let entries = await db.foodLogs.where('date').equals(sourceDate).toArray();
  if (Array.isArray(entryIds)) {
    const allowed = new Set(entryIds);
    entries = entries.filter((e) => allowed.has(e.id));
  }
  if (entries.length === 0) return { count: 0, insertedIds: [] };
  const now = Date.now();
  const clones: FoodLogEntry[] = [...entries]
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .map((entry, idx) => ({
      id: generateId(), date: targetDate, mealSlot: entry.mealSlot || 'log',
      foodId: entry.foodId, name: entry.name, source: entry.source, amount: entry.amount, unit: entry.unit,
      nutritionSnapshot: JSON.parse(JSON.stringify(entry.nutritionSnapshot)),
      note: entry.note, createdAt: now + idx,
    }));
  await db.transaction('rw', db.foodLogs, async () => { await db.foodLogs.bulkAdd(clones); });
  return { count: clones.length, insertedIds: clones.map((c) => c.id) };
}

export async function copyYesterdayLogs(targetDate: string): Promise<number> {
  return (await copyLogsFromDate(offsetIsoDate(targetDate, -1), targetDate)).count;
}

function resolveFoodGramsPerUnit(food: FoodItem, unit: string): number {
  const unitLower = unit.trim().toLowerCase();
  if (unitLower === 'g' || unitLower === 'ml') return 1;
  const canonical = formatPortionUnit(1, unitLower).toLowerCase();
  const matched = getServingOptionsForFood(food).find((opt) => {
    const optUnit = opt.unit.trim().toLowerCase();
    return opt.id.toLowerCase() === unitLower || optUnit === unitLower || formatPortionUnit(1, optUnit).toLowerCase() === canonical;
  });
  if (matched && matched.grams > 0) return matched.grams;
  if (typeof food.servingWeightGrams === 'number' && food.servingWeightGrams > 0) {
    const foodUnit = (food.servingUnit || '').trim().toLowerCase();
    if (!foodUnit || foodUnit === unitLower || formatPortionUnit(1, foodUnit).toLowerCase() === canonical) {
      return round2(food.servingWeightGrams / (food.servingSize > 0 ? food.servingSize : 1));
    }
    return food.servingWeightGrams;
  }
  return FALLBACK_UNIT_GRAMS[unitLower] ?? 100;
}

export function foodLogEntryToRecipeIngredient(
  entry: FoodLogEntry, resolved?: { food?: FoodItem | null; recipe?: CustomRecipe | null }
): CustomRecipeIngredient {
  const safeAmount = typeof entry.amount === 'number' && Number.isFinite(entry.amount) && entry.amount > 0 ? entry.amount : 1;
  const unit = (entry.unit || 'g').trim() || 'g';
  const unitLower = unit.toLowerCase();
  const isMetric = unitLower === 'g' || unitLower === 'ml';
  const snap = entry.nutritionSnapshot;
  const snapCalories = Number(snap?.calories) || 0, snapProtein = Number(snap?.protein) || 0;
  const snapCarbs = Number(snap?.carbs) || 0, snapFat = Number(snap?.fat) || 0, snapFiber = Number(snap?.fiber) || 0;
  const snapMicros = scaleMicrosMap(snap?.micros, 1);

  const gramsPerUnit = isMetric ? 1
    : resolved?.recipe ? (() => {
        const total = getEffectiveTotalGrams(resolved.recipe);
        const per = total > 0 ? round2(total / Math.max(1, Number(resolved.recipe.defaultServings) || 1)) : 100;
        return per > 0 ? per : 100;
      })()
    : resolved?.food ? resolveFoodGramsPerUnit(resolved.food, unit)
    : FALLBACK_UNIT_GRAMS[unitLower] ?? 100;

  const baseFactor = isMetric ? 100 / safeAmount : 1 / safeAmount;
  return {
    foodId: entry.foodId || `log:${entry.id}`, name: entry.name, amount: safeAmount, unit,
    gramWeight: round2(safeAmount * gramsPerUnit), gramsPerUnit,
    ...(isMetric ? {} : { servingSize: gramsPerUnit }),
    baseBasis: isMetric ? (unitLower === 'ml' ? 'per100ml' : 'per100g') : 'perServing',
    baseNutrients: {
      calories: round2(snapCalories * baseFactor), protein: round2(snapProtein * baseFactor),
      carbs: round2(snapCarbs * baseFactor), fat: round2(snapFat * baseFactor), fiber: round2(snapFiber * baseFactor),
    },
    baseMicros: scaleMicrosMap(snapMicros, baseFactor),
    nutritionSnapshot: { calories: snapCalories, protein: snapProtein, carbs: snapCarbs, fat: snapFat, fiber: snapFiber, micros: snapMicros },
  };
}

export async function foodLogEntriesToRecipeIngredients(entries: FoodLogEntry[]): Promise<CustomRecipeIngredient[]> {
  if (!entries || entries.length === 0) return [];
  let staplesById: Map<string, FoodItem> | null = null;
  const getStaplesMap = async () => {
    if (!staplesById) staplesById = new Map((await loadStaples().catch(() => [])).map((s) => [s.id, s]));
    return staplesById;
  };
  return Promise.all(
    entries.map(async (entry) => {
      const u = (entry.unit || '').trim().toLowerCase();
      if (!entry.foodId || entry.source === 'quick_add' || u === 'g' || u === 'ml') return foodLogEntryToRecipeIngredient(entry);
      try {
        if (entry.source === 'recipe' || entry.foodId.startsWith('recipe:')) {
          const recipe = await db.customRecipes.get(entry.foodId.startsWith('recipe:') ? entry.foodId.slice(7) : entry.foodId);
          if (recipe) return foodLogEntryToRecipeIngredient(entry, { recipe });
        }
        const cached = await db.foodsCache.get(entry.foodId);
        if (cached) return foodLogEntryToRecipeIngredient(entry, { food: cached });
        return foodLogEntryToRecipeIngredient(entry, { food: (await getStaplesMap()).get(entry.foodId) ?? null });
      } catch {
        return foodLogEntryToRecipeIngredient(entry);
      }
    })
  );
}
