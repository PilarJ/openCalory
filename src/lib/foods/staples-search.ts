import type { FoodItem, Micronutrients } from '@/types/nutrition';
import { searchClientCatalog } from '@/lib/foods/client-catalog';
import { damerauLevenshtein as osaDistance, PREP_MODIFIERS as BASE_PREP } from '@/lib/foods/fts-query';

let cachedStaples: FoodItem[] | null = null;

interface IndexedFoodTokens {
  nameLower: string;
  nameNorm: string;
  brandNorm: string;
  combinedNorm: string;
  compactName: string;
  compactCombined: string;
  nameTokens: string[];
  brandTokens: string[];
}

const foodTokenCache = new WeakMap<FoodItem, IndexedFoodTokens>();

const PREP_MODIFIERS = new Set([...BASE_PREP, 'slice', 'whole']);
const SUBPART_PENALTY = new Set([
  'leaves', 'leaf', 'peel', 'skin', 'powder', 'flour', 'juice', 'syrup', 'canned', 'pickled',
  'dried', 'dehydrated', 'freeze', 'frozen', 'infant', 'baby', 'formula', 'bran', 'germ', 'starch',
  'breaded', 'battered', 'tenders', 'nuggets', 'candied', 'raab', 'stuffed', 'imitation', 'smoked',
  'cured', 'salted', 'sweetened', 'flavored', 'paste', 'sauce', 'soup', 'stalks', 'chinese',
]);
const COOKED_MODIFIERS = new Set([
  'grilled', 'steamed', 'boiled', 'baked', 'roasted', 'fried', 'seared', 'sauteed', 'poached',
  'scrambled', 'mashed', 'cooked',
]);

const CORE_RDA_MICRONUTRIENT_KEYS = [
  'sodiumMg', 'potassiumMg', 'calciumMg', 'ironMg', 'magnesiumMg', 'zincMg',
  'vitaminAMcg', 'vitaminCMg', 'vitaminDMcg', 'vitaminB6Mg', 'vitaminB12Mcg', 'folateMcg',
] as const;

export const TRACKED_MICRONUTRIENT_KEYS = [
  ...CORE_RDA_MICRONUTRIENT_KEYS,
  'sugarG', 'addedSugarG', 'saturatedFatG', 'cholesterolMg', 'caffeineMg', 'alcoholG',
] as const;

const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

const SUGAR_HIGH_RE = /\b(fruit|apple|banana|orange|mango|grape|berry|strawberry|blueberry|pineapple|watermelon|peach|pear|plum|cherry|papaya|guava|juice|soda|cola|sprite|royal|sarsi|honey|syrup|sugar|candy|chocolate|cake|cookie|ice cream|halo-halo|flan|donut|pastry|jam|jelly|sweet|sundae|float|shake|mocha|latte|caramel)\b/;
const SUGAR_DAIRY_RE = /\b(milk|yogurt|curd|whey)\b/;
const SUGAR_MED_RE = /\b(tomato|carrot|onion|beet|pepper|squash|corn|pea|sauce|ketchup|bbq|teriyaki|tocino|longganisa|tapa|adobo|bread|pandesal|bun|roll|cereal|granola|mcmuffin|burger)\b/;
const ADDED_SUGAR_RE = /\b(sweetened|soda|cola|sprite|royal|sarsi|candy|chocolate|cake|cookie|ice cream|halo-halo|flan|donut|pastry|syrup|jam|jelly|sundae|float|shake|mocha|caramel|cereal|granola|tocino|bbq|ketchup)\b/;
const SAT_FAT_HIGH_RE = /\b(butter|cheese|cream|milk|yogurt|coconut|beef|steak|burger|pork|bacon|sausage|ham|longganisa|tocino|lechon|sisig|crispy|fried|chickenjoy|mcmuffin|mcdo|jollibee|chowking|kfc|chocolate|lard|tallow|ghee|egg)\b/;
const CHOL_EGG_RE = /\b(egg|mcmuffin|kwek|balut)\b/;
const CHOL_ORGAN_RE = /\b(liver|giblet|kidney|heart|shrimp|prawn|squid|calamari|crab|oyster|clam)\b/;
const CHOL_ANIMAL_RE = /\b(chicken|turkey|duck|beef|steak|veal|pork|ham|bacon|sausage|lamb|goat|venison|fish|salmon|tuna|cod|tilapia|bangus|galunggong|sardine|mackerel|trout|halibut|milk|cheese|butter|cream|yogurt|ice cream|mcdo|jollibee|kfc|chowking|burger|chickenjoy|adobo|sinigang|sisig|lechon|tapa|tocino|longganisa)\b/;

const CAFFEINE_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bespresso\b/, 212],
  [/\b(coffee|mocha|latte|cappuccino|americano|macchiato|brew)\b/, 45],
  [/\b(energy drink|red bull|monster|cobra|sting)\b/, 32],
  [/\b(tea|matcha|chai)\b/, 20],
  [/\b(cola|coke|pepsi|mountain dew)\b/, 10],
  [/\b(chocolate|cocoa|cacao|milo|ovaltine)\b/, 12],
];

const ALCOHOL_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/\b(gin|rum|vodka|whiskey|whisky|tequila|brandy|liquor)\b/, 33],
  [/\b(wine|sangria|sake|champagne|prosecco)\b/, 10],
  [/\b(beer|ale|lager|stout|cider|san miguel|red horse)\b/, 4],
];

function matchFirstRate(text: string, rules: ReadonlyArray<readonly [RegExp, number]>): number {
  for (const [re, rate] of rules) if (re.test(text)) return rate;
  return 0;
}

function getPerServingWeightGrams(item: FoodItem): number | undefined {
  if (item.basis !== 'perServing') return undefined;
  if (typeof item.servingWeightGrams === 'number' && Number.isFinite(item.servingWeightGrams) && item.servingWeightGrams > 0) {
    return item.servingWeightGrams;
  }
  const unitLower = (item.servingUnit ?? '').trim().toLowerCase();
  if ((unitLower === 'g' || unitLower === 'ml') && Number.isFinite(item.servingSize) && item.servingSize > 0) {
    return item.servingSize;
  }
  const opt = item.servingOptions?.find((o) => o.unit === item.servingUnit && o.grams > 0);
  if (opt) {
    const count = Number.isFinite(item.servingSize) && item.servingSize > 0 ? item.servingSize : 1;
    return opt.grams * count;
  }
  return undefined;
}

/** Deterministically estimates missing extended nutrients while preserving stored values. */
export function estimateMissingStapleMicros(item: FoodItem): Micronutrients {
  const existing: Micronutrients = { ...(item.micronutrientsPerBasis ?? {}) };
  const { protein = 0, carbs = 0, fat = 0, fiber = 0 } = item.nutrientsPerBasis ?? {};
  const netCarbs = Math.max(0, carbs - fiber);
  const text = `${item.brand ?? ''} ${item.name ?? ''}`.toLowerCase();
  const servingWeight = getPerServingWeightGrams(item);
  const densityScale = item.basis === 'perServing' && servingWeight && servingWeight > 0 ? servingWeight / 100 : 1;

  if (typeof existing.sugarG !== 'number') {
    const ratio = netCarbs <= 0 ? 0
      : SUGAR_HIGH_RE.test(text) ? 0.65
      : SUGAR_DAIRY_RE.test(text) ? 0.75
      : SUGAR_MED_RE.test(text) ? 0.15 : 0.05;
    existing.sugarG = ratio > 0 ? round2(Math.min(netCarbs, netCarbs * ratio)) : 0;
  }
  if (typeof existing.addedSugarG !== 'number') {
    const s = existing.sugarG ?? 0;
    existing.addedSugarG = s > 0 && ADDED_SUGAR_RE.test(text) ? round2(s * 0.75) : 0;
  }
  if (typeof existing.saturatedFatG !== 'number') {
    existing.saturatedFatG = fat <= 0 ? 0 : round2(Math.min(fat, fat * (SAT_FAT_HIGH_RE.test(text) ? 0.38 : 0.18)));
  }
  if (typeof existing.cholesterolMg !== 'number') {
    existing.cholesterolMg = CHOL_EGG_RE.test(text)
      ? round2(Math.max(120 * densityScale, protein * 14))
      : CHOL_ORGAN_RE.test(text)
        ? round2(Math.max(140 * densityScale, protein * 7.5))
        : CHOL_ANIMAL_RE.test(text)
          ? round2(Math.max(10 * densityScale, protein * 3.2 + fat * 1.1))
          : 0;
  }
  if (typeof existing.caffeineMg !== 'number') {
    const rate = matchFirstRate(text, CAFFEINE_RULES);
    existing.caffeineMg = rate > 0 ? round2(rate * densityScale) : 0;
  }
  if (typeof existing.alcoholG !== 'number') {
    const rate = matchFirstRate(text, ALCOHOL_RULES);
    existing.alcoholG = rate > 0 ? round2(rate * densityScale) : 0;
  }
  return existing;
}

const hydrateStapleList = (items: FoodItem[]): FoodItem[] =>
  items.map((item) => ({ ...item, micronutrientsPerBasis: estimateMissingStapleMicros(item) }));

function getFoodTokens(item: FoodItem): IndexedFoodTokens {
  const cached = foodTokenCache.get(item);
  if (cached) return cached;
  const nameLower = (item.name || '').toLowerCase();
  const brandLower = (item.brand || '').toLowerCase();
  const nameNorm = nameLower.replace(/['’.,()-]/g, ' ').replace(/\s+/g, ' ').trim();
  const brandNorm = brandLower.replace(/['’.,()-]/g, ' ').replace(/\s+/g, ' ').trim();
  const combinedNorm = brandNorm ? `${brandNorm} ${nameNorm}` : nameNorm;
  const indexed: IndexedFoodTokens = {
    nameLower, nameNorm, brandNorm, combinedNorm,
    compactName: nameNorm.replace(/[^a-z0-9]/g, ''),
    compactCombined: combinedNorm.replace(/[^a-z0-9]/g, ''),
    nameTokens: nameNorm.split(/[\s/]+/).filter(Boolean),
    brandTokens: brandNorm.split(/[\s/]+/).filter(Boolean),
  };
  foodTokenCache.set(item, indexed);
  return indexed;
}

const toSingular = (t: string): string =>
  t.endsWith('es') && t.length > 4 ? t.slice(0, -2) : t.endsWith('s') && t.length > 3 ? t.slice(0, -1) : t;

function boundedDl(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  return osaDistance(a, b);
}

let diceBuf = new Int32Array(128);
function diceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const total = a.length + b.length - 2;
  if ((2 * (Math.min(a.length, b.length) - 1)) / total < 0.6) return 0;
  const al = a.length - 1;
  if (al > diceBuf.length) diceBuf = new Int32Array(al + 32);
  for (let i = 0; i < al; i++) diceBuf[i] = (a.charCodeAt(i) << 16) | a.charCodeAt(i + 1);
  let matches = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = (b.charCodeAt(i) << 16) | b.charCodeAt(i + 1);
    for (let j = 0; j < al; j++) {
      if (diceBuf[j] === bg) { matches++; diceBuf[j] = -1; break; }
    }
  }
  return (2 * matches) / total;
}

function matchQueryTokenFuzzy(qToken: string, tokens: string[]): number {
  let best = 0;
  const maxDist = qToken.length <= 4 ? 1 : qToken.length <= 7 ? 2 : 3;
  const qSing = toSingular(qToken);

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const posPen = Math.min(i * 5, 25);
    if (tok === qToken || tok === qSing) return 140 - posPen;
    if (tok.startsWith(qToken)) { best = Math.max(best, 105 - posPen); continue; }
    if (qToken.length >= 4 && qToken.startsWith(tok) && tok.length >= 3) { best = Math.max(best, 75 - posPen); continue; }
    if (qToken.length >= 3 && tok.includes(qToken)) { best = Math.max(best, 45); continue; }
    if (qToken.length < 2 || (qToken.length <= 3 && tok[0] !== qToken[0])) continue;

    let dist = boundedDl(qToken, tok, maxDist);
    if (
      dist > maxDist && qToken.length >= 4 && tok.length > qToken.length &&
      (tok[0] === qToken[0] || tok[1] === qToken[0] || tok[0] === qToken[1])
    ) {
      dist = Math.min(dist, boundedDl(qToken, tok.slice(0, qToken.length), 1), boundedDl(qToken, tok.slice(0, qToken.length + 1), 1));
    }
    if (dist <= maxDist) {
      best = Math.max(best, Math.max(25, 95 - dist * 30 - posPen));
    } else if (qToken.length >= 5 && Math.abs(qToken.length - tok.length) <= 3 && diceSimilarity(qToken, tok) >= 0.65) {
      best = Math.max(best, 35);
    }
  }
  return best;
}

/** Pure in-memory ranking and filtering for whole-food staples. */
export function filterStaples(
  items: FoodItem[],
  query: string,
  limit = 25,
  options?: { allowFuzzy?: boolean }
): FoodItem[] {
  const allowFuzzy = options?.allowFuzzy ?? true;
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return items.slice(0, limit);
  const normQ = trimmed.replace(/['’.,()-]/g, ' ').replace(/\s+/g, ' ').trim();
  const compactQ = normQ.replace(/[^a-z0-9]/g, '');
  const qTokens = normQ.split(/[\s/]+/).filter(Boolean);
  const scored: Array<{ item: FoodItem; score: number }> = [];
  const scoredIds = new Set<string>();

  // Pass 1: Strict all-token match
  for (const item of items) {
    const t = getFoodTokens(item);
    let score =
      t.nameLower === trimmed || t.nameNorm === normQ ? 1000
      : t.nameLower.startsWith(trimmed) || t.nameNorm.startsWith(normQ) ? 800
      : t.combinedNorm === normQ ? 950
      : t.combinedNorm.startsWith(normQ) ? 750 : 0;
    let all = true;
    let brandHit = false;
    for (const qt of qTokens) {
      let hit = false;
      for (let i = 0; i < t.nameTokens.length; i++) {
        const nt = t.nameTokens[i];
        if (nt === qt) { score += 150 - Math.min(i * 10, 50); hit = true; }
        else if (nt.startsWith(qt)) { score += 100 - Math.min(i * 10, 50); hit = true; }
      }
      for (let i = 0; i < t.brandTokens.length; i++) {
        const bt = t.brandTokens[i];
        if (bt === qt) { score += 120 - Math.min(i * 10, 40); hit = true; brandHit = true; }
        else if (bt.startsWith(qt)) { score += 80 - Math.min(i * 10, 40); hit = true; brandHit = true; }
      }
      if (!hit && t.nameNorm.includes(qt)) { score += 20; hit = true; }
      else if (!hit && t.brandNorm.includes(qt)) { score += 20; hit = true; brandHit = true; }
      if (!hit) { all = false; break; }
    }
    if (all && score > 0) {
      score += (item.region === 'PH' ? 30 : 0) + (brandHit ? 30 : 0) + Math.max(0, 40 - t.nameLower.length * 0.2) + 1000;
      scored.push({ item, score });
      scoredIds.add(item.id);
    }
  }

  // Pass 2: Prep-modifier stripped fallback
  if (scored.length === 0 && qTokens.length > 1) {
    const core = qTokens.filter((tok) => !PREP_MODIFIERS.has(tok));
    if (core.length > 0 && core.length < qTokens.length) {
      const qSet = new Set(qTokens);
      const wantsCooked = qTokens.some((tok) => COOKED_MODIFIERS.has(tok));
      for (const item of items) {
        const t = getFoodTokens(item);
        let matched = 0;
        let score = 0;
        for (const qt of core) {
          const qs = toSingular(qt);
          let hit = false;
          for (let i = 0; i < t.nameTokens.length; i++) {
            const nt = t.nameTokens[i];
            if (nt === qt || nt === qs) { score += 160 - Math.min(i * 10, 50) + (i === 0 ? 80 : 0); hit = true; break; }
            if (qs.length >= 3 && nt.startsWith(qs)) { score += 100 - Math.min(i * 10, 50) + (i === 0 ? 40 : 0); hit = true; break; }
          }
          if (!hit) {
            for (let i = 0; i < t.brandTokens.length; i++) {
              if (t.brandTokens[i] === qt || t.brandTokens[i] === qs) { score += 110 - Math.min(i * 10, 40); hit = true; break; }
            }
          }
          if (!hit && qs.length >= 3 && t.nameNorm.includes(qs)) { score += 20; hit = true; }
          if (hit) matched++; else break;
        }
        if (matched === core.length && score > 0) {
          for (const mod of qTokens) if (PREP_MODIFIERS.has(mod) && t.nameTokens.includes(mod)) score += 55;
          if (wantsCooked && t.nameTokens.includes('cooked')) score += 45;
          for (const nt of t.nameTokens) if (SUBPART_PENALTY.has(nt) && !qSet.has(nt)) score -= 180;
          score += (item.region === 'PH' ? 30 : 0) + Math.max(0, 40 - t.nameLower.length * 0.2);
          if (score > 0 && !scoredIds.has(item.id)) {
            scored.push({ item, score: score + 500 });
            scoredIds.add(item.id);
          }
        }
      }
    }
  }

  // Pass 3: Typo-tolerant fuzzy fallback
  if (allowFuzzy && scored.length === 0) {
    const qSet = new Set(qTokens);
    for (const item of items) {
      if (scoredIds.has(item.id)) continue;
      const t = getFoodTokens(item);
      let compactScore = 0;
      if (compactQ.length >= 4) {
        if (t.compactName === compactQ || t.compactCombined === compactQ) compactScore = 400;
        else if (t.compactName.includes(compactQ) || t.compactCombined.includes(compactQ)) compactScore = 300;
        else if (compactQ.length >= 5 && Math.abs(t.compactName.length - compactQ.length) <= 3) {
          const maxD = compactQ.length <= 7 ? 2 : 3;
          const d = boundedDl(compactQ, t.compactName, maxD);
          if (d <= maxD) compactScore = Math.max(150, 320 - d * 55);
        }
      }
      let matched = 0;
      let tokSum = 0;
      let brandHit = false;
      for (const qt of qTokens) {
        const ns = matchQueryTokenFuzzy(qt, t.nameTokens);
        const bs = matchQueryTokenFuzzy(qt, t.brandTokens);
        const best = Math.max(ns, bs);
        if (best > 0) { matched++; tokSum += best; if (bs > 0 && bs >= ns) brandHit = true; }
      }
      if (!(compactScore > 0 || (qTokens.length > 0 && matched === qTokens.length) || (qTokens.length >= 2 && matched >= Math.ceil(qTokens.length * 0.6)))) {
        continue;
      }
      let fuzzyScore =
        compactScore + tokSum +
        (matched === qTokens.length && qTokens.length > 0 ? 200 : 0) +
        (item.region === 'PH' ? 30 : 0) + (brandHit ? 30 : 0) +
        Math.max(0, 40 - t.nameLower.length * 0.2);
      for (const nt of t.nameTokens) if (SUBPART_PENALTY.has(nt) && !qSet.has(nt)) fuzzyScore -= 40;
      if (fuzzyScore > 0) { scored.push({ item, score: fuzzyScore }); scoredIds.add(item.id); }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}

export async function loadStaples(): Promise<FoodItem[]> {
  return cachedStaples && cachedStaples.length > 0 ? cachedStaples : [];
}

export function setStaplesCache(staples: FoodItem[] | null): void {
  cachedStaples = staples ? hydrateStapleList(staples) : null;
}

export async function searchStaples(query: string, limit = 25): Promise<FoodItem[]> {
  const staples = await loadStaples();
  if (staples.length > 0) return filterStaples(staples, query, limit);
  const trimmed = query.trim();
  if (!trimmed) return [];
  try {
    const { items } = await searchClientCatalog(trimmed, { limit });
    return hydrateStapleList(items);
  } catch {
    return [];
  }
}

const hasAllTrackedMicros = (micros?: Micronutrients): boolean =>
  Boolean(micros && CORE_RDA_MICRONUTRIENT_KEYS.every((k) => typeof micros[k] === 'number'));

function selectCleanStapleCandidate(candidates: FoodItem[], query: string): FoodItem | undefined {
  if (candidates.length === 0) return undefined;
  const qSet = new Set(query.trim().toLowerCase().replace(/['’]/g, '').split(/[\s,/-]+/).filter(Boolean));
  return candidates.find((c) => !getFoodTokens(c).nameTokens.some((t) => SUBPART_PENALTY.has(t) && !qSet.has(t))) ?? candidates[0];
}

function applyStapleMicrosToItem<T extends { name: string; microsPer100g?: Micronutrients }>(
  item: T,
  bestStaple: FoodItem | undefined
): T & { microsPer100g?: Micronutrients } {
  if (!bestStaple?.micronutrientsPerBasis) return item;
  let scale = 1;
  if (bestStaple.basis === 'perServing') {
    const g = getPerServingWeightGrams(bestStaple);
    if (!g || g <= 0) return item;
    scale = 100 / g;
  }
  const stapleMicros = estimateMissingStapleMicros(bestStaple);
  const merged: Micronutrients = { ...(item.microsPer100g ?? {}) };
  let changed = false;
  for (const key of TRACKED_MICRONUTRIENT_KEYS) {
    const val = stapleMicros[key];
    if (typeof merged[key] !== 'number' && typeof val === 'number') {
      merged[key] = scale === 1 ? val : round2(val * scale);
      changed = true;
    }
  }
  return changed ? { ...item, microsPer100g: merged } : item;
}

function applyDeterministicExtendedFallback<
  T extends {
    name: string;
    per100g?: { calories: number; protein: number; carbs: number; fat: number; fiber: number };
    microsPer100g?: Micronutrients;
  },
>(item: T): T & { microsPer100g?: Micronutrients } {
  if (!item.per100g) return item;
  const estimated = estimateMissingStapleMicros({
    id: 'ai:synthetic', source: 'staple', name: item.name, basis: 'per100g',
    servingSize: 100, servingUnit: 'g', nutrientsPerBasis: item.per100g,
    micronutrientsPerBasis: { ...(item.microsPer100g ?? {}) }, updatedAt: 0,
  });
  const merged: Micronutrients = { ...(item.microsPer100g ?? {}) };
  let changed = false;
  for (const key of TRACKED_MICRONUTRIENT_KEYS) {
    if (typeof merged[key] !== 'number' && typeof estimated[key] === 'number' && estimated[key]! > 0) {
      merged[key] = estimated[key];
      changed = true;
    }
  }
  return changed ? { ...item, microsPer100g: merged } : item;
}

/** Enriches meal items with missing micronutrient densities from local staples or server FTS5 catalog. */
export async function enrichMealItemsWithStaples<
  T extends {
    name: string;
    per100g?: { calories: number; protein: number; carbs: number; fat: number; fiber: number };
    microsPer100g?: Micronutrients;
  },
>(items: T[]): Promise<Array<T & { microsPer100g?: Micronutrients }>> {
  if (!Array.isArray(items) || items.length === 0) return items;
  if (!items.some((item) => !hasAllTrackedMicros(item.microsPer100g))) return items;

  const staples = await loadStaples();
  if (staples.length > 0) {
    return items.map((item) => {
      if (hasAllTrackedMicros(item.microsPer100g)) return item;
      const best = selectCleanStapleCandidate(filterStaples(staples, item.name, 8, { allowFuzzy: false }), item.name);
      return applyDeterministicExtendedFallback(applyStapleMicrosToItem(item, best));
    });
  }
  if (typeof window !== 'undefined') {
    return items.map((item) => (hasAllTrackedMicros(item.microsPer100g) ? item : applyDeterministicExtendedFallback(item)));
  }

  const searchServerCatalogFn = await import('./server-catalog').then((m) => m.searchServerCatalog).catch(() => null);
  return Promise.all(
    items.map(async (item) => {
      if (hasAllTrackedMicros(item.microsPer100g) || !item.name?.trim()) return item;
      if (!searchServerCatalogFn) return applyDeterministicExtendedFallback(item);
      try {
        const candidates = await searchServerCatalogFn(item.name, { limit: 8 });
        return applyDeterministicExtendedFallback(applyStapleMicrosToItem(item, selectCleanStapleCandidate(candidates, item.name)));
      } catch {
        return applyDeterministicExtendedFallback(item);
      }
    })
  );
}
