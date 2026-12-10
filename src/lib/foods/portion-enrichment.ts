import type { FoodServingOption, NutritionBasis } from '@/types/nutrition';
import type { UsdaFoodPayload, UsdaFoodPortion } from '@/lib/foods/usda-adapter';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';

const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;
const PLACEHOLDER_UNIT_NAMES = new Set(['', 'undetermined', 'none', 'racc', 'quantity not specified', 'n/a']);
const SUPPORTED_PORTION_UNITS = new Set([
  'small', 'medium', 'large', 'extra large', 'cup', 'tbsp', 'tsp', 'bowl', 'pc', 'piece', 'slice',
  'fillet', 'breast', 'thigh', 'link', 'patty', 'scoop', 'pack', 'sachet', 'can', 'bottle', 'serving',
  'stick', 'bar', 'order', 'clove', 'stalk', 'leaf', 'bunch', 'head', 'strip', 'wedge', 'sheet',
  'container', 'jar', 'box', 'bag', 'tub', 'mug', 'glass',
]);

const isPlaceholder = (text?: string): boolean => {
  const n = (text || '').trim().toLowerCase();
  return !n || PLACEHOLDER_UNIT_NAMES.has(n);
};

const buildOption = (unit: string, grams: number, baseUnit: 'g' | 'ml', defaultAmount = 1): FoodServingOption => {
  const g = round2(grams);
  return { id: unit, label: `${unit} (${g}${baseUnit})`, unit, grams: g, defaultAmount };
};

function parsePortionCandidate(portion: UsdaFoodPortion): { count: number; unit: string } | null {
  const amount = typeof portion.amount === 'number' && Number.isFinite(portion.amount) && portion.amount > 0 ? portion.amount : 1;
  const candidates: string[] = [];
  if (!isPlaceholder(portion.portionDescription)) candidates.push(portion.portionDescription!.trim());
  if (!isPlaceholder(portion.measureUnit?.name)) candidates.push(`${amount} ${portion.measureUnit!.name!.trim()}`);
  if (!isPlaceholder(portion.modifier)) candidates.push(`${amount} ${portion.modifier!.trim()}`);
  if (!isPlaceholder(portion.measureUnit?.abbreviation)) candidates.push(`${amount} ${portion.measureUnit!.abbreviation!.trim()}`);

  for (const text of candidates) {
    const parsed = parseHouseholdServingText(text);
    if (parsed && SUPPORTED_PORTION_UNITS.has(parsed.unit)) return parsed;
  }
  return null;
}

/** Extracts valid household, volume, countable, and size-qualifier portions from USDA FDC payloads. */
export function extractUsdaPortions(raw: UsdaFoodPayload): FoodServingOption[] {
  const unitLower = (raw.servingSizeUnit || '').trim().toLowerCase();
  const baseUnit: 'g' | 'ml' = unitLower === 'ml' ? 'ml' : 'g';
  const options: FoodServingOption[] = [];
  const seenIds = new Set<string>();
  const seenWeights = new Set<string>();

  const pushPortion = (unit: string, perUnitGrams: number) => {
    if (!unit || unit === 'g' || unit === 'ml' || !SUPPORTED_PORTION_UNITS.has(unit) || !Number.isFinite(perUnitGrams) || perUnitGrams <= 0) return;
    const g = round2(perUnitGrams);
    const key = `${unit}:${g}`;
    if (g <= 0 || seenIds.has(unit) || seenWeights.has(key)) return;
    seenIds.add(unit);
    seenWeights.add(key);
    options.push(buildOption(unit, g, baseUnit, 1));
  };

  if (typeof raw.servingSize === 'number' && Number.isFinite(raw.servingSize) && raw.servingSize > 0 && (unitLower === 'g' || unitLower === 'grm' || unitLower === 'ml')) {
    const parsed = raw.householdServingFullText ? parseHouseholdServingText(raw.householdServingFullText) : null;
    if (parsed && SUPPORTED_PORTION_UNITS.has(parsed.unit)) pushPortion(parsed.unit, raw.servingSize / parsed.count);
    else if (raw.dataType === 'Branded' && round2(raw.servingSize) !== 100) pushPortion('serving', raw.servingSize);
  }
  for (const portion of Array.isArray(raw.foodPortions) ? raw.foodPortions : []) {
    if (typeof portion?.gramWeight === 'number' && Number.isFinite(portion.gramWeight) && portion.gramWeight > 0) {
      const parsed = parsePortionCandidate(portion);
      if (parsed) pushPortion(parsed.unit, portion.gramWeight / parsed.count);
    }
  }
  for (const measure of Array.isArray(raw.foodMeasures) ? raw.foodMeasures : []) {
    if (typeof measure?.gramWeight === 'number' && Number.isFinite(measure.gramWeight) && measure.gramWeight > 0) {
      for (const text of [measure.disseminationText, measure.measureUnitName]) {
        if (isPlaceholder(text)) continue;
        const parsed = parseHouseholdServingText(text!);
        if (parsed && SUPPORTED_PORTION_UNITS.has(parsed.unit)) { pushPortion(parsed.unit, measure.gramWeight / parsed.count); break; }
      }
    }
  }
  return options;
}

type FallbackRule = readonly [RegExp, (u: 'g' | 'ml') => FoodServingOption[], RegExp?];
const FALLBACK_PORTION_RULES: ReadonlyArray<FallbackRule> = [
  [/\begg\s*white(s)?\b/i, (u) => [buildOption('large', 33, u), buildOption('cup', 243, u)]],
  [/\begg\s*yolk(s)?\b/i, (u) => [buildOption('large', 17, u)]],
  [/\begg(s)?\b/i, (u) => [buildOption('large', 50, u), buildOption('medium', 44, u), buildOption('pc', 50, u)], /\b(noodle|eggplant|roll|tart|pie|salad|sandwich|mcmuffin|powder|substitute)\b/i],
  [/\brice\b.*\b(dry|uncooked|raw)\b|\b(dry|uncooked|raw)\b.*\brice\b/i, (u) => [buildOption('cup', 185, u)], /\b(cake|cracker|noodle|milk|vinegar|syrup|bran|flour|paper|wine)\b/i],
  [/\brice\b/i, (u) => [buildOption('cup', 158, u), buildOption('bowl', 200, u)], /\b(cake|cracker|noodle|milk|vinegar|syrup|bran|flour|paper|wine|dry|uncooked|raw)\b/i],
  [/\boat(s|meal)?\b.*\b(cooked|prepared)\b|\b(cooked|prepared)\b.*\boat(s|meal)?\b/i, (u) => [buildOption('cup', 234, u), buildOption('bowl', 250, u)]],
  [/\boat(s|meal)?\b/i, (u) => [buildOption('cup', 80, u), buildOption('tbsp', 5, u)], /\b(milk|bread|cookie|bar|bran)\b/i],
  [/\b(peanut|almond|cashew|sunflower|nut)\s+butter\b/i, (u) => [buildOption('tbsp', 16, u), buildOption('tsp', 5.3, u)]],
  [/\boil\b/i, (u) => (u === 'ml' ? [buildOption('tbsp', 15, 'ml'), buildOption('tsp', 5, 'ml')] : [buildOption('tbsp', 14, 'g'), buildOption('tsp', 4.7, 'g')]), /\b(boiled|broiled|fish|tuna|sardine|packed in oil|in oil)\b/i],
  [/\b(butter|margarine|ghee)\b/i, (u) => [buildOption('tbsp', 14, u), buildOption('tsp', 4.7, u)], /\b(buttermilk|butterscotch|cookie|croissant|chicken|squash)\b/i],
  [/\b(honey|syrup)\b/i, (u) => [buildOption('tbsp', 21, u), buildOption('tsp', 7, u)], /\b(honeydew|cereal|granola|mustard)\b/i],
  [/\b(sauce|dressing|ketchup|mayo|mayonnaise|mustard|vinegar|salsa|pesto|gravy)\b/i, (u) => (u === 'ml' ? [buildOption('tbsp', 15, 'ml'), buildOption('tsp', 5, 'ml')] : [buildOption('tbsp', 15, 'g'), buildOption('tsp', 5, 'g')])],
  [/\bapple(s)?\b/i, (u) => [buildOption('medium', 182, u), buildOption('large', 223, u), buildOption('small', 149, u)], /\b(juice|cider|sauce|pie|vinegar|butter|pineapple)\b/i],
  [/\bbanana(s)?\b/i, (u) => [buildOption('medium', 118, u), buildOption('large', 136, u), buildOption('small', 101, u)], /\b(bread|chip|chips|pudding|cake|smoothie|milk|powder)\b/i],
  [/\borange(s)?\b/i, (u) => [buildOption('medium', 131, u), buildOption('large', 184, u)], /\b(juice|soda|marmalade|chicken|peel|zest)\b/i],
  [/\bmango(es)?\b/i, (u) => [buildOption('medium', 207, u), buildOption('cup', 165, u)], /\b(juice|shake|smoothie|dried|jam)\b/i],
  [/\bavocado(s)?\b/i, (u) => [buildOption('medium', 150, u), buildOption('pc', 150, u)], /\boil\b/i],
  [/\b(strawberr|blueberr|raspberr|blackberr|grape)(y|ies|s)?\b/i, (u) => [buildOption('cup', 150, u)], /\b(jam|jelly|juice|yogurt|syrup)\b/i],
  [/\b(sweet potato|potato)(es)?\b/i, (u) => [buildOption('medium', 150, u), buildOption('large', 213, u)], /\b(chip|chips|fries|salad|soup|starch|flour|mashed)\b/i],
  [/\btomato(es)?\b/i, (u) => [buildOption('medium', 123, u), buildOption('slice', 20, u)], /\b(sauce|paste|soup|juice|ketchup|puree)\b/i],
  [/\bonion(s)?\b/i, (u) => [buildOption('medium', 110, u), buildOption('cup', 160, u)], /\b(powder|ring|rings|soup|dip)\b/i],
  [/\bcarrot(s)?\b/i, (u) => [buildOption('medium', 61, u), buildOption('cup', 128, u)], /\b(cake|juice|soup)\b/i],
  [/\b(spinach|lettuce|arugula|kale)\b/i, (u) => [buildOption('cup', 30, u)]],
  [/\b(broccoli|cauliflower|cabbage|green bean|asparagus|zucchini|cucumber)\b/i, (u) => [buildOption('cup', 90, u)]],
  [/\bgarlic\b/i, (u) => [buildOption('clove', 3, u)], /\b(bread|powder|salt|sauce|butter)\b/i],
  [/\b(bread|toast)\b/i, (u) => [buildOption('slice', 28, u)], /\b(crumb|crumbs|pudding|stick|sticks|gingerbread)\b/i],
  [/\b(tortilla|wrap|pita)\b/i, (u) => [buildOption('pc', 45, u)], /\bchip(s)?\b/i],
  [/\bchicken\b.*\bbreast\b|\bbreast\b.*\bchicken\b/i, (u) => [buildOption('breast', 174, u)]],
  [/\bchicken\b.*\bthigh\b|\bthigh\b.*\bchicken\b/i, (u) => [buildOption('thigh', 116, u)]],
  [/\b(salmon|tilapia|cod|halibut|trout|mackerel|bangus|milkfish|fish)\b/i, (u) => [buildOption('fillet', 154, u)], /\b(sauce|oil|cake|stick|sticks|ball|balls|cracker)\b/i],
  [/\b(patty|patties|burger)\b/i, (u) => [buildOption('patty', 113, u)]],
  [/\b(sausage|hotdog|hot dog|frankfurter|longganisa)\b/i, (u) => [buildOption('link', 45, u)]],
  [/\bbacon\b/i, (u) => [buildOption('slice', 8, u)]],
  [/\b(milk|juice|coffee|tea|soda|cola|water|broth|stock|smoothie|shake|beverage|drink)\b/i, (u) => (u === 'ml' ? [buildOption('cup', 240, 'ml')] : [buildOption('cup', 244, 'g')]), /\b(milk chocolate|milkfish|milk powder|tea biscuit|coffee cake)\b/i],
  [/\b(yogurt|yoghurt|cottage cheese)\b/i, (u) => [buildOption('cup', 245, u), buildOption('tbsp', 15, u)]],
  [/\bcheese\b/i, (u) => [buildOption('slice', 28, u), buildOption('cup', 113, u)], /\b(cheesecake|cheeseburger|cottage cheese|cream cheese|mac and cheese)\b/i],
  [/\bcream cheese\b/i, (u) => [buildOption('tbsp', 14.5, u)]],
  [/\b(whey|protein powder|casein|collagen)\b/i, (u) => [buildOption('scoop', 30, u)]],
  [/\bflour\b/i, (u) => [buildOption('cup', 120, u), buildOption('tbsp', 8, u)]],
  [/\bsugar\b/i, (u) => [buildOption('tbsp', 12.5, u), buildOption('tsp', 4.2, u)], /\b(free|sugar snap|cookie|donut)\b/i],
];

const FALLBACK_PREFILTER_RE =
  /\b(?:egg|rice|oat|butter|oil|margarine|ghee|honey|syrup|sauce|dressing|ketchup|mayo|mustard|vinegar|salsa|pesto|gravy|apple|banana|orange|mango|avocado|strawberr|blueberr|raspberr|blackberr|grape|potato|tomato|onion|carrot|spinach|lettuce|arugula|kale|broccoli|cauliflower|cabbage|green|asparagus|zucchini|cucumber|garlic|bread|toast|tortilla|wrap|pita|chicken|salmon|tilapia|cod|halibut|trout|mackerel|bangus|milkfish|fish|patty|patties|burger|sausage|hotdog|hot|frankfurter|longganisa|bacon|milk|juice|coffee|tea|soda|cola|water|broth|stock|smoothie|shake|beverage|drink|yogurt|yoghurt|cheese|whey|protein|casein|collagen|flour|sugar)/i;

const isMetricOrImperialUnit = (unit: string): boolean => {
  const l = (unit || '').trim().toLowerCase();
  return l === 'g' || l === 'ml' || l === 'oz' || l === 'fl oz';
};

/** Enriches serving options with household fallbacks plus metric (g/ml) and imperial (oz/fl oz). */
export function enrichServingOptions(input: {
  name: string; category?: string; basis: NutritionBasis;
  existingOptions?: FoodServingOption[]; servingWeightGrams?: number;
}): FoodServingOption[] {
  const isLiquid = input.basis === 'per100ml';
  const baseUnit: 'g' | 'ml' = isLiquid ? 'ml' : 'g';
  const household: FoodServingOption[] = [];
  const seenIds = new Set<string>();

  const pushHousehold = (opt: FoodServingOption) => {
    if (!opt?.id || !opt.unit || isMetricOrImperialUnit(opt.unit) || typeof opt.grams !== 'number' || !Number.isFinite(opt.grams) || opt.grams <= 0 || seenIds.has(opt.id)) return;
    seenIds.add(opt.id);
    household.push({ ...opt });
  };
  if (Array.isArray(input.existingOptions)) input.existingOptions.forEach(pushHousehold);

  const searchable = `${input.name || ''} ${input.category || ''}`.trim();
  if (household.length === 0 && searchable.length > 0 && FALLBACK_PREFILTER_RE.test(searchable)) {
    for (const [pattern, optionsFn, exclude] of FALLBACK_PORTION_RULES) {
      if (pattern.test(searchable) && (!exclude || !exclude.test(searchable))) {
        optionsFn(baseUnit).forEach(pushHousehold);
        break;
      }
    }
  }
  if (
    household.length === 0 &&
    typeof input.servingWeightGrams === 'number' &&
    Number.isFinite(input.servingWeightGrams) &&
    input.servingWeightGrams > 0 &&
    (input.basis === 'perServing' || round2(input.servingWeightGrams) !== 100)
  ) {
    pushHousehold(buildOption('serving', input.servingWeightGrams, baseUnit, 1));
  }

  const metricOption: FoodServingOption = { id: baseUnit, label: baseUnit, unit: baseUnit, grams: 1, defaultAmount: 100 };
  const imperialOption: FoodServingOption = isLiquid
    ? { id: 'fl oz', label: 'fl oz', unit: 'fl oz', grams: 29.57, defaultAmount: 1 }
    : { id: 'oz', label: 'oz', unit: 'oz', grams: 28.35, defaultAmount: 1 };

  const result = [...household];
  if (!seenIds.has(metricOption.id)) { seenIds.add(metricOption.id); result.push(metricOption); }
  if (!seenIds.has(imperialOption.id)) { seenIds.add(imperialOption.id); result.push(imperialOption); }
  return result;
}
