import { db } from '@/lib/db/opencalory-db';
import type { DailyMacroTargets, UserGoals, WeekdayKey } from '@/types/nutrition';

export const WEEKDAY_KEYS: WeekdayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const WEEKDAY_FROM_GET_DAY: WeekdayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export const DEFAULT_RDA_MICROS: Record<string, number> = {
  sodiumMg: 2300, potassiumMg: 3400, calciumMg: 1000, ironMg: 18, magnesiumMg: 400, zincMg: 11,
  vitaminAMcg: 900, vitaminCMg: 90, vitaminDMcg: 15, vitaminB6Mg: 1.7, vitaminB12Mcg: 2.4, folateMcg: 400,
};

export interface MifflinStJeorInput {
  sex: 'male' | 'female';
  age: number;
  weightKg: number;
  heightCm: number;
  activityMultiplier: number;
  goalDeltaKcal: number;
  proteinPerKg: number;
}

export const ACTIVITY_LEVELS = [
  { value: 1.2, label: 'Sedentary (desk job, minimal exercise)' },
  { value: 1.375, label: 'Lightly Active (1-3 days/week)' },
  { value: 1.55, label: 'Moderately Active (3-5 days/week)' },
  { value: 1.725, label: 'Very Active (6-7 days/week hard exercise)' },
  { value: 1.9, label: 'Extremely Active (endurance / heavy physical work)' },
];

export const GOAL_DELTAS = [
  { value: -500, label: 'Moderate Deficit (-500 kcal/day)' },
  { value: -300, label: 'Mild Deficit (-300 kcal/day)' },
  { value: 0, label: 'Maintenance (0 kcal/day)' },
  { value: 250, label: 'Lean Gain (+250 kcal/day)' },
  { value: 500, label: 'Surplus (+500 kcal/day)' },
];

const positiveOr = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

export function calculateMifflinStJeorTargets(
  input: MifflinStJeorInput,
): Pick<UserGoals, 'dailyCalories' | 'proteinG' | 'carbsG' | 'fatG' | 'fiberG'> {
  const weight = positiveOr(input.weightKg, 70);
  const height = positiveOr(input.heightCm, 170);
  const age = positiveOr(input.age, 30);
  const activity = positiveOr(input.activityMultiplier, 1.55);
  const delta = typeof input.goalDeltaKcal === 'number' && Number.isFinite(input.goalDeltaKcal) ? input.goalDeltaKcal : 0;
  const proteinPerKg = positiveOr(input.proteinPerKg, 2.0);

  const bmr = 10 * weight + 6.25 * height - 5 * age + (input.sex === 'male' ? 5 : -161);
  const dailyCalories = Math.round(Math.max(500, Math.max(0, bmr) * activity + delta));
  const proteinG = Math.round(Math.max(0, weight * proteinPerKg));
  const fatG = Math.round(Math.max(0, dailyCalories * 0.25) / 9);
  const carbsG = Math.round(Math.max(0, dailyCalories - proteinG * 4 - fatG * 9) / 4);
  return { dailyCalories, proteinG, carbsG, fatG, fiberG: Math.max(0, Math.round((dailyCalories / 1000) * 14)) };
}

export async function ensureDefaultUserGoals(): Promise<UserGoals> {
  const existing = await db.userGoals.get('active');
  if (existing) return existing;
  const defaultGoals: UserGoals = {
    id: 'active', dailyCalories: 2000, proteinG: 150, carbsG: 200, fatG: 65, fiberG: 30,
    micronutrientTargets: { ...DEFAULT_RDA_MICROS }, mealSlots: [], targetMode: 'calculator',
    goalDeltaKcal: 0, weightUnit: 'kg', updatedAt: 0,
  };
  await db.userGoals.put(defaultGoals);
  return defaultGoals;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SAKAMOTO_T = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];

/** Pure integer Sakamoto calendar algorithm (zero Date allocation, zero UTC drift). */
export function getWeekdayKey(isoDate: string): WeekdayKey {
  if (typeof isoDate === 'string') {
    const s = isoDate.trim();
    if (s.length === 10 && s.charCodeAt(4) === 45 && s.charCodeAt(7) === 45) {
      const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
      if (Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d) && m >= 1 && m <= 12) {
        const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
        if (d >= 1 && d <= (m === 2 && isLeap ? 29 : DAYS_IN_MONTH[m])) {
          const sy = m < 3 ? y - 1 : y;
          const dow = (sy + Math.floor(sy / 4) - Math.floor(sy / 100) + Math.floor(sy / 400) + SAKAMOTO_T[m - 1] + d) % 7;
          return WEEKDAY_FROM_GET_DAY[(dow + 7) % 7];
        }
      }
    }
  }
  return WEEKDAY_FROM_GET_DAY[new Date().getDay()];
}

export function resolveGoalsForDate(goals: UserGoals, isoDate: string): UserGoals {
  if (!goals.weeklyCyclingEnabled || !goals.weeklySchedule) return goals;
  const day = goals.weeklySchedule[getWeekdayKey(isoDate)];
  if (!day) return goals;
  return {
    ...goals,
    dailyCalories: Number.isFinite(day.calories) ? day.calories : goals.dailyCalories,
    proteinG: Number.isFinite(day.proteinG) ? day.proteinG : goals.proteinG,
    carbsG: Number.isFinite(day.carbsG) ? day.carbsG : goals.carbsG,
    fatG: Number.isFinite(day.fatG) ? day.fatG : goals.fatG,
    fiberG: Number.isFinite(day.fiberG) ? day.fiberG : goals.fiberG,
  };
}

export function computeWeeklyScheduleAverage(schedule: Record<WeekdayKey, DailyMacroTargets>): DailyMacroTargets {
  let calories = 0, proteinG = 0, carbsG = 0, fatG = 0, fiberG = 0;
  for (const key of WEEKDAY_KEYS) {
    const day = schedule[key];
    if (!day) continue;
    if (Number.isFinite(day.calories)) calories += day.calories;
    if (Number.isFinite(day.proteinG)) proteinG += day.proteinG;
    if (Number.isFinite(day.carbsG)) carbsG += day.carbsG;
    if (Number.isFinite(day.fatG)) fatG += day.fatG;
    if (Number.isFinite(day.fiberG)) fiberG += day.fiberG;
  }
  return {
    calories: Math.round(calories / 7), proteinG: Math.round(proteinG / 7),
    carbsG: Math.round(carbsG / 7), fatG: Math.round(fatG / 7), fiberG: Math.round(fiberG / 7),
  };
}

function scaleMacrosForDayCalories(base: DailyMacroTargets, targetCalories: number): DailyMacroTargets {
  const safeCalories = Math.max(0, Math.round(targetCalories));
  const safeBaseCal = Math.max(0, Math.round(base.calories || 0));
  const proteinG = Math.max(0, Math.round(base.proteinG || 0));
  if (safeCalories === safeBaseCal) {
    return {
      calories: safeBaseCal, proteinG,
      carbsG: Math.max(0, Math.round(base.carbsG || 0)),
      fatG: Math.max(0, Math.round(base.fatG || 0)),
      fiberG: Math.max(0, Math.round(base.fiberG || 0)),
    };
  }
  const remainingKcal = Math.max(0, safeCalories - proteinG * 4);
  const baseCarbsKcal = Math.max(0, (base.carbsG || 0) * 4);
  const baseNonProtein = baseCarbsKcal + Math.max(0, (base.fatG || 0) * 9);
  const carbsG = Math.max(0, Math.round((remainingKcal * (baseNonProtein > 0 ? baseCarbsKcal / baseNonProtein : 0.7)) / 4));
  const fatG = Math.max(0, Math.round((remainingKcal - carbsG * 4) / 9));
  const fiberG = safeBaseCal > 0
    ? Math.max(0, Math.round((safeCalories / safeBaseCal) * (base.fiberG || 0)))
    : Math.max(0, Math.round((safeCalories / 1000) * 14));
  return { calories: safeCalories, proteinG, carbsG, fatG, fiberG };
}

const CYCLING_PRESET_DELTAS: Record<'even' | 'weekend_plus_250' | 'training_split', Record<WeekdayKey, number>> = {
  even: { mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0 },
  weekend_plus_250: { mon: -100, tue: -100, wed: -100, thu: -100, fri: 250, sat: 250, sun: -100 },
  training_split: { mon: 150, tue: 150, wed: -200, thu: 150, fri: 150, sat: -200, sun: -200 },
};

export function buildCyclingPreset(
  base: DailyMacroTargets,
  preset: 'even' | 'weekend_plus_250' | 'training_split'
): Record<WeekdayKey, DailyMacroTargets> {
  const deltas = CYCLING_PRESET_DELTAS[preset];
  const schedule = {} as Record<WeekdayKey, DailyMacroTargets>;
  for (const key of WEEKDAY_KEYS) {
    schedule[key] = scaleMacrosForDayCalories(base, Math.max(0, Math.round((base.calories || 0) + deltas[key])));
  }
  return schedule;
}
