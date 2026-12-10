import { db } from '@/lib/db/opencalory-db';
import { formatPortionUnit } from '@/lib/nutrition/scaling';
import type {
  CustomRecipe, FoodItem, FoodLogEntry, FoodServingOption,
  Micronutrients, NutritionBasis, PinnedFood,
} from '@/types/nutrition';

export type SearchableEntry =
  | { kind: 'food'; food: FoodItem; lastAmount?: number; lastUnit?: string }
  | { kind: 'recipe'; recipe: CustomRecipe; lastAmount?: number; lastUnit?: string };

const VALID_FOOD_SOURCES = new Set<FoodItem['source']>([
  'staple', 'usda', 'off', 'catalog', 'fatsecret', 'edamam', 'nutritionix', 'custom_barcode', 'custom_food',
]);
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

function scaleMicros(micros: Micronutrients | undefined, factor: number): Micronutrients {
  const out: Micronutrients = {};
  if (!micros || typeof micros !== 'object') return out;
  for (const [k, v] of Object.entries(micros)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = round2(v * factor);
  }
  return out;
}

function synthesizeFoodFromLog(log: FoodLogEntry): FoodItem {
  const safeAmount = typeof log.amount === 'number' && Number.isFinite(log.amount) && log.amount > 0 ? log.amount : 100;
  const rawUnit = (log.unit || 'g').trim() || 'g';
  const unitLower = rawUnit.toLowerCase();
  const isMetric = unitLower === 'g' || unitLower === 'ml';
  const basis: NutritionBasis = isMetric ? (unitLower === 'ml' ? 'per100ml' : 'per100g') : 'perServing';
  const factor = isMetric ? 100 / safeAmount : 1 / safeAmount;
  const snap = log.nutritionSnapshot;
  return {
    id: log.foodId || `log:${log.id}`,
    source: VALID_FOOD_SOURCES.has(log.source as FoodItem['source']) ? (log.source as FoodItem['source']) : 'custom_food',
    name: log.name,
    basis,
    servingSize: isMetric ? 100 : 1,
    servingUnit: isMetric ? unitLower : formatPortionUnit(1, rawUnit),
    nutrientsPerBasis: {
      calories: Math.round((Number(snap?.calories) || 0) * factor),
      protein: round2((Number(snap?.protein) || 0) * factor),
      carbs: round2((Number(snap?.carbs) || 0) * factor),
      fat: round2((Number(snap?.fat) || 0) * factor),
      fiber: round2((Number(snap?.fiber) || 0) * factor),
    },
    micronutrientsPerBasis: scaleMicros(snap?.micros, factor),
    updatedAt: log.createdAt || Date.now(),
  };
}

function buildNameMap<T extends { name?: string }>(map: Map<string, T>): Map<string, T> {
  const out = new Map<string, T>();
  for (const item of map.values()) {
    const key = (item.name || '').trim().toLowerCase();
    if (key && !out.has(key)) out.set(key, item);
  }
  return out;
}

function resolveLogToEntry(
  log: FoodLogEntry,
  foodsById: Map<string, FoodItem>,
  recipesById: Map<string, CustomRecipe>,
  foodsByName: Map<string, FoodItem>,
  recipesByName: Map<string, CustomRecipe>,
  legacyAliasMap?: Map<string, string>
): { key: string; entry: SearchableEntry } | null {
  if (!log?.name) return null;
  const rawId = (log.foodId || '').trim();
  const nameKey = log.name.trim().toLowerCase();

  if (log.source === 'recipe' || rawId.startsWith('recipe:')) {
    const recipeId = rawId.startsWith('recipe:') ? rawId.slice(7) : rawId;
    const recipe = recipesById.get(recipeId) ?? recipesById.get(rawId) ?? recipesByName.get(nameKey);
    return recipe ? { key: `recipe:${recipe.id}`, entry: { kind: 'recipe', recipe, lastAmount: log.amount, lastUnit: log.unit } } : null;
  }

  const canonicalId = (rawId && legacyAliasMap?.get(rawId)) || rawId;
  const food =
    (canonicalId ? foodsById.get(canonicalId) : undefined) ??
    (rawId ? foodsById.get(rawId) : undefined) ??
    foodsByName.get(nameKey) ??
    synthesizeFoodFromLog(log);
  return { key: `food:${food.id}`, entry: { kind: 'food', food, lastAmount: log.amount, lastUnit: log.unit } };
}

export function computeRecentEntries(
  logs: FoodLogEntry[], foodsById: Map<string, FoodItem>, recipesById: Map<string, CustomRecipe>,
  limit = 25, legacyAliasMap?: Map<string, string>
): SearchableEntry[] {
  if (!Array.isArray(logs) || logs.length === 0 || limit <= 0) return [];
  const foodsByName = buildNameMap(foodsById);
  const recipesByName = buildNameMap(recipesById);
  const sorted = [...logs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const seen = new Set<string>();
  const results: SearchableEntry[] = [];
  for (const log of sorted) {
    const resolved = resolveLogToEntry(log, foodsById, recipesById, foodsByName, recipesByName, legacyAliasMap);
    if (!resolved || seen.has(resolved.key)) continue;
    seen.add(resolved.key);
    results.push(resolved.entry);
    if (results.length >= limit) break;
  }
  return results;
}

function parseIsoDateMs(isoDate: string | undefined): number | null {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const parts = isoDate.split('-').map(Number);
  return parts.length === 3 && !parts.some(isNaN) ? Date.UTC(parts[0], parts[1] - 1, parts[2]) : null;
}

export function computeFrequentEntries(
  logs: FoodLogEntry[], foodsById: Map<string, FoodItem>, recipesById: Map<string, CustomRecipe>,
  windowDays = 60, limit = 25, legacyAliasMap?: Map<string, string>
): SearchableEntry[] {
  if (!Array.isArray(logs) || logs.length === 0 || limit <= 0) return [];
  const windowMs = Math.max(1, windowDays) * 86_400_000;
  let maxCreatedAt = 0;
  let maxDateMs = 0;
  for (const l of logs) {
    if (typeof l.createdAt === 'number' && l.createdAt > maxCreatedAt) maxCreatedAt = l.createdAt;
    const dMs = parseIsoDateMs(l.date);
    if (dMs !== null && dMs > maxDateMs) maxDateMs = dMs;
  }
  const createdCutoff = Math.max(Date.now(), maxCreatedAt) - windowMs;
  const dateCutoff = maxDateMs > 0 ? maxDateMs - windowMs : 0;

  const foodsByName = buildNameMap(foodsById);
  const recipesByName = buildNameMap(recipesById);
  const sorted = [...logs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const groups = new Map<string, { count: number; latestCreatedAt: number; entry: SearchableEntry }>();

  for (const log of sorted) {
    const createdAt = log.createdAt ?? 0;
    if (createdAt >= 1_000_000_000_000 && createdAt < createdCutoff) continue;
    const dMs = parseIsoDateMs(log.date);
    if (dMs !== null && dateCutoff > 0 && dMs < dateCutoff) continue;
    const resolved = resolveLogToEntry(log, foodsById, recipesById, foodsByName, recipesByName, legacyAliasMap);
    if (!resolved) continue;
    const existing = groups.get(resolved.key);
    if (existing) existing.count += 1;
    else groups.set(resolved.key, { count: 1, latestCreatedAt: createdAt, entry: resolved.entry });
  }

  return Array.from(groups.values())
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : b.latestCreatedAt - a.latestCreatedAt))
    .slice(0, limit)
    .map((g) => g.entry);
}

export function computePinnedEntries(
  pins: PinnedFood[], foodsById: Map<string, FoodItem>, recipesById: Map<string, CustomRecipe>,
  logs: FoodLogEntry[] = [], legacyAliasMap?: Map<string, string>
): SearchableEntry[] {
  if (!Array.isArray(pins) || pins.length === 0) return [];
  const lastPortion = new Map<string, { lastAmount: number; lastUnit: string }>();
  if (logs.length > 0) {
    for (const r of computeRecentEntries(logs, foodsById, recipesById, 200, legacyAliasMap)) {
      if (r.lastAmount !== undefined && r.lastUnit !== undefined) {
        lastPortion.set(r.kind === 'food' ? `food:${r.food.id}` : `recipe:${r.recipe.id}`, { lastAmount: r.lastAmount, lastUnit: r.lastUnit });
      }
    }
  }
  const seen = new Set<string>();
  const results: SearchableEntry[] = [];
  for (const pin of [...pins].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))) {
    if (pin.kind === 'recipe') {
      const cleanId = pin.refId.startsWith('recipe:') ? pin.refId.slice(7) : pin.refId;
      const recipe = recipesById.get(cleanId) ?? recipesById.get(pin.refId);
      const key = recipe ? `recipe:${recipe.id}` : '';
      if (!recipe || seen.has(key)) continue;
      seen.add(key);
      results.push({ kind: 'recipe', recipe, ...(lastPortion.get(key) ?? {}) });
    } else {
      const food = foodsById.get(legacyAliasMap?.get(pin.refId) ?? pin.refId) ?? foodsById.get(pin.refId);
      const key = food ? `food:${food.id}` : '';
      if (!food || seen.has(key)) continue;
      seen.add(key);
      results.push({ kind: 'food', food, ...(lastPortion.get(key) ?? {}) });
    }
  }
  return results;
}

export async function togglePinEntry(kind: 'food' | 'recipe', refId: string): Promise<boolean> {
  const cleanRefId = kind === 'recipe' && refId.startsWith('recipe:') ? refId.slice(7) : refId;
  const id = `${kind}:${cleanRefId}`;
  if (await db.pinnedFoods.get(id)) {
    await db.pinnedFoods.delete(id);
    return false;
  }
  await db.pinnedFoods.put({ id, kind, refId: cleanRefId, pinnedAt: Date.now() });
  return true;
}

export function searchCustomRecipes(recipes: CustomRecipe[], query: string, limit = 20): CustomRecipe[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed || !Array.isArray(recipes) || recipes.length === 0) return [];
  const tokens = trimmed.replace(/['’.,()-]/g, ' ').split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ recipe: CustomRecipe; score: number }> = [];
  for (const recipe of recipes) {
    const nameLower = (recipe.name || '').toLowerCase();
    const ingText = (recipe.ingredients || []).map((i) => (i.name || '').toLowerCase()).join(' ');
    const combined = `${nameLower} ${ingText}`;
    let score = nameLower === trimmed ? 1000 : nameLower.startsWith(trimmed) ? 800 : nameLower.includes(trimmed) ? 600 : 0;
    let allMatched = true;
    for (const token of tokens) {
      if (nameLower.includes(token)) score += 150;
      else if (ingText.includes(token)) score += 75;
      else if (combined.includes(token)) score += 40;
      else { allMatched = false; break; }
    }
    if (allMatched && score > 0) scored.push({ recipe, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.recipe);
}

export function recipeToFoodItem(recipe: CustomRecipe): FoodItem {
  const effectiveTotalGrams =
    typeof recipe.cookedWeightGrams === 'number' && recipe.cookedWeightGrams > 0
      ? recipe.cookedWeightGrams : Number(recipe.totalGrams) || 0;
  const perServingGrams = effectiveTotalGrams > 0 ? round2(effectiveTotalGrams / Math.max(1, Number(recipe.defaultServings) || 1)) : 0;
  const servingOptions: FoodServingOption[] = [];
  if (recipe.basis === 'perServing' || perServingGrams > 0) {
    servingOptions.push({
      id: 'serving', label: perServingGrams > 0 ? `serving (${perServingGrams}g)` : 'serving',
      unit: 'serving', grams: perServingGrams, defaultAmount: 1,
    });
  }
  if (recipe.basis !== 'perServing' || perServingGrams > 0) {
    servingOptions.push({
      id: 'g', label: 'g', unit: 'g', grams: 1,
      defaultAmount: perServingGrams > 0 ? Math.round(perServingGrams) : 100,
    });
  }
  return {
    id: `recipe:${recipe.id}`, source: 'custom_food', name: recipe.name, basis: recipe.basis,
    servingSize: recipe.basis === 'perServing' ? 1 : 100,
    servingUnit: recipe.basis === 'perServing' ? 'serving' : 'g',
    servingWeightGrams: perServingGrams > 0 ? perServingGrams : undefined,
    servingOptions, nutrientsPerBasis: recipe.nutrientsPerBasis,
    micronutrientsPerBasis: recipe.micronutrientsPerBasis || {}, updatedAt: recipe.createdAt,
  };
}
