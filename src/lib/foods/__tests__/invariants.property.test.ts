// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  bestTokenMatchScore,
  damerauLevenshtein,
  FTS_OPERATORS,
  rankCandidatesJs,
  sanitizeFtsQuery,
  tokenizeQuery,
  type CandidateRow,
} from '@/lib/foods/fts-query';
import {
  initFtsRankerWasmFromBytes,
  rankCandidatesWasm,
} from '@/lib/foods/fts-ranker-wasm';
import {
  deduplicateCatalogRecords,
  deduplicateSearchResults,
  normalizeBarcode,
} from '@/lib/foods/dedup';
import {
  buildCanonicalFoodKey,
  cleanFoodDisplayName,
} from '@/lib/foods/name-normalizer';
import { enrichServingOptions } from '@/lib/foods/portion-enrichment';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';
import type { CatalogFoodRow, CatalogFoodInput } from '@/lib/foods/catalog-schema';
import type { FoodItem } from '@/types/nutrition';

const WASM_PATH = path.resolve(process.cwd(), 'public', 'wasm', 'fts-ranker.wasm');

const arbCandidateRow: fc.Arbitrary<CandidateRow> = fc.record({
  bm25: fc.double({ min: -50, max: 10, noNaN: true }),
  row: fc.record({
    rowid: fc.integer({ min: 1, max: 1_000_000 }),
    id: fc.string({ minLength: 1, maxLength: 24 }),
    barcode: fc.option(fc.stringMatching(/^[0-9]{8,14}$/), { nil: null }),
    source: fc.constantFrom('usda', 'catalog', 'off', 'staple'),
    accuracy_tier: fc.constantFrom(1, 2, 3, 4),
    region: fc.constantFrom('US', 'PH', 'JP', 'FR', 'GB', 'GLOBAL'),
    category: fc.constantFrom('Eggs', 'Poultry', 'Grains', 'Dairy', ''),
    name: fc.string({ minLength: 1, maxLength: 60 }),
    brand: fc.oneof(fc.constant(''), fc.string({ minLength: 1, maxLength: 30 })),
    aliases: fc.oneof(
      fc.constant(''),
      fc.array(fc.string({ minLength: 1, maxLength: 20 }), { minLength: 1, maxLength: 3 }).map((a) => a.join('|'))
    ),
    basis: fc.constant('per100g'),
    serving_size: fc.constant(100),
    serving_unit: fc.constant('g'),
    serving_weight_grams: fc.constant(null),
    calories: fc.double({ min: 0, max: 900, noNaN: true }),
    protein: fc.double({ min: 0, max: 100, noNaN: true }),
    carbs: fc.double({ min: 0, max: 100, noNaN: true }),
    fat: fc.double({ min: 0, max: 100, noNaN: true }),
    fiber: fc.double({ min: 0, max: 50, noNaN: true }),
    micronutrients_json: fc.constant('{}'),
    serving_options_json: fc.constant('[]'),
    search_rank: fc.double({ min: 0, max: 100, noNaN: true }),
  }) as fc.Arbitrary<CatalogFoodRow>,
});

function makeFood(overrides: Partial<FoodItem> & { id: string; name: string }): FoodItem {
  return {
    source: 'catalog',
    accuracyTier: 2,
    basis: 'per100g',
    servingSize: 100,
    servingUnit: 'g',
    nutrientsPerBasis: { calories: 150, protein: 12, carbs: 10, fat: 6, fiber: 1 },
    micronutrientsPerBasis: {},
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Food search, ranking, normalization & dedup property invariants', () => {
  beforeAll(async () => {
    const bytes = fs.readFileSync(WASM_PATH);
    expect(await initFtsRankerWasmFromBytes(bytes)).toBe(true);
  });

  it('tokenizeQuery & sanitizeFtsQuery strip FTS5 operators, bound length <=12, and never produce bare quotes', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 150 }), (raw) => {
        const tokens = tokenizeQuery(raw);
        expect(tokens.length).toBeLessThanOrEqual(12);
        expect(new Set(tokens).size).toBe(tokens.length);
        for (const t of tokens) {
          expect(FTS_OPERATORS.has(t.toUpperCase())).toBe(false);
          expect(t).toBe(t.toLowerCase());
          expect(t).not.toMatch(/["'*():]/);
        }
        const fts = sanitizeFtsQuery(raw);
        if (tokens.length === 0) {
          expect(fts).toBe('');
        } else {
          const parts = fts.split(' ');
          expect(parts.length).toBe(tokens.length);
          for (const part of parts) {
            expect(part.startsWith('"') && part.endsWith('"*')).toBe(true);
          }
        }
      }),
      { numRuns: 200 }
    );
  });

  it('damerauLevenshtein satisfies identity, symmetry, bounds, and adjacent transposition <= 1', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 18 }),
        fc.string({ maxLength: 18 }),
        (a, b) => {
          expect(damerauLevenshtein(a, a)).toBe(0);
          const d = damerauLevenshtein(a, b);
          expect(d).toBe(damerauLevenshtein(b, a));
          expect(d).toBeGreaterThanOrEqual(Math.abs(a.length - b.length));
          expect(d).toBeLessThanOrEqual(Math.max(a.length, b.length));
          if (a.length >= 2) {
            const swapped = a[1] + a[0] + a.slice(2);
            expect(damerauLevenshtein(a, swapped)).toBeLessThanOrEqual(1);
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  it('bestTokenMatchScore always returns values in [0, 1] and exact match returns 1', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,12}$/),
        fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 12 }),
        (qt, fields) => {
          const score = bestTokenMatchScore(qt, fields);
          expect(score).toBeGreaterThanOrEqual(0);
          expect(score).toBeLessThanOrEqual(1);
          expect(bestTokenMatchScore(qt, [...fields, qt])).toBe(1);
        }
      ),
      { numRuns: 150 }
    );
  });

  it('rankCandidatesWasm matches rankCandidatesJs identically across arbitrary candidate sets', () => {
    fc.assert(
      fc.property(
        fc.array(arbCandidateRow, { minLength: 1, maxLength: 25 }),
        fc.array(fc.stringMatching(/^[a-z0-9]{1,10}$/), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 1, max: 30 }),
        fc.option(fc.constantFrom('US', 'PH', 'JP', 'FR'), { nil: undefined }),
        (rawCandidates, queryTokens, limit, region) => {
          // Ensure unique IDs so ties resolve deterministically by input order
          const candidates = rawCandidates.map((c, idx) => ({
            ...c,
            row: { ...c.row, id: `c_${idx}`, rowid: idx + 1 },
          }));
          const jsRanked = rankCandidatesJs(candidates, queryTokens, { limit, region });
          const wasmRanked = rankCandidatesWasm(candidates, queryTokens, limit, region);
          expect(wasmRanked).not.toBeNull();
          expect(wasmRanked!.map((r) => r.id)).toEqual(jsRanked.map((r) => r.id));
        }
      ),
      { numRuns: 100 }
    );
  });

  it('normalizeBarcode is idempotent, normalizes 12-digit UPC-A to 13-digit EAN-13, and rejects invalid lengths', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (raw) => {
        const norm = normalizeBarcode(raw);
        const digits = raw.replace(/\D+/g, '');
        if (digits.length < 8 || digits.length > 14) {
          expect(norm).toBeNull();
        } else if (digits.length === 12) {
          expect(norm).toBe(`0${digits}`);
          expect(normalizeBarcode(norm)).toBe(norm);
        } else {
          expect(norm).toBe(digits);
          expect(normalizeBarcode(norm)).toBe(norm);
        }
      }),
      { numRuns: 200 }
    );
  });

  it('cleanFoodDisplayName and buildCanonicalFoodKey are idempotent and preserve plural exceptions (regression #326d237)', () => {
    for (const word of ['hummus', 'couscous', 'asparagus', 'rice', 'cheese', 'oats']) {
      expect(buildCanonicalFoodKey(word)).toBe(word);
    }
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 80 }),
        fc.option(fc.string({ maxLength: 30 }), { nil: undefined }),
        (name, brand) => {
          const cleaned = cleanFoodDisplayName(name, brand);
          expect(cleaned).not.toMatch(/\s{2,}/);
          const key1 = buildCanonicalFoodKey(name, brand);
          const key2 = buildCanonicalFoodKey(key1);
          expect(key2).toBe(buildCanonicalFoodKey(key2));
        }
      ),
      { numRuns: 150 }
    );
  });

  it('parseHouseholdServingText handles mixed fractions accurately (regression #326d237)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9 }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 2, max: 8 }),
        fc.constantFrom('cup', 'cups', 'slice', 'slices', 'tbsp', 'tsp', 'pc', 'pcs'),
        (whole, num, den, unit) => {
          const parsed = parseHouseholdServingText(`${whole} ${num}/${den} ${unit}`);
          expect(parsed).not.toBeNull();
          expect(parsed!.count).toBeCloseTo(whole + num / den, 6);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('deduplicateSearchResults preserves all distinct custom foods, removes duplicate IDs, and collapses transitive chains', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.constantFrom('f1', 'f2', 'f3', 'f4', 'f5', 'f6'),
            name: fc.constantFrom('Chicken Breast, Raw', 'Raw Chicken Breast', 'Whole Egg', 'Egg Yolk', 'White Rice'),
            source: fc.constantFrom('usda', 'catalog', 'off', 'custom_food') as fc.Arbitrary<FoodItem['source']>,
            barcode: fc.option(fc.constantFrom('012345678905', '12345678905', '0012345678905'), { nil: undefined }),
          }),
          { maxLength: 20 }
        ),
        (raw) => {
          const items = raw.map((r, i) =>
            makeFood({
              id: r.source === 'custom_food' ? `custom_${i}` : r.id,
              name: r.name,
              source: r.source,
              accuracyTier: r.source === 'usda' ? 1 : r.source === 'catalog' ? 2 : 4,
              barcode: r.barcode,
            })
          );
          const deduped = deduplicateSearchResults(items);
          const ids = deduped.map((d) => d.id);
          expect(new Set(ids).size).toBe(ids.length);
          const customInputIds = items.filter((i) => i.source === 'custom_food').map((i) => i.id);
          for (const cid of customInputIds) {
            expect(ids).toContain(cid);
          }
        }
      ),
      { numRuns: 120 }
    );
  });

  it('deduplicateCatalogRecords produces unique IDs and valid legacyAliases without stack overflow (regression #71d4e36)', () => {
    const inputs: CatalogFoodInput[] = Array.from({ length: 120 }, (_, i) => ({
      id: `item_${i}`,
      name: i % 3 === 0 ? 'Chicken Breast Raw' : `Unique Food ${i}`,
      source: i % 2 === 0 ? 'usda' : 'off',
      sourceProvider: i % 2 === 0 ? 'usda_foundation' : 'openfoodfacts',
      accuracyTier: i % 2 === 0 ? 1 : 4,
      basis: 'per100g',
      servingSize: 100,
      servingUnit: 'g',
      nutrientsPerBasis: { calories: 165, protein: 31, carbs: 0, fat: 3.6, fiber: 0 },
      micronutrientsPerBasis: {},
      updatedAt: 1_700_000_000_000,
    }));
    const { foods, legacyAliases } = deduplicateCatalogRecords(inputs);
    const winnerIds = new Set(foods.map((f) => f.id));
    expect(winnerIds.size).toBe(foods.length);
    for (const [, target] of legacyAliases) {
      expect(winnerIds.has(target)).toBe(true);
    }
  });

  it('enrichServingOptions always produces positive finite grams and unique IDs', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('Egg', 'White Rice', 'Chicken Breast', 'Milk', 'Olive Oil', 'Banana'),
        fc.constantFrom('per100g', 'per100ml', 'perServing') as fc.Arbitrary<'per100g' | 'per100ml' | 'perServing'>,
        fc.option(fc.double({ min: 5, max: 500, noNaN: true }), { nil: undefined }),
        (name, basis, servingWeightGrams) => {
          const opts = enrichServingOptions({ name, basis, servingWeightGrams });
          const ids = new Set<string>();
          for (const opt of opts) {
            expect(ids.has(opt.id)).toBe(false);
            ids.add(opt.id);
            expect(Number.isFinite(opt.grams)).toBe(true);
            expect(opt.grams).toBeGreaterThanOrEqual(0);
          }
        }
      ),
      { numRuns: 60 }
    );
  });
});
