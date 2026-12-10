import { FoodItemSchema } from '@/lib/db/backup';
import { enrichServingOptions } from '@/lib/foods/portion-enrichment';
import type { FoodItem, FoodServingOption, Micronutrients, NutritionBasis } from '@/types/nutrition';

export interface ParseFoodOptions { defaultRegion?: string; defaultSource?: FoodItem['source']; }
export interface ParseFoodResult { items: FoodItem[]; errors: string[]; }

const VALID_SOURCES = new Set<FoodItem['source']>([
  'staple', 'usda', 'off', 'catalog', 'fatsecret', 'edamam', 'nutritionix', 'custom_barcode', 'custom_food',
]);
const MICRO_COLUMN_ENTRIES: ReadonlyArray<readonly [string, keyof Micronutrients]> = [
  ['sodiummg', 'sodiumMg'], ['sugarg', 'sugarG'], ['saturatedfatg', 'saturatedFatG'],
  ['cholesterolmg', 'cholesterolMg'], ['potassiummg', 'potassiumMg'], ['calciummg', 'calciumMg'], ['ironmg', 'ironMg'],
];
const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;
const normalizeHeaderKey = (h: string): string => h.trim().toLowerCase().replace(/[\s_-]+/g, '');
const isMetricOrImperialUnit = (u: string): boolean => ['g', 'ml', 'oz', 'fl oz'].includes(u.trim().toLowerCase());
const defaultUnitForBasis = (basis: NutritionBasis): string => basis === 'per100ml' ? 'ml' : basis === 'perServing' ? 'serving' : 'g';

function slugifyId(name: string, brand?: string): string {
  const raw = brand ? `${brand} ${name}` : name;
  let ascii = true;
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) >= 0x80) { ascii = false; break; }
  const norm = ascii ? raw.toLowerCase() : raw.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  return norm.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'food';
}

function parseBasis(raw: unknown): NutritionBasis | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (n === 'per100g' || n === '100g') return 'per100g';
  if (n === 'per100ml' || n === '100ml') return 'per100ml';
  if (n === 'perserving' || n === 'serving') return 'perServing';
  return null;
}

function parseNonNegativeNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

const parsePositiveNumber = (raw: unknown): number | null => {
  const n = parseNonNegativeNumber(raw);
  return n !== null && n > 0 ? n : null;
};

function dedupeId(rawId: string, prefix: string, name: string, brand: string | undefined, used: Set<string>): string {
  let id = rawId || `${prefix}:${slugifyId(name, brand)}`;
  if (used.has(id)) {
    let suffix = 2;
    while (used.has(`${id}-${suffix}`)) suffix++;
    id = `${id}-${suffix}`;
  }
  used.add(id);
  return id;
}

function buildInitialServingOptions(
  basis: NutritionBasis, servingSize: number, servingUnit: string,
  servingWeightGrams?: number, existingOptions?: FoodServingOption[]
): FoodServingOption[] | undefined {
  if (Array.isArray(existingOptions) && existingOptions.length > 0) return existingOptions;
  const unitClean = servingUnit.trim();
  if (unitClean && !isMetricOrImperialUnit(unitClean) && typeof servingWeightGrams === 'number' && Number.isFinite(servingWeightGrams) && servingWeightGrams > 0) {
    const baseUnit = basis === 'per100ml' ? 'ml' : 'g';
    const grams = round2(servingWeightGrams / (servingSize > 0 ? servingSize : 1));
    if (grams > 0) {
      return [{ id: unitClean.toLowerCase(), label: `${unitClean} (${grams}${baseUnit})`, unit: unitClean, grams, defaultAmount: servingSize > 0 ? servingSize : 1 }];
    }
  }
  return undefined;
}

/** Slice-based RFC-4180 CSV parser supporting quoted fields, embedded commas/newlines, and "" escapes. */
function parseRfc4180Rows(text: string): Array<{ rowNumber: number; fields: string[] }> {
  const cleanText = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const len = cleanText.length;
  const rows: Array<{ rowNumber: number; fields: string[] }> = [];
  let fields: string[] = [];
  let hasNonEmpty = false;
  let currentRowNumber = 1;
  let rowStartLine = 1;
  let i = 0;

  while (i < len) {
    let field = '';
    if (cleanText.charCodeAt(i) === 34) {
      i++;
      let segStart = i;
      while (i < len) {
        const qIdx = cleanText.indexOf('"', i);
        if (qIdx === -1) {
          for (let k = segStart; k < len; k++) if (cleanText.charCodeAt(k) === 10) currentRowNumber++;
          field += cleanText.slice(segStart);
          i = len;
          break;
        }
        for (let k = segStart; k < qIdx; k++) if (cleanText.charCodeAt(k) === 10) currentRowNumber++;
        field += cleanText.slice(segStart, qIdx);
        if (qIdx + 1 < len && cleanText.charCodeAt(qIdx + 1) === 34) {
          field += '"';
          i = qIdx + 2;
          segStart = i;
        } else {
          i = qIdx + 1;
          const tailStart = i;
          while (i < len && cleanText.charCodeAt(i) !== 44 && cleanText.charCodeAt(i) !== 13 && cleanText.charCodeAt(i) !== 10) i++;
          if (i > tailStart) field += cleanText.slice(tailStart, i);
          break;
        }
      }
    } else {
      const start = i;
      while (i < len && cleanText.charCodeAt(i) !== 44 && cleanText.charCodeAt(i) !== 13 && cleanText.charCodeAt(i) !== 10) i++;
      field = cleanText.slice(start, i);
    }

    fields.push(field);
    if (!hasNonEmpty && field.trim().length > 0) hasNonEmpty = true;

    if (i < len) {
      const delim = cleanText.charCodeAt(i);
      if (delim === 44) {
        i++;
        if (i === len) fields.push('');
      } else {
        i += delim === 13 && i + 1 < len && cleanText.charCodeAt(i + 1) === 10 ? 2 : 1;
        if (hasNonEmpty) rows.push({ rowNumber: rowStartLine, fields });
        fields = [];
        hasNonEmpty = false;
        currentRowNumber++;
        rowStartLine = currentRowNumber;
      }
    }
  }
  if (fields.length > 0 && hasNonEmpty) rows.push({ rowNumber: rowStartLine, fields });
  return rows;
}

export function parseFoodCsv(csvText: string, options?: ParseFoodOptions): ParseFoodResult {
  const items: FoodItem[] = [];
  const errors: string[] = [];
  if (!csvText || !csvText.trim()) return { items, errors: ['CSV input is empty'] };
  const parsedRows = parseRfc4180Rows(csvText);
  if (parsedRows.length === 0) return { items, errors: ['CSV input contains no rows'] };

  const colIndex = new Map<string, number>();
  parsedRows[0].fields.forEach((rawHeader, idx) => {
    const key = normalizeHeaderKey(rawHeader);
    if (key && !colIndex.has(key)) colIndex.set(key, idx);
  });

  const missingCols = ['name', 'calories', 'protein', 'carbs', 'fat'].filter((c) => !colIndex.has(c));
  if (missingCols.length > 0) return { items, errors: [`Row 1: missing required column(s): ${missingCols.join(', ')}`] };

  const defaultSource: FoodItem['source'] = options?.defaultSource && VALID_SOURCES.has(options.defaultSource) ? options.defaultSource : 'custom_food';
  const defaultRegion = options?.defaultRegion?.trim() || undefined;
  const usedIds = new Set<string>();
  const now = Date.now();
  const idx = (k: string) => colIndex.get(k) ?? -1;
  const [iName, iCal, iPro, iCarb, iFat, iFiber, iBasis, iUnit, iSize, iWeight, iBrand, iRegion, iCat, iBar, iAlias, iId] =
    ['name', 'calories', 'protein', 'carbs', 'fat', 'fiber', 'basis', 'servingunit', 'servingsize', 'servingweightgrams', 'brand', 'region', 'category', 'barcode', 'aliases', 'id'].map(idx);
  const activeMicroCols = MICRO_COLUMN_ENTRIES.map(([k, mk]) => ({ idx: idx(k), mk })).filter((e) => e.idx !== -1);
  const cell = (fields: string[], col: number): string => (col >= 0 && col < fields.length ? fields[col].trim() : '');

  for (let r = 1; r < parsedRows.length; r++) {
    const { rowNumber, fields } = parsedRows[r];
    const name = cell(fields, iName);
    if (!name) { errors.push(`Row ${rowNumber}: missing required "name"`); continue; }

    const calories = parseNonNegativeNumber(cell(fields, iCal));
    const protein = parseNonNegativeNumber(cell(fields, iPro));
    const carbs = parseNonNegativeNumber(cell(fields, iCarb));
    const fat = parseNonNegativeNumber(cell(fields, iFat));
    if (calories === null || protein === null || carbs === null || fat === null) {
      const bad = [calories === null && 'calories', protein === null && 'protein', carbs === null && 'carbs', fat === null && 'fat'].filter(Boolean);
      errors.push(`Row ${rowNumber}: invalid or negative required macro(s): ${bad.join(', ')}`);
      continue;
    }

    const fiberRaw = cell(fields, iFiber);
    const fiber = fiberRaw !== '' ? parseNonNegativeNumber(fiberRaw) : 0;
    if (fiber === null) { errors.push(`Row ${rowNumber}: invalid or negative "fiber"`); continue; }

    const basisRaw = cell(fields, iBasis);
    const basis: NutritionBasis | null = basisRaw !== '' ? parseBasis(basisRaw) : 'per100g';
    if (!basis) { errors.push(`Row ${rowNumber}: invalid "basis" ("${basisRaw}"); expected per100g, per100ml, or perServing`); continue; }

    const servingUnit = cell(fields, iUnit) || defaultUnitForBasis(basis);
    const sizeRaw = cell(fields, iSize);
    const servingSize = sizeRaw !== '' ? parsePositiveNumber(sizeRaw) : basis === 'perServing' ? 1 : 100;
    if (servingSize === null) { errors.push(`Row ${rowNumber}: invalid "servingSize"`); continue; }

    const weightRaw = cell(fields, iWeight);
    const servingWeightGrams = weightRaw !== '' ? parsePositiveNumber(weightRaw) : undefined;
    if (servingWeightGrams === null) { errors.push(`Row ${rowNumber}: invalid "servingWeightGrams"`); continue; }

    const brand = cell(fields, iBrand) || undefined;
    const region = cell(fields, iRegion) || defaultRegion;
    const category = cell(fields, iCat) || undefined;
    const barcode = cell(fields, iBar) || undefined;
    const aliasesRaw = cell(fields, iAlias);
    const aliases = aliasesRaw ? aliasesRaw.split(/[;|]/).map((a) => a.trim()).filter(Boolean) : undefined;

    const micronutrientsPerBasis: Micronutrients = {};
    for (let m = 0; m < activeMicroCols.length; m++) {
      const v = parseNonNegativeNumber(cell(fields, activeMicroCols[m].idx));
      if (v !== null) micronutrientsPerBasis[activeMicroCols[m].mk] = v;
    }

    const id = dedupeId(cell(fields, iId), 'csv', name, brand, usedIds);
    const servingOptions = enrichServingOptions({
      name, category, basis, servingWeightGrams,
      existingOptions: buildInitialServingOptions(basis, servingSize, servingUnit, servingWeightGrams),
    });

    items.push({
      id, source: defaultSource, name,
      ...(brand ? { brand } : {}), ...(region ? { region } : {}), ...(category ? { category } : {}),
      ...(barcode ? { barcode } : {}), ...(aliases?.length ? { aliases } : {}),
      basis, servingSize, servingUnit,
      ...(servingWeightGrams !== undefined ? { servingWeightGrams } : {}),
      servingOptions, nutrientsPerBasis: { calories, protein, carbs, fat, fiber },
      micronutrientsPerBasis, updatedAt: now,
    });
  }
  return { items, errors };
}

export function parseFoodJson(jsonText: string, options?: ParseFoodOptions): ParseFoodResult {
  const items: FoodItem[] = [];
  const errors: string[] = [];
  if (!jsonText || !jsonText.trim()) return { items, errors: ['JSON input is empty'] };

  let parsed: unknown;
  try { parsed = JSON.parse(jsonText); }
  catch (err) { return { items, errors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`] }; }

  const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const rawList = Array.isArray(parsed) ? parsed : Array.isArray(obj?.foods) ? obj.foods : Array.isArray(obj?.items) ? obj.items : null;
  if (!rawList) return { items, errors: ['JSON root must be an array or an object with a "foods" or "items" array'] };

  const defaultSource: FoodItem['source'] = options?.defaultSource && VALID_SOURCES.has(options.defaultSource) ? options.defaultSource : 'custom_food';
  const defaultRegion = options?.defaultRegion?.trim() || undefined;
  const usedIds = new Set<string>();
  const now = Date.now();

  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    const label = `Item ${i + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push(`${label}: expected a food object`); continue; }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) { errors.push(`${label}: missing required "name"`); continue; }

    const nObj = rec.nutrientsPerBasis && typeof rec.nutrientsPerBasis === 'object' && !Array.isArray(rec.nutrientsPerBasis)
      ? (rec.nutrientsPerBasis as Record<string, unknown>) : rec;
    const calories = parseNonNegativeNumber(nObj.calories);
    const protein = parseNonNegativeNumber(nObj.protein);
    const carbs = parseNonNegativeNumber(nObj.carbs);
    const fat = parseNonNegativeNumber(nObj.fat);
    if (calories === null || protein === null || carbs === null || fat === null) {
      const bad = [calories === null && 'calories', protein === null && 'protein', carbs === null && 'carbs', fat === null && 'fat'].filter(Boolean);
      errors.push(`${label}: invalid or negative required macro(s): ${bad.join(', ')}`);
      continue;
    }

    const fiber = nObj.fiber !== undefined && nObj.fiber !== null && nObj.fiber !== '' ? parseNonNegativeNumber(nObj.fiber) : 0;
    if (fiber === null) { errors.push(`${label}: invalid or negative "fiber"`); continue; }
    const basis = rec.basis !== undefined ? parseBasis(rec.basis) : 'per100g';
    if (!basis) { errors.push(`${label}: invalid "basis"`); continue; }
    const servingUnit = typeof rec.servingUnit === 'string' && rec.servingUnit.trim() ? rec.servingUnit.trim() : defaultUnitForBasis(basis);
    const servingSize = rec.servingSize !== undefined ? parsePositiveNumber(rec.servingSize) : basis === 'perServing' ? 1 : 100;
    if (servingSize === null) { errors.push(`${label}: invalid "servingSize"`); continue; }

    const servingWeightGrams = rec.servingWeightGrams !== undefined ? (parsePositiveNumber(rec.servingWeightGrams) ?? undefined) : undefined;
    const brand = typeof rec.brand === 'string' && rec.brand.trim() ? rec.brand.trim() : undefined;
    const region = typeof rec.region === 'string' && rec.region.trim() ? rec.region.trim() : defaultRegion;
    const category = typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : undefined;
    const barcode = typeof rec.barcode === 'string' && rec.barcode.trim() ? rec.barcode.trim() : rec.barcode === null ? null : undefined;
    const source: FoodItem['source'] = typeof rec.source === 'string' && VALID_SOURCES.has(rec.source as FoodItem['source']) ? (rec.source as FoodItem['source']) : defaultSource;
    const accuracyTier = rec.accuracyTier === 1 || rec.accuracyTier === 2 || rec.accuracyTier === 3 || rec.accuracyTier === 4 ? rec.accuracyTier : undefined;
    const aliases = Array.isArray(rec.aliases) ? rec.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim()) : undefined;

    const micronutrientsPerBasis: Micronutrients = {};
    if (rec.micronutrientsPerBasis && typeof rec.micronutrientsPerBasis === 'object' && !Array.isArray(rec.micronutrientsPerBasis)) {
      for (const [k, v] of Object.entries(rec.micronutrientsPerBasis as Record<string, unknown>)) {
        const pv = parseNonNegativeNumber(v);
        if (pv !== null) micronutrientsPerBasis[k] = pv;
      }
    }

    const id = dedupeId(typeof rec.id === 'string' ? rec.id.trim() : '', 'json', name, brand, usedIds);
    const existingOptions = Array.isArray(rec.servingOptions) ? (rec.servingOptions as FoodServingOption[]) : undefined;
    const servingOptions = enrichServingOptions({
      name, category, basis, servingWeightGrams,
      existingOptions: buildInitialServingOptions(basis, servingSize, servingUnit, servingWeightGrams, existingOptions),
    });

    const candidate: FoodItem = {
      id, source, name,
      ...(accuracyTier !== undefined ? { accuracyTier } : {}),
      ...(brand ? { brand } : {}), ...(region ? { region } : {}), ...(category ? { category } : {}),
      ...(barcode !== undefined ? { barcode } : {}), ...(aliases?.length ? { aliases } : {}),
      basis, servingSize, servingUnit, ...(servingWeightGrams !== undefined ? { servingWeightGrams } : {}),
      servingOptions, nutrientsPerBasis: { calories, protein, carbs, fat, fiber },
      micronutrientsPerBasis, updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now,
    };
    const validated = FoodItemSchema.safeParse(candidate);
    if (!validated.success) {
      errors.push(`${label}: schema validation failed (${validated.error.issues[0]?.message ?? 'invalid item'})`);
      continue;
    }
    items.push(validated.data);
  }
  return { items, errors };
}
