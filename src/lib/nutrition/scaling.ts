import type {
  FoodItem,
  FoodServingOption,
  MacroNutrients,
  Micronutrients,
  NutritionBasis,
} from '@/types/nutrition';

const INVARIANT_UNITS = new Set(['g', 'ml', 'oz', 'fl oz', 'tbsp', 'tsp']);

// [canonicalSingular, plural, ...extraAliases]
const COUNTABLE_UNITS: ReadonlyArray<readonly [string, string, ...string[]]> = [
  ['pc', 'pcs', 'sandwich', 'sandwiches', 'burger', 'burgers', 'muffin', 'muffins', 'egg', 'eggs', 'donut', 'donuts', 'pie', 'pies', 'bun', 'buns', 'roll', 'rolls', 'cookie', 'cookies', 'cracker', 'crackers', 'taco', 'tacos', 'item', 'items', 'each'],
  ['piece', 'pieces'],
  ['slice', 'slices'],
  ['cup', 'cups'],
  ['pack', 'packs', 'packet', 'packets', 'pkg'],
  ['sachet', 'sachets', 'pouch'],
  ['serving', 'servings', 'srv'],
  ['stick', 'sticks'],
  ['bottle', 'bottles', 'btl'],
  ['can', 'cans'],
  ['bowl', 'bowls'],
  ['scoop', 'scoops'],
  ['bar', 'bars'],
  ['order', 'orders'],
  ['fillet', 'fillets'],
  ['breast', 'breasts'],
  ['thigh', 'thighs'],
  ['link', 'links'],
  ['patty', 'patties'],
  ['clove', 'cloves'],
  ['stalk', 'stalks'],
  ['leaf', 'leaves'],
  ['bunch', 'bunches'],
  ['head', 'heads'],
  ['strip', 'strips'],
  ['wedge', 'wedges'],
  ['sheet', 'sheets'],
  ['container', 'containers'],
  ['jar', 'jars'],
  ['box', 'boxes'],
  ['bag', 'bags'],
  ['tub', 'tubs'],
  ['mug', 'mugs'],
  ['glass', 'glasses'],
  ['small', 'small', 'sm'],
  ['medium', 'medium', 'med'],
  ['large', 'large', 'lg', 'lrg'],
  ['extra large', 'extra large', 'x-large', 'xlarge', 'xl', 'jumbo'],
];

const EXTRA_HOUSEHOLD_ALIASES: ReadonlyArray<readonly [string, ...string[]]> = [
  ['tbsp', 'tablespoon', 'tablespoons'],
  ['tsp', 'teaspoon', 'teaspoons'],
  ['oz', 'ounce', 'ounces'],
  ['fl oz', 'fl. oz', 'fl. oz.', 'floz', 'fluid ounce', 'fluid ounces'],
];

const COUNTABLE_UNIT_FORMS: Record<string, readonly [string, string]> = {};
const HOUSEHOLD_UNIT_ALIASES: Record<string, string> = {};

for (const [singular, plural, ...aliases] of COUNTABLE_UNITS) {
  const pair: readonly [string, string] = [singular, plural];
  COUNTABLE_UNIT_FORMS[singular] = pair;
  COUNTABLE_UNIT_FORMS[plural] = pair;
  HOUSEHOLD_UNIT_ALIASES[singular] = singular;
  HOUSEHOLD_UNIT_ALIASES[plural] = singular;
  for (const alias of aliases) HOUSEHOLD_UNIT_ALIASES[alias] = singular;
}
for (const [canonical, ...aliases] of EXTRA_HOUSEHOLD_ALIASES) {
  HOUSEHOLD_UNIT_ALIASES[canonical] = canonical;
  for (const alias of aliases) HOUSEHOLD_UNIT_ALIASES[alias] = canonical;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const posFinite = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;

/** Formats a portion unit with singular/plural agreement (e.g., 1 pc vs 2 pcs). */
export function formatPortionUnit(amount: number, unit: string): string {
  const trimmed = (unit || '').trim() || 'g';
  const lower = trimmed.toLowerCase();
  if (INVARIANT_UNITS.has(lower)) return lower;
  const pair = COUNTABLE_UNIT_FORMS[lower];
  return pair ? (amount > 0 && amount <= 1 ? pair[0] : pair[1]) : trimmed;
}

function parseLeadingCount(raw: string): { count: number; rest: string } | null {
  const mixed = raw.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)\s+(.+)$/);
  if (mixed) {
    const den = Number(mixed[3]);
    if (den > 0) return { count: Number(mixed[1]) + Number(mixed[2]) / den, rest: mixed[4].trim() };
  }
  const frac = raw.match(/^(\d+)\s*\/\s*(\d+)\s+(.+)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (num > 0 && den > 0) return { count: num / den, rest: frac[3].trim() };
  }
  const num = raw.match(/^(\d+(?:\.\d+)?)\s*(.+)$/);
  if (num) {
    const count = Number(num[1]);
    if (Number.isFinite(count) && count > 0) return { count, rest: num[2].trim() };
  }
  return null;
}

function lookupHouseholdUnit(text: string): string | null {
  const tokens = text.toLowerCase().replace(/[^a-z.\-\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.length >= 2) {
    const two = `${tokens[0]} ${tokens[1]}`;
    const hit = HOUSEHOLD_UNIT_ALIASES[two] ?? HOUSEHOLD_UNIT_ALIASES[two.replace(/\./g, '')];
    if (hit) return hit;
  }
  return HOUSEHOLD_UNIT_ALIASES[tokens[0]] ?? HOUSEHOLD_UNIT_ALIASES[tokens[0].replace(/\./g, '')] ?? null;
}

/** Parses a household serving string into a positive count and canonical unit, or null. */
export function parseHouseholdServingText(text: string): { count: number; unit: string } | null {
  if (typeof text !== 'string') return null;
  const cleaned = text
    .replace(/\([^)]*\)/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*(g|gr|grams|ml|kg|l)\b/gi, ' ')
    .split(',')[0]
    .trim();
  if (!cleaned) return null;

  const leading = parseLeadingCount(cleaned);
  if (leading) {
    const mapped = lookupHouseholdUnit(leading.rest);
    return mapped ? { count: leading.count, unit: mapped } : null;
  }
  const mappedSingle = lookupHouseholdUnit(cleaned);
  return mappedSingle ? { count: 1, unit: mappedSingle } : null;
}

/** Returns serving unit options for a FoodItem, always ensuring metric conversion when possible. */
export function getServingOptionsForFood(food: FoodItem): FoodServingOption[] {
  const baseUnit = food.basis === 'per100ml' || food.servingUnit === 'ml' ? 'ml' : 'g';

  if (Array.isArray(food.servingOptions) && food.servingOptions.length > 0) {
    const deduped: FoodServingOption[] = [];
    const seen = new Set<string>();
    for (const opt of food.servingOptions) {
      if (!opt || !opt.unit || seen.has(opt.id)) continue;
      seen.add(opt.id);
      deduped.push({ ...opt });
    }
    const hasMetric = deduped.some((o) => o.unit === 'g' || o.unit === 'ml');
    const canConvert =
      food.basis === 'per100g' ||
      food.basis === 'per100ml' ||
      posFinite(food.servingWeightGrams) > 0;
    if (!hasMetric && canConvert && !seen.has(baseUnit)) {
      deduped.push({ id: baseUnit, label: baseUnit, unit: baseUnit, grams: 1, defaultAmount: 100 });
    }
    return deduped;
  }

  if (food.basis === 'perServing') {
    const unit = (food.servingUnit || 'serving').trim() || 'serving';
    const weight = posFinite(food.servingWeightGrams);
    const options: FoodServingOption[] = [
      {
        id: unit,
        label: weight > 0 ? `${unit} (${weight}g)` : unit,
        unit,
        grams: weight,
        defaultAmount: food.servingSize > 0 ? food.servingSize : 1,
      },
    ];
    if (weight > 0 && unit !== 'g' && unit !== 'ml') {
      options.push({ id: 'g', label: 'g', unit: 'g', grams: 1, defaultAmount: 100 });
    }
    return options;
  }

  return [
    {
      id: baseUnit,
      label: baseUnit,
      unit: baseUnit,
      grams: 1,
      defaultAmount: food.servingSize > 0 ? food.servingSize : 100,
    },
  ];
}

function resolveOptionGrams(option: FoodServingOption): number {
  const u = (option.unit || '').trim().toLowerCase();
  if (u === 'g' || u === 'ml') return 1;
  const g = posFinite(option.grams);
  if (g > 0) return g;
  return u === 'oz' ? 28.35 : u === 'fl oz' ? 29.57 : 0;
}

/** Scales food nutrients based on the selected FoodServingOption and entered amount. */
export function scaleFoodByOption(
  food: FoodItem,
  amount: number,
  option?: FoodServingOption
): { macros: MacroNutrients; micros: Micronutrients; effectiveGrams?: number } {
  const safeAmount = posFinite(amount);
  const baseServingSize = food.servingSize > 0 ? food.servingSize : 1;

  if (!option) {
    const res = scaleNutrition(food.nutrientsPerBasis, food.micronutrientsPerBasis, food.basis, safeAmount, food.servingSize);
    const effectiveGrams =
      food.basis === 'perServing'
        ? posFinite(food.servingWeightGrams) > 0
          ? round2((safeAmount / baseServingSize) * food.servingWeightGrams!)
          : undefined
        : safeAmount;
    return { ...res, effectiveGrams };
  }

  const resolvedGrams = resolveOptionGrams(option);
  const isMetric = option.unit === 'g' || option.unit === 'ml';

  if (food.basis === 'per100g' || food.basis === 'per100ml') {
    const gramsPerUnit = isMetric ? 1 : resolvedGrams > 0 ? resolvedGrams : 100;
    const effectiveGrams = round2(safeAmount * gramsPerUnit);
    return {
      ...scaleNutrition(food.nutrientsPerBasis, food.micronutrientsPerBasis, food.basis, effectiveGrams, 100),
      effectiveGrams,
    };
  }

  const baseWeightGrams =
    posFinite(food.servingWeightGrams) ||
    food.servingOptions?.find((o) => o.unit === food.servingUnit && o.grams > 0)?.grams ||
    0;

  if (isMetric && baseWeightGrams > 0) {
    return {
      ...scaleNutrition(food.nutrientsPerBasis, food.micronutrientsPerBasis, 'perServing', safeAmount / baseWeightGrams, baseServingSize),
      effectiveGrams: safeAmount,
    };
  }
  if (resolvedGrams > 0 && baseWeightGrams > 0 && option.unit !== food.servingUnit) {
    const effectiveGrams = round2(safeAmount * resolvedGrams);
    return {
      ...scaleNutrition(food.nutrientsPerBasis, food.micronutrientsPerBasis, 'perServing', effectiveGrams / baseWeightGrams, baseServingSize),
      effectiveGrams,
    };
  }

  const servingMultiplier = safeAmount / baseServingSize;
  const unitGrams = resolvedGrams > 0 ? resolvedGrams : baseWeightGrams;
  return {
    ...scaleNutrition(food.nutrientsPerBasis, food.micronutrientsPerBasis, 'perServing', servingMultiplier, baseServingSize),
    effectiveGrams: unitGrams > 0 ? round2(servingMultiplier * unitGrams) : undefined,
  };
}

/** Calculates total calories from macronutrients using Atwater factors (4-4-9). */
export function computeMacroCalories(proteinG: number, carbsG: number, fatG: number): number {
  return round2(4 * posFinite(proteinG) + 4 * posFinite(carbsG) + 9 * posFinite(fatG));
}

/** Pure helper scaling macronutrients and micronutrients by basis and amount. */
export function scaleNutrition(
  nutrientsPerBasis: MacroNutrients,
  microsPerBasis: Micronutrients,
  basis: NutritionBasis,
  amount: number,
  servingSize?: number
): { macros: MacroNutrients; micros: Micronutrients } {
  void servingSize;
  const safeAmount = posFinite(amount);
  const factor = basis === 'perServing' ? safeAmount : safeAmount / 100;
  const scale = (val: number | undefined): number => {
    const v = posFinite(val);
    return v > 0 && factor > 0 ? round2(v * factor) : 0;
  };

  const macros: MacroNutrients = {
    calories: scale(nutrientsPerBasis?.calories),
    protein: scale(nutrientsPerBasis?.protein),
    carbs: scale(nutrientsPerBasis?.carbs),
    fat: scale(nutrientsPerBasis?.fat),
    fiber: scale(nutrientsPerBasis?.fiber),
  };

  const micros: Micronutrients = {};
  if (microsPerBasis && typeof microsPerBasis === 'object') {
    for (const [key, value] of Object.entries(microsPerBasis)) {
      if (typeof value === 'number') micros[key] = scale(value);
    }
  }
  return { macros, micros };
}
