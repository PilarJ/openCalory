import type { FoodItem, FoodServingOption, MacroNutrients } from '@/types/nutrition';
import type { CatalogFoodInput } from '@/lib/foods/catalog-schema';
import { buildCanonicalFoodKey } from '@/lib/foods/name-normalizer';

export interface DedupeCompileResult { foods: CatalogFoodInput[]; legacyAliases: Map<string, string>; }

const GENERIC_BRANDS = new Set(['', 'generic', 'unbranded', 'none', 'usda', 'n a']);
const RAW_PREP_TOKENS = new Set(['raw', 'uncooked', 'dry']);
const DRIED_PREP_TOKENS = new Set(['dried', 'dehydrated']);
const COOKED_PREP_TOKENS = new Set([
  'cooked', 'boiled', 'hard-boiled', 'soft-boiled', 'fried', 'pan-fried', 'deep-fried', 'scrambled',
  'poached', 'steamed', 'roasted', 'baked', 'grilled', 'broiled', 'braised', 'stewed', 'smoked', 'canned',
]);
const PASS_C_NOISE_TOKENS = new Set([
  'raw', 'uncooked', 'cooked', 'fresh', 'prepared', 'unprepared', 'grade', 'a', 'aa', 'b',
  'large', 'medium', 'small', 'extra', 'jumbo', 'whole', 'regular', 'commercial', 'all',
  'variety', 'broiler', 'fryer', 'meat', 'only', 'separable', 'lean', 'nf', 'ns',
  'as', 'to', 'or', 'and', 'with', 'in', 'of', 'the',
]);
const FOOD_GROUP_PATTERNS: readonly RegExp[] = [
  /\begg(s)?\b/i, /\b(dairy|milk|cheese|yogurt|yoghurt|cream|butter)\b/i, /\b(poultry|chicken|turkey|duck)\b/i,
  /\b(beef|pork|lamb|veal|meat|sausage|bacon|ham)\b/i, /\b(fish|seafood|finfish|shellfish|shrimp|salmon|tuna)\b/i,
  /\b(grain|cereal|rice|pasta|bread|baked|oat|wheat|noodle|flour)\b/i, /\b(fruit|berry|berries|citrus|apple|banana|mango)\b/i,
  /\b(vegetable|veggie|produce|greens|potato|salad)\b/i, /\b(legume|bean|lentil|pea|soy|tofu|chickpea)\b/i,
  /\b(nut|seed|almond|peanut|walnut|cashew)\b/i, /\b(fat|oil|shortening|lard|margarine)\b/i,
  /\b(beverage|drink|juice|soda|coffee|tea|water|alcohol)\b/i, /\b(sweet|candy|chocolate|dessert|snack|cookie|cake|sugar)\b/i,
  /\b(sauce|soup|gravy|spice|herb|condiment|dressing)\b/i,
];

type PrepGroup = 'raw' | 'cooked' | 'dried' | 'unspecified';
interface PrepState { group: PrepGroup; specific: string | null; }

/** Normalizes barcode digits; rejects <8 or >14 digits; converts 12-digit UPC-A to 13-digit EAN-13. */
export function normalizeBarcode(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D+/g, '');
  if (digits.length < 8 || digits.length > 14) return null;
  return digits.length === 12 ? `0${digits}` : digits;
}

const isCustomFood = (item: Pick<FoodItem, 'source'>): boolean =>
  item.source === 'custom_food' || item.source === 'custom_barcode';

function getAccuracyTier(item: Pick<FoodItem, 'accuracyTier' | 'source'>): 1 | 2 | 3 | 4 {
  if (item.accuracyTier === 1 || item.accuracyTier === 2 || item.accuracyTier === 3 || item.accuracyTier === 4) return item.accuracyTier;
  if (item.source === 'staple' || item.source === 'usda') return 1;
  if (item.source === 'catalog') return 2;
  if (item.source === 'fatsecret' || item.source === 'edamam' || item.source === 'nutritionix') return 3;
  return 4;
}

function stripAccentsLower(s: string): string {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }
  return s.toLowerCase();
}

function normalizeBrand(brand?: string): string {
  if (!brand) return '';
  const lower = stripAccentsLower(brand);
  let cleaned = '';
  let needSpace = false;
  for (let i = 0; i < lower.length; i++) {
    const c = lower.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      if (needSpace && cleaned.length > 0) cleaned += ' ';
      needSpace = false;
      cleaned += lower[i];
    } else needSpace = true;
  }
  return GENERIC_BRANDS.has(cleaned) ? '' : cleaned;
}

function extractPrepState(name: string): PrepState {
  if (!name) return { group: 'unspecified', specific: null };
  const lower = stripAccentsLower(name);
  let hasRaw = false, hasDried = false, hasCooked = false;
  let cookedSpecific: string | null = null;
  const len = lower.length;
  let i = 0;
  while (i < len) {
    const c = lower.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      const start = i++;
      while (i < len) {
        const ch = lower.charCodeAt(i);
        if (ch >= 97 && ch <= 122) i++;
        else if (ch === 45 && i + 1 < len && lower.charCodeAt(i + 1) >= 97 && lower.charCodeAt(i + 1) <= 122) i += 2;
        else break;
      }
      const word = lower.slice(start, i);
      if (DRIED_PREP_TOKENS.has(word)) hasDried = true;
      else if (COOKED_PREP_TOKENS.has(word)) { hasCooked = true; if (word !== 'cooked' && !cookedSpecific) cookedSpecific = word; }
      else if (RAW_PREP_TOKENS.has(word)) hasRaw = true;
    } else i++;
  }
  if (hasDried) return { group: 'dried', specific: 'dried' };
  if (hasCooked) return { group: 'cooked', specific: cookedSpecific };
  if (hasRaw) return { group: 'raw', specific: 'raw' };
  return { group: 'unspecified', specific: null };
}

function arePrepStatesCompatible(a: PrepState, b: PrepState): boolean {
  if (a.group === b.group) return !(a.group === 'cooked' && a.specific && b.specific && a.specific !== b.specific);
  if (a.group === 'unspecified' || b.group === 'unspecified') return a.group !== 'dried' && b.group !== 'dried';
  return false;
}

function extractFoodGroupsMask(category?: string): number {
  if (!category || !category.trim()) return 0;
  let mask = 0;
  for (let i = 0; i < FOOD_GROUP_PATTERNS.length; i++) {
    if (FOOD_GROUP_PATTERNS[i].test(category)) mask |= 1 << i;
  }
  return mask;
}
const areFoodGroupMasksCompatible = (a: number, b: number): boolean => a === 0 || b === 0 || (a & b) !== 0;

function extractCoreTokensFromCanonical(canonical: string): Set<string> {
  if (!canonical) return new Set();
  const all = canonical.split(' ');
  const filtered = new Set<string>();
  for (let i = 0; i < all.length; i++) if (all[i] && !PASS_C_NOISE_TOKENS.has(all[i])) filtered.add(all[i]);
  if (filtered.size > 0) return filtered;
  for (let i = 0; i < all.length; i++) if (all[i]) filtered.add(all[i]);
  return filtered;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [sm, lg] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of sm) if (lg.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function toComparableMacros(item: Pick<FoodItem, 'basis' | 'servingWeightGrams' | 'nutrientsPerBasis'>): { kind: 'per100' | 'perServing'; macros: MacroNutrients } {
  const m = item.nutrientsPerBasis;
  if (item.basis === 'per100g' || item.basis === 'per100ml') return { kind: 'per100', macros: m };
  if (typeof item.servingWeightGrams === 'number' && Number.isFinite(item.servingWeightGrams) && item.servingWeightGrams > 0) {
    const s = 100 / item.servingWeightGrams;
    return { kind: 'per100', macros: { calories: m.calories * s, protein: m.protein * s, carbs: m.carbs * s, fat: m.fat * s, fiber: m.fiber * s } };
  }
  return { kind: 'perServing', macros: m };
}

const withinTol = (a: number, b: number, absTol: number, pctTol: number): boolean =>
  Math.abs(a - b) <= Math.max(absTol, Math.max(Math.abs(a), Math.abs(b)) * pctTol);

function areMacrosSimilar(
  a: Pick<FoodItem, 'basis' | 'servingWeightGrams' | 'nutrientsPerBasis'>,
  b: Pick<FoodItem, 'basis' | 'servingWeightGrams' | 'nutrientsPerBasis'>
): boolean {
  const ca = toComparableMacros(a);
  const cb = toComparableMacros(b);
  return ca.kind === cb.kind &&
    withinTol(ca.macros.calories, cb.macros.calories, 20, 0.12) &&
    withinTol(ca.macros.protein, cb.macros.protein, 3, 0.2) &&
    withinTol(ca.macros.carbs, cb.macros.carbs, 3, 0.2) &&
    withinTol(ca.macros.fat, cb.macros.fat, 3, 0.2);
}

const isValidServingOption = (o: FoodServingOption | undefined | null): o is FoodServingOption =>
  Boolean(o && typeof o.id === 'string' && o.id.trim() && typeof o.unit === 'string' && o.unit.trim() && typeof o.grams === 'number' && Number.isFinite(o.grams) && o.grams > 0);

function countMicronutrients(item: Pick<FoodItem, 'micronutrientsPerBasis'>): number {
  const m = item.micronutrientsPerBasis;
  if (!m || typeof m !== 'object') return 0;
  let c = 0;
  for (const v of Object.values(m)) if (typeof v === 'number' && Number.isFinite(v)) c++;
  return c;
}

function compareCandidatePriority(
  a: Pick<FoodItem, 'id' | 'source' | 'accuracyTier' | 'micronutrientsPerBasis' | 'servingOptions' | 'name'>,
  b: Pick<FoodItem, 'id' | 'source' | 'accuracyTier' | 'micronutrientsPerBasis' | 'servingOptions' | 'name'>,
  preferredCanonicalId?: string
): number {
  const tierDiff = getAccuracyTier(a) - getAccuracyTier(b);
  if (tierDiff !== 0) return tierDiff;
  const microDiff = countMicronutrients(b) - countMicronutrients(a);
  if (microDiff !== 0) return microDiff;
  const aServ = Array.isArray(a.servingOptions) ? a.servingOptions.filter(isValidServingOption).length : 0;
  const bServ = Array.isArray(b.servingOptions) ? b.servingOptions.filter(isValidServingOption).length : 0;
  if (bServ !== aServ) return bServ - aServ;
  if (preferredCanonicalId) {
    const d = (a.id === preferredCanonicalId ? 0 : 1) - (b.id === preferredCanonicalId ? 0 : 1);
    if (d !== 0) return d;
  }
  return (a.name || '').trim().length - (b.name || '').trim().length;
}

function mergeServingOptions(winner?: FoodServingOption[], ...losers: Array<FoodServingOption[] | undefined>): FoodServingOption[] | undefined {
  const household: FoodServingOption[] = [], metric: FoodServingOption[] = [], imperial: FoodServingOption[] = [];
  const seenIds = new Set<string>(), seenUnits = new Set<string>();
  for (const list of [winner, ...losers]) {
    if (!Array.isArray(list)) continue;
    for (const opt of list) {
      if (!isValidServingOption(opt)) continue;
      const idKey = opt.id.trim().toLowerCase(), unitKey = opt.unit.trim().toLowerCase();
      if (seenIds.has(idKey) || seenUnits.has(unitKey)) continue;
      seenIds.add(idKey); seenUnits.add(unitKey);
      const copy = { ...opt };
      if (unitKey === 'g' || unitKey === 'ml') metric.push(copy);
      else if (unitKey === 'oz' || unitKey === 'fl oz') imperial.push(copy);
      else household.push(copy);
    }
  }
  const merged = [...household, ...metric, ...imperial];
  return merged.length > 0 ? merged : undefined;
}

function mergeAliases(winnerName: string, winnerAliases: string[] | undefined, losers: Array<Pick<FoodItem, 'name' | 'aliases'>>): string[] | undefined {
  const result: string[] = [];
  const seen = new Set<string>();
  const winLower = (winnerName || '').trim().toLowerCase();
  const push = (c?: string) => {
    const t = (c || '').trim(), l = t.toLowerCase();
    if (!t || l === winLower || seen.has(l)) return;
    seen.add(l); result.push(t);
  };
  winnerAliases?.forEach(push);
  for (const loser of losers) { push(loser.name); loser.aliases?.forEach(push); }
  return result.length > 0 ? result : undefined;
}

interface CompileCluster {
  firstIndex: number; repIndex: number; members: Array<{ item: CatalogFoodInput; index: number }>;
  rep: CatalogFoodInput; barcode: string | null; canonicalKey: string; brand: string;
  prepState: PrepState; foodGroups: number; coreTokens: Set<string>;
}

function createCompileCluster(item: CatalogFoodInput, index: number): CompileCluster {
  const canonicalKey = buildCanonicalFoodKey(item.name, item.brand);
  return {
    firstIndex: index, repIndex: index, members: [{ item, index }], rep: item,
    barcode: normalizeBarcode(item.barcode), canonicalKey, brand: normalizeBrand(item.brand),
    prepState: extractPrepState(item.name), foodGroups: extractFoodGroupsMask(item.category),
    coreTokens: extractCoreTokensFromCanonical(canonicalKey),
  };
}

function mergeCompileClusters(target: CompileCluster, source: CompileCluster): void {
  target.firstIndex = Math.min(target.firstIndex, source.firstIndex);
  for (let i = 0; i < source.members.length; i++) target.members.push(source.members[i]);
  if (!target.barcode && source.barcode) target.barcode = source.barcode;
  const cmp = compareCandidatePriority(source.rep, target.rep);
  if (cmp < 0 || (cmp === 0 && source.repIndex < target.repIndex)) {
    target.rep = source.rep; target.repIndex = source.repIndex;
    target.canonicalKey = source.canonicalKey; target.brand = source.brand;
    target.prepState = source.prepState; target.foodGroups = source.foodGroups; target.coreTokens = source.coreTokens;
  }
}

function canMergeCompileClusters(a: CompileCluster, b: CompileCluster): boolean {
  const aCustom = isCustomFood(a.rep), bCustom = isCustomFood(b.rep);
  return !(aCustom !== bCustom && a.brand !== b.brand) && !(aCustom && bCustom && a.rep.id !== b.rep.id);
}

/** Compile-time cross-source deduplication & accuracy merger (Pass A: ID/barcode, Pass B: canonical key, Pass C: Jaccard + macros). */
export function deduplicateCatalogRecords(inputs: CatalogFoodInput[]): DedupeCompileResult {
  if (!Array.isArray(inputs) || inputs.length === 0) return { foods: [], legacyAliases: new Map() };

  // Pass A
  const passAClusters: CompileCluster[] = [];
  const byId = new Map<string, CompileCluster>();
  const byBarcode = new Map<string, CompileCluster[]>();
  for (let i = 0; i < inputs.length; i++) {
    const cluster = createCompileCluster(inputs[i], i);
    const idMatch = byId.get(cluster.rep.id);
    if (idMatch) {
      mergeCompileClusters(idMatch, cluster);
      if (idMatch.barcode) {
        const list = byBarcode.get(idMatch.barcode);
        if (!list) byBarcode.set(idMatch.barcode, [idMatch]);
        else if (!list.includes(idMatch)) list.push(idMatch);
      }
      continue;
    }
    if (cluster.barcode) {
      const existing = byBarcode.get(cluster.barcode);
      const match = existing?.find((c) => canMergeCompileClusters(c, cluster));
      if (match) { mergeCompileClusters(match, cluster); byId.set(cluster.rep.id, match); continue; }
      if (existing) existing.push(cluster); else byBarcode.set(cluster.barcode, [cluster]);
    }
    byId.set(cluster.rep.id, cluster);
    passAClusters.push(cluster);
  }

  // Pass B
  const passBClusters: CompileCluster[] = [];
  const byCanonicalKey = new Map<string, CompileCluster[]>();
  for (const cluster of passAClusters) {
    if (cluster.canonicalKey) {
      const key = `${cluster.canonicalKey}\0${cluster.prepState.group}`;
      const existing = byCanonicalKey.get(key);
      const match = existing?.find((c) => canMergeCompileClusters(c, cluster) && arePrepStatesCompatible(c.prepState, cluster.prepState));
      if (match) { mergeCompileClusters(match, cluster); continue; }
      if (existing) existing.push(cluster); else byCanonicalKey.set(key, [cluster]);
    }
    passBClusters.push(cluster);
  }

  // Pass C
  const passCClusters: CompileCluster[] = [];
  const tokenBuckets = new Map<string, number[]>();
  const indexClusterTokens = (idx: number, cluster: CompileCluster) => {
    for (const token of cluster.coreTokens) {
      const k = `${cluster.brand}\0${token}`;
      const b = tokenBuckets.get(k);
      if (b) { if (b[b.length - 1] !== idx) b.push(idx); }
      else tokenBuckets.set(k, [idx]);
    }
  };

  for (const cluster of passBClusters) {
    const tokenCount = cluster.coreTokens.size;
    const prefixLen = Math.floor(0.25 * tokenCount) + 1;
    const buckets: Array<number[] | undefined> = [];
    for (const token of cluster.coreTokens) buckets.push(tokenBuckets.get(`${cluster.brand}\0${token}`));
    if (buckets.length > prefixLen) buckets.sort((a, b) => (a ? a.length : 0) - (b ? b.length : 0));

    const candidates = new Set<number>();
    for (let t = 0; t < Math.min(prefixLen, buckets.length); t++) {
      const b = buckets[t];
      if (b) for (let j = 0; j < b.length; j++) candidates.add(b[j]);
    }

    let matchedIdx = -1;
    for (const idx of candidates) {
      const target = passCClusters[idx];
      const maxSize = Math.max(target.coreTokens.size, tokenCount);
      if (maxSize === 0 || Math.min(target.coreTokens.size, tokenCount) / maxSize < 0.75) continue;
      if (target.brand !== cluster.brand || !canMergeCompileClusters(target, cluster)) continue;
      if (!arePrepStatesCompatible(target.prepState, cluster.prepState) || !areFoodGroupMasksCompatible(target.foodGroups, cluster.foodGroups)) continue;
      if (jaccardSimilarity(target.coreTokens, cluster.coreTokens) < 0.75 || !areMacrosSimilar(target.rep, cluster.rep)) continue;
      matchedIdx = idx;
      break;
    }

    if (matchedIdx !== -1) { mergeCompileClusters(passCClusters[matchedIdx], cluster); indexClusterTokens(matchedIdx, passCClusters[matchedIdx]); }
    else { const newIdx = passCClusters.length; passCClusters.push(cluster); indexClusterTokens(newIdx, cluster); }
  }

  passCClusters.sort((a, b) => a.firstIndex - b.firstIndex);
  const foods: CatalogFoodInput[] = [];
  const legacyAliases = new Map<string, string>();
  for (const cluster of passCClusters) {
    const sorted = [...cluster.members].sort((a, b) => compareCandidatePriority(a.item, b.item) || a.index - b.index);
    const winner = sorted[0].item;
    const losers = sorted.slice(1).map((m) => m.item);
    const mergedServingOptions = mergeServingOptions(winner.servingOptions, ...losers.map((l) => l.servingOptions));
    const mergedAliases = mergeAliases(winner.name, winner.aliases, losers);
    const legacyIdSet = new Set<string>();
    const addLegacy = (id?: string) => {
      const t = (id || '').trim();
      if (!t || t === winner.id) return;
      legacyIdSet.add(t); legacyAliases.set(t, winner.id);
    };
    winner.legacyIds?.forEach(addLegacy);
    for (const l of losers) { addLegacy(l.id); l.legacyIds?.forEach(addLegacy); }
    foods.push({
      ...winner, barcode: winner.barcode ?? cluster.barcode ?? null,
      ...(mergedServingOptions ? { servingOptions: mergedServingOptions } : {}),
      ...(mergedAliases ? { aliases: mergedAliases } : {}),
      ...(legacyIdSet.size > 0 ? { legacyIds: Array.from(legacyIdSet) } : {}),
    });
  }
  return { foods, legacyAliases };
}

interface SearchSlot {
  item: FoodItem; canonicalId: string; barcode: string | null; canonicalKey: string;
  brand: string; prepState: PrepState; coreKey: string; tier: 1 | 2 | 3 | 4; isCustom: boolean;
}

const buildCoreKeyFromCanonical = (canonicalKey: string): string =>
  Array.from(extractCoreTokensFromCanonical(canonicalKey)).sort().join(' ');

function pushSlotIndex(map: Map<string, number[]>, key: string, idx: number): void {
  if (!key) return;
  const list = map.get(key);
  if (list) { if (!list.includes(idx)) list.push(idx); }
  else map.set(key, [idx]);
}

function canCollapseSearchItems(existing: SearchSlot, incoming: SearchSlot, kind: 'id' | 'barcode' | 'canonicalKey' | 'unbrandedCore'): boolean {
  if (existing.item.id === incoming.item.id) return true;
  if ((existing.isCustom !== incoming.isCustom && existing.brand !== incoming.brand) || (existing.isCustom && incoming.isCustom)) return false;
  if (kind === 'id' || kind === 'barcode') return true;
  if (!arePrepStatesCompatible(existing.prepState, incoming.prepState)) return false;
  if (kind === 'canonicalKey') return true;
  if (existing.brand !== '' || incoming.brand !== '') return false;
  return (existing.tier <= 2 || incoming.tier <= 2) && (existing.tier >= 3 || incoming.tier >= 3) && areMacrosSimilar(existing.item, incoming.item);
}

/** Fast runtime deduplicator for search results preserving winner order and protecting custom foods. */
export function deduplicateSearchResults(items: FoodItem[], aliasMap?: Map<string, string>): FoodItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const slots: SearchSlot[] = [];
  const byId = new Map<string, number[]>(), byBarcode = new Map<string, number[]>();
  const byKey = new Map<string, number[]>(), byCore = new Map<string, number[]>();

  const registerSlot = (idx: number, s: SearchSlot) => {
    pushSlotIndex(byId, s.canonicalId, idx);
    if (s.barcode) pushSlotIndex(byBarcode, s.barcode, idx);
    if (s.canonicalKey) pushSlotIndex(byKey, s.canonicalKey, idx);
    if (s.brand === '' && s.coreKey) pushSlotIndex(byCore, s.coreKey, idx);
  };
  const findMatch = (cands: number[] | undefined, incoming: SearchSlot, kind: 'id' | 'barcode' | 'canonicalKey' | 'unbrandedCore'): number => {
    if (!cands) return -1;
    for (const idx of cands) if (canCollapseSearchItems(slots[idx], incoming, kind)) return idx;
    return -1;
  };

  for (const item of items) {
    const canonicalKey = buildCanonicalFoodKey(item.name, item.brand);
    const brand = normalizeBrand(item.brand);
    const incoming: SearchSlot = {
      item, canonicalId: aliasMap?.get(item.id) ?? item.id, barcode: normalizeBarcode(item.barcode),
      canonicalKey, brand, prepState: extractPrepState(item.name),
      coreKey: brand === '' ? buildCoreKeyFromCanonical(canonicalKey) : '',
      tier: getAccuracyTier(item), isCustom: isCustomFood(item),
    };

    let matchedIdx = findMatch(byId.get(incoming.canonicalId), incoming, 'id');
    if (matchedIdx === -1 && incoming.barcode) matchedIdx = findMatch(byBarcode.get(incoming.barcode), incoming, 'barcode');
    if (matchedIdx === -1 && incoming.canonicalKey) matchedIdx = findMatch(byKey.get(incoming.canonicalKey), incoming, 'canonicalKey');
    if (matchedIdx === -1 && incoming.brand === '' && incoming.coreKey) matchedIdx = findMatch(byCore.get(incoming.coreKey), incoming, 'unbrandedCore');

    if (matchedIdx !== -1) {
      const existing = slots[matchedIdx];
      const incomingWins =
        existing.isCustom && !incoming.isCustom ? false
        : !existing.isCustom && incoming.isCustom ? true
        : compareCandidatePriority(incoming.item, existing.item, existing.canonicalId) < 0;
      const win = incomingWins ? incoming : existing;
      const lose = incomingWins ? existing : incoming;
      const mergedServingOptions = mergeServingOptions(win.item.servingOptions, lose.item.servingOptions);
      const mergedAliases = mergeAliases(win.item.name, win.item.aliases, [lose.item]);
      const updated: SearchSlot = {
        ...win, barcode: win.barcode ?? lose.barcode,
        item: {
          ...win.item, barcode: win.item.barcode ?? lose.item.barcode ?? null,
          ...(mergedServingOptions ? { servingOptions: mergedServingOptions } : {}),
          ...(mergedAliases ? { aliases: mergedAliases } : {}),
        },
      };
      slots[matchedIdx] = updated;
      registerSlot(matchedIdx, updated);
      if (lose.canonicalId && lose.canonicalId !== updated.canonicalId) pushSlotIndex(byId, lose.canonicalId, matchedIdx);
      if (lose.barcode && lose.barcode !== updated.barcode) pushSlotIndex(byBarcode, lose.barcode, matchedIdx);
    } else {
      const newIdx = slots.length;
      slots.push(incoming);
      registerSlot(newIdx, incoming);
    }
  }
  return slots.map((s) => s.item);
}
