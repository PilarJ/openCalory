// @vitest-environment node
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  computeMacroCalories,
  formatPortionUnit,
  scaleFoodByOption,
  scaleNutrition,
} from '@/lib/nutrition/scaling';
import { aggregateDailySummary } from '@/lib/nutrition/daily-summary';
import { computeRangeAnalytics, computeNutrientContributors } from '@/lib/nutrition/analytics';
import {
  buildWeeklyCheckInProposal,
  computeAdaptiveTdee,
  computeEmaTrendSeries,
  resolveDailyWeights,
} from '@/lib/nutrition/adaptive-tdee';
import { calculateMifflinStJeorTargets, resolveGoalsForDate } from '@/lib/nutrition/goals';
import {
  cmToFeetInches,
  feetInchesToCm,
  kgToLb,
  lbToKg,
} from '@/lib/nutrition/unit-conversion';
import { normalizeMealCategory, resolveNewMealSlot } from '@/lib/nutrition/meal-category';
import type { FoodItem, FoodLogEntry, UserGoals, WeightLogEntry } from '@/types/nutrition';

const arbMacro = fc.double({ min: 0, max: 500, noNaN: true });

const arbLogEntry = (dateArb: fc.Arbitrary<string>): fc.Arbitrary<FoodLogEntry> =>
  fc.record({
    id: fc.uuid(),
    date: dateArb,
    mealSlot: fc.constantFrom('breakfast', 'lunch', 'dinner', 'snack'),
    foodId: fc.constantFrom('egg', 'rice', 'chicken', 'oats', 'salmon'),
    name: fc.constantFrom('Egg', 'Rice', 'Chicken', 'Oats', 'Salmon'),
    source: fc.constant('catalog' as const),
    amount: fc.double({ min: 1, max: 500, noNaN: true }),
    unit: fc.constant('g'),
    createdAt: fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
    nutritionSnapshot: fc.record({
      calories: fc.double({ min: 0, max: 2000, noNaN: true }),
      protein: arbMacro,
      carbs: arbMacro,
      fat: arbMacro,
      fiber: fc.double({ min: 0, max: 100, noNaN: true }),
      micros: fc.record({
        sodiumMg: fc.double({ min: 0, max: 3000, noNaN: true }),
        potassiumMg: fc.double({ min: 0, max: 4000, noNaN: true }),
        sugarG: fc.double({ min: 0, max: 150, noNaN: true }),
      }),
    }),
  });

const baseGoals: UserGoals = {
  id: 'active',
  dailyCalories: 2200,
  proteinG: 160,
  carbsG: 220,
  fatG: 70,
  fiberG: 30,
  micronutrientTargets: { sodiumMg: 2300, potassiumMg: 3400 },
  mealSlots: [],
  targetMode: 'calculator',
  updatedAt: 1_700_000_000_000,
};

describe('Nutrition, scaling, analytics, TDEE & units property invariants', () => {
  it('scaleNutrition is monotonic in amount, returns 0 for <=0 or non-finite, and never emits NaN', () => {
    fc.assert(
      fc.property(
        fc.record({
          calories: arbMacro,
          protein: arbMacro,
          carbs: arbMacro,
          fat: arbMacro,
          fiber: arbMacro,
        }),
        fc.constantFrom('per100g', 'per100ml', 'perServing') as fc.Arbitrary<'per100g' | 'per100ml' | 'perServing'>,
        fc.double({ min: 0.1, max: 500, noNaN: true }),
        fc.double({ min: 0.1, max: 500, noNaN: true }),
        (macros, basis, a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const rLo = scaleNutrition(macros, { sodiumMg: 100 }, basis, lo);
          const rHi = scaleNutrition(macros, { sodiumMg: 100 }, basis, hi);
          expect(rHi.macros.calories).toBeGreaterThanOrEqual(rLo.macros.calories);
          expect(rHi.macros.protein).toBeGreaterThanOrEqual(rLo.macros.protein);
          expect(rHi.micros.sodiumMg ?? 0).toBeGreaterThanOrEqual(rLo.micros.sodiumMg ?? 0);

          const rZero = scaleNutrition(macros, { sodiumMg: 100 }, basis, 0);
          expect(rZero.macros.calories).toBe(0);
          const rNaN = scaleNutrition(macros, { sodiumMg: 100 }, basis, Number.NaN);
          expect(rNaN.macros.calories).toBe(0);
        }
      ),
      { numRuns: 150 }
    );
  });

  it('scaleFoodByOption perServing gram totals match servingWeightGrams * amount (regression #e681688 & #51f51a1)', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 10, max: 400, noNaN: true }),
        fc.double({ min: 0.25, max: 10, noNaN: true }),
        (weightGrams, servings) => {
          const food: FoodItem = {
            id: 'test-serving',
            name: 'Protein Bar',
            source: 'custom_food',
            basis: 'perServing',
            servingSize: 1,
            servingUnit: 'bar',
            servingWeightGrams: weightGrams,
            nutrientsPerBasis: { calories: 200, protein: 20, carbs: 20, fat: 6, fiber: 4 },
            micronutrientsPerBasis: {},
            updatedAt: 1_700_000_000_000,
          };
          const res = scaleFoodByOption(food, servings, {
            id: 'bar',
            label: `bar (${weightGrams}g)`,
            unit: 'bar',
            grams: weightGrams,
            defaultAmount: 1,
          });
          expect(res.effectiveGrams).toBeCloseTo(servings * weightGrams, 1);
          expect(res.macros.calories).toBeCloseTo(200 * servings, 1);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('computeMacroCalories matches 4P+4C+9F and clamps invalid values to 0', () => {
    fc.assert(
      fc.property(arbMacro, arbMacro, arbMacro, (p, c, f) => {
        const kcal = computeMacroCalories(p, c, f);
        expect(kcal).toBeCloseTo(4 * p + 4 * c + 9 * f, 1);
        expect(computeMacroCalories(-10, Number.NaN, Number.POSITIVE_INFINITY)).toBe(0);
      }),
      { numRuns: 100 }
    );
  });

  it('formatPortionUnit keeps metric/spoon units invariant and handles singular/plural cleanly', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 100, noNaN: true }), (amt) => {
        for (const u of ['g', 'ml', 'oz', 'fl oz', 'tbsp', 'tsp']) {
          expect(formatPortionUnit(amt, u)).toBe(u);
        }
        expect(formatPortionUnit(1, 'pcs')).toBe('pc');
        expect(formatPortionUnit(2, 'pc')).toBe('pcs');
      }),
      { numRuns: 50 }
    );
  });

  it('aggregateDailySummary is permutation-invariant, bounded, and preserves Net Carbs & K:Na invariants', () => {
    fc.assert(
      fc.property(
        fc.array(arbLogEntry(fc.constant('2026-11-15')), { maxLength: 15 }),
        (logs) => {
          const s1 = aggregateDailySummary(logs, baseGoals);
          const s2 = aggregateDailySummary([...logs].reverse(), baseGoals);

          expect(s1.calories.consumed).toBe(s2.calories.consumed);
          expect(s1.protein.consumed).toBe(s2.protein.consumed);
          expect(s1.carbs.consumed).toBe(s2.carbs.consumed);
          expect(s1.fat.consumed).toBe(s2.fat.consumed);
          expect(s1.fiber.consumed).toBe(s2.fiber.consumed);
          expect(s1.netCarbsG).toBe(s2.netCarbsG);

          expect(s1.calories.percent).toBeGreaterThanOrEqual(0);
          expect(s1.calories.percent).toBeLessThanOrEqual(100);
          expect(s1.netCarbsG).toBeGreaterThanOrEqual(0);
          expect(s1.logsCount).toBe(logs.length);

          const na = s1.micros.sodiumMg.consumed;
          if (na === 0) {
            expect(s1.potassiumSodiumRatio).toBeNull();
          } else {
            expect(s1.potassiumSodiumRatio).not.toBeNull();
            expect(Number.isFinite(s1.potassiumSodiumRatio!)).toBe(true);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('computeRangeAnalytics keeps exact day count, excludes unlogged days from averages, and handles contributors', () => {
    const dates = Array.from({ length: 14 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
    fc.assert(
      fc.property(
        fc.array(arbLogEntry(fc.constantFrom(...dates)), { maxLength: 25 }),
        fc.constantFrom(7, 14, 30) as fc.Arbitrary<7 | 14 | 30>,
        (logs, rangeDays) => {
          const analytics = computeRangeAnalytics(logs, baseGoals, '2026-11-14', rangeDays, 75);
          expect(analytics.days.length).toBe(rangeDays);
          const loggedDays = analytics.days.filter((d) => d.logged);
          if (loggedDays.length === 0) {
            expect(analytics.avgCalories).toBe(0);
          } else {
            const expectedAvg =
              loggedDays.reduce((s, d) => s + d.calories, 0) / loggedDays.length;
            expect(analytics.avgCalories).toBeCloseTo(expectedAvg, 6);
          }
          const contribs = computeNutrientContributors(logs, 'protein', 3);
          for (let i = 1; i < contribs.length; i++) {
            expect(contribs[i - 1].amount).toBeGreaterThanOrEqual(contribs[i].amount);
          }
        }
      ),
      { numRuns: 80 }
    );
  });

  it('EMA trend stays within [min(scale), max(scale)] and adaptive TDEE / weekly check-in stay clamped', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dayOffset: fc.integer({ min: 0, max: 20 }),
            weightKg: fc.double({ min: 45, max: 140, noNaN: true }),
            createdAt: fc.integer({ min: 1, max: 1000 }),
          }),
          { minLength: 1, maxLength: 25 }
        ),
        (raw) => {
          const entries: WeightLogEntry[] = raw.map((r, i) => ({
            id: `w_${i}`,
            date: `2026-11-${String(r.dayOffset + 1).padStart(2, '0')}`,
            weightKg: r.weightKg,
            recordedAt: new Date(1_700_000_000_000 + r.createdAt * 1000).toISOString(),
            createdAt: r.createdAt,
            updatedAt: r.createdAt,
            source: 'manual',
          }));
          const daily = resolveDailyWeights(entries);
          for (let i = 1; i < daily.length; i++) {
            expect(daily[i - 1].date < daily[i].date).toBe(true);
          }
          const ema = computeEmaTrendSeries(daily);
          const minW = Math.min(...daily.map((d) => d.scaleKg));
          const maxW = Math.max(...daily.map((d) => d.scaleKg));
          for (const pt of ema) {
            expect(pt.trendKg).toBeGreaterThanOrEqual(minW - 1e-6);
            expect(pt.trendKg).toBeLessThanOrEqual(maxW + 1e-6);
          }

          const foodLogs: FoodLogEntry[] = Array.from({ length: 14 }, (_, d) => ({
            id: `fl_${d}`,
            date: `2026-11-${String(d + 1).padStart(2, '0')}`,
            mealSlot: 'lunch',
            foodId: 'f',
            name: 'Meal',
            source: 'catalog',
            amount: 100,
            unit: 'g',
            createdAt: d + 1,
            nutritionSnapshot: { calories: 2100, protein: 150, carbs: 200, fat: 70, fiber: 30, micros: {} },
          }));

          const tdee = computeAdaptiveTdee({
            foodLogs,
            weights: entries,
            goals: baseGoals,
            today: '2026-11-21',
          });
          if (tdee.observedTdee !== null) {
            expect(tdee.observedTdee).toBeGreaterThanOrEqual(1000);
            expect(tdee.observedTdee).toBeLessThanOrEqual(6000);
          }
          const proposal = buildWeeklyCheckInProposal(baseGoals, tdee, Date.UTC(2026, 10, 21));
          if (proposal) {
            expect(Math.abs(proposal.deltaCalories)).toBeLessThanOrEqual(200);
            expect(proposal.proposedCalories).toBeGreaterThanOrEqual(500);
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it('unit conversion round-trips accurately and Mifflin-St Jeor + meal slots obey bounds', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 300, noNaN: true }),
        fc.integer({ min: 100, max: 230 }),
        fc.integer({ min: 0, max: 23 }),
        (kg, cm, hour) => {
          expect(lbToKg(kgToLb(kg))).toBeCloseTo(kg, 6);
          const { feet, inches } = cmToFeetInches(cm);
          expect(inches).toBeGreaterThanOrEqual(0);
          expect(inches).toBeLessThan(12);
          expect(Math.abs(feetInchesToCm(feet, inches) - cm)).toBeLessThanOrEqual(1.3);

          const mifflin = calculateMifflinStJeorTargets({
            sex: hour % 2 === 0 ? 'male' : 'female',
            age: 30,
            weightKg: kg,
            heightCm: cm,
            activityMultiplier: 1.55,
            goalDeltaKcal: -500,
            proteinPerKg: 2.0,
          });
          expect(mifflin.dailyCalories).toBeGreaterThanOrEqual(500);
          expect(mifflin.proteinG).toBeGreaterThanOrEqual(0);
          expect(mifflin.carbsG).toBeGreaterThanOrEqual(0);
          expect(mifflin.fatG).toBeGreaterThanOrEqual(0);

          const d = new Date(2026, 10, 15, hour, 30, 0);
          const slot = resolveNewMealSlot(undefined, d.getTime());
          expect(['breakfast', 'lunch', 'dinner', 'snack']).toContain(slot);
          expect(normalizeMealCategory('snacks')).toBe('snack');
          expect(resolveGoalsForDate(baseGoals, '2026-11-15').dailyCalories).toBe(2200);
        }
      ),
      { numRuns: 100 }
    );
  });
});
