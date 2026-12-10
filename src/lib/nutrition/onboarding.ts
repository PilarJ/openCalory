import type { OpenCaloryDB } from '@/lib/db/opencalory-db';
import { calculateMifflinStJeorTargets, DEFAULT_RDA_MICROS } from '@/lib/nutrition/goals';
import { resolveUnitSystem, type UnitSystem } from '@/lib/nutrition/unit-conversion';
import type { UserGoals, UserProfile } from '@/types/nutrition';

export const ONBOARDING_DISMISSED_STORAGE_KEY = 'opencalory:onboarding-dismissed';
export const ONBOARDING_DRAFT_STORAGE_KEY = 'opencalory:onboarding-draft:v1';

export type OnboardingGoalType = 'lose' | 'maintain' | 'gain';
export interface OnboardingPaceOption { id: string; deltaKcal: number; label: string; badge: string; description: string; }
export interface OnboardingGoalOption {
  id: OnboardingGoalType; title: string; subtitle: string; defaultDeltaKcal: number; paces: readonly OnboardingPaceOption[];
}
export interface OnboardingActivityPreset { value: number; title: string; subtitle: string; }

export const ONBOARDING_GOALS: readonly OnboardingGoalOption[] = [
  {
    id: 'lose', title: 'Lose weight', subtitle: 'Steady progress without feeling deprived', defaultDeltaKcal: -250,
    paces: [
      { id: 'easy-cut', deltaKcal: -250, label: 'Easy & gentle', badge: '−250 kcal/day', description: 'Barely notice the change — about 0.25 kg (0.5 lb) per week' },
      { id: 'steady-cut', deltaKcal: -500, label: 'Steady progress', badge: '−500 kcal/day', description: 'A classic sustainable pace — about 0.5 kg (1 lb) per week' },
    ],
  },
  {
    id: 'maintain', title: 'Maintain & feel great', subtitle: 'Stay energized and keep your weight steady', defaultDeltaKcal: 0,
    paces: [{ id: 'maintain', deltaKcal: 0, label: 'Stay balanced', badge: '0 kcal/day', description: 'Matched to your everyday energy needs' }],
  },
  {
    id: 'gain', title: 'Build muscle', subtitle: 'Fuel strength, recovery, and gradual gains', defaultDeltaKcal: 200,
    paces: [
      { id: 'lean-gain', deltaKcal: 200, label: 'Gradual build', badge: '+200 kcal/day', description: 'Gentle extra fuel for strength and energy' },
      { id: 'steady-gain', deltaKcal: 350, label: 'Steady build', badge: '+350 kcal/day', description: 'Extra daily fuel for regular workouts or a fast metabolism' },
    ],
  },
] as const;

export const ONBOARDING_ACTIVITY_PRESETS: readonly OnboardingActivityPreset[] = [
  { value: 1.2, title: 'Mostly desk-based', subtitle: 'Sitting most of the day, light walking around home or office' },
  { value: 1.375, title: 'Lightly active', subtitle: 'Daily walks, light chores, or 1–2 casual workouts a week' },
  { value: 1.55, title: 'Active', subtitle: 'On your feet often or 3–5 workouts a week' },
  { value: 1.725, title: 'Very active', subtitle: 'Physical job, daily sports, or intense regular training' },
] as const;

export const ONBOARDING_DIETARY_PRESETS = [
  { id: 'balanced', label: 'Balanced' }, { id: 'high_protein', label: 'High protein' },
  { id: 'vegetarian', label: 'Vegetarian' }, { id: 'vegan', label: 'Vegan' },
  { id: 'pescatarian', label: 'Pescatarian' }, { id: 'low_carb', label: 'Lower carb' },
  { id: 'halal', label: 'Halal' }, { id: 'gluten_free', label: 'Gluten-free' },
] as const;

export const ONBOARDING_ALLERGY_PRESETS = [
  { id: 'dairy', label: 'Dairy' }, { id: 'eggs', label: 'Eggs' }, { id: 'peanuts', label: 'Peanuts' },
  { id: 'tree_nuts', label: 'Tree nuts' }, { id: 'soy', label: 'Soy' }, { id: 'shellfish', label: 'Shellfish' },
  { id: 'wheat_gluten', label: 'Wheat / Gluten' },
] as const;

export interface OnboardingDraft {
  step: number; unitSystem: UnitSystem; goalType: OnboardingGoalType; goalDeltaKcal: number;
  sex: 'male' | 'female'; age: number; weightKg: number; heightCm: number;
  activityMultiplier: number; proteinPerKg: number;
  dietaryPreferences: string[]; allergies: string[]; dietaryNote: string;
  customCalories?: number | null; customProteinG?: number | null;
}

const posOr = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;

const snapClosest = (target: number, values: readonly number[]): number =>
  values.reduce((best, cur) => (Math.abs(target - cur) < Math.abs(target - best) ? cur : best), values[0]);

function sanitizeStringList(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const t = typeof item === 'string' ? item.trim() : '';
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

export function createDefaultOnboardingDraft(): OnboardingDraft {
  return {
    step: 1, unitSystem: 'metric', goalType: 'maintain', goalDeltaKcal: 0,
    sex: 'female', age: 30, weightKg: 70, heightCm: 170, activityMultiplier: 1.375, proteinPerKg: 1.8,
    dietaryPreferences: [], allergies: [], dietaryNote: '', customCalories: null, customProteinG: null,
  };
}

export function buildDraftFromExistingGoals(goals?: UserGoals | null): OnboardingDraft {
  const base = createDefaultOnboardingDraft();
  if (!goals) return base;
  const p = goals.profile;
  const delta = goals.goalDeltaKcal ?? p?.goalDeltaKcal ?? 0;
  const goalType: OnboardingGoalType = delta < 0 ? 'lose' : delta > 0 ? 'gain' : 'maintain';
  const goalOpt = ONBOARDING_GOALS.find((g) => g.id === goalType) ?? ONBOARDING_GOALS[1];
  const actRaw = posOr(p?.activityMultiplier, 0);

  return {
    ...base,
    unitSystem: resolveUnitSystem(goals),
    goalType,
    goalDeltaKcal: snapClosest(delta, goalOpt.paces.map((x) => x.deltaKcal)),
    sex: p?.sex === 'male' || p?.sex === 'female' ? p.sex : base.sex,
    age: posOr(p?.age, base.age),
    weightKg: posOr(p?.weightKg, base.weightKg),
    heightCm: posOr(p?.heightCm, base.heightCm),
    activityMultiplier: actRaw > 0 ? snapClosest(actRaw, ONBOARDING_ACTIVITY_PRESETS.map((x) => x.value)) : base.activityMultiplier,
    proteinPerKg: posOr(p?.proteinPerKg, base.proteinPerKg),
    dietaryPreferences: Array.isArray(p?.dietaryPreferences) ? [...p.dietaryPreferences] : [],
    allergies: Array.isArray(p?.allergies) ? [...p.allergies] : [],
    dietaryNote: typeof p?.dietaryNote === 'string' ? p.dietaryNote : '',
  };
}

export function previewTargetsFromDraft(
  draft: OnboardingDraft
): Pick<UserGoals, 'dailyCalories' | 'proteinG' | 'carbsG' | 'fatG' | 'fiberG'> & { isCustomTweaked: boolean } {
  const base = calculateMifflinStJeorTargets({
    sex: draft.sex, age: draft.age, weightKg: draft.weightKg, heightCm: draft.heightCm,
    activityMultiplier: draft.activityMultiplier, goalDeltaKcal: draft.goalDeltaKcal, proteinPerKg: draft.proteinPerKg,
  });
  const hasCal = typeof draft.customCalories === 'number' && Number.isFinite(draft.customCalories) && draft.customCalories >= 500;
  const hasPro = typeof draft.customProteinG === 'number' && Number.isFinite(draft.customProteinG) && draft.customProteinG > 0;
  if (!hasCal && !hasPro) return { ...base, isCustomTweaked: false };

  const dailyCalories = Math.round(hasCal ? draft.customCalories! : base.dailyCalories);
  const proteinG = Math.round(hasPro ? draft.customProteinG! : base.proteinG);
  const fatG = Math.round(Math.max(0, dailyCalories * 0.25) / 9);
  const carbsG = Math.round(Math.max(0, dailyCalories - proteinG * 4 - fatG * 9) / 4);
  const fiberG = Math.max(0, Math.round((dailyCalories / 1000) * 14));
  return { dailyCalories, proteinG, carbsG, fatG, fiberG, isCustomTweaked: true };
}

export function buildGoalsFromOnboardingDraft(draft: OnboardingDraft, existingGoals?: UserGoals | null): UserGoals {
  const now = Date.now();
  const preview = previewTargetsFromDraft(draft);
  const unitSystem: UnitSystem = draft.unitSystem === 'imperial' ? 'imperial' : 'metric';
  const dietaryPreferences = sanitizeStringList(draft.dietaryPreferences);
  const allergies = sanitizeStringList(draft.allergies);
  const trimmedNote = typeof draft.dietaryNote === 'string' ? draft.dietaryNote.trim() : '';

  const profile: UserProfile = {
    ...(existingGoals?.profile ?? {}),
    sex: draft.sex, age: draft.age,
    weightKg: Number(draft.weightKg.toFixed(2)), heightCm: Number(draft.heightCm.toFixed(1)),
    activityMultiplier: draft.activityMultiplier, goalDeltaKcal: draft.goalDeltaKcal, proteinPerKg: draft.proteinPerKg,
    dietaryPreferences: dietaryPreferences.length > 0 ? dietaryPreferences : undefined,
    allergies: allergies.length > 0 ? allergies : undefined,
    dietaryNote: trimmedNote || undefined,
  };
  return {
    ...(existingGoals ?? {}),
    id: 'active',
    dailyCalories: preview.dailyCalories, proteinG: preview.proteinG, carbsG: preview.carbsG,
    fatG: preview.fatG, fiberG: preview.fiberG,
    micronutrientTargets: existingGoals?.micronutrientTargets ? { ...existingGoals.micronutrientTargets } : { ...DEFAULT_RDA_MICROS },
    mealSlots: existingGoals?.mealSlots ? [...existingGoals.mealSlots] : [],
    targetMode: preview.isCustomTweaked ? 'custom' : 'calculator',
    goalDeltaKcal: draft.goalDeltaKcal, weeklyCyclingEnabled: false, weeklySchedule: undefined,
    unitSystem, weightUnit: unitSystem === 'imperial' ? 'lb' : 'kg',
    profile, onboardingCompletedAt: now, onboardingDismissedAt: undefined, updatedAt: now,
  };
}

export function buildSkippedGoalsRecord(existingGoals?: UserGoals | null): UserGoals {
  const now = Date.now();
  const unitSystem = resolveUnitSystem(existingGoals);
  return {
    ...(existingGoals ?? {}),
    id: 'active',
    dailyCalories: existingGoals?.dailyCalories ?? 2000, proteinG: existingGoals?.proteinG ?? 150,
    carbsG: existingGoals?.carbsG ?? 200, fatG: existingGoals?.fatG ?? 65, fiberG: existingGoals?.fiberG ?? 30,
    micronutrientTargets: existingGoals?.micronutrientTargets ? { ...existingGoals.micronutrientTargets } : { ...DEFAULT_RDA_MICROS },
    mealSlots: existingGoals?.mealSlots ? [...existingGoals.mealSlots] : [],
    targetMode: existingGoals?.targetMode ?? 'calculator', goalDeltaKcal: existingGoals?.goalDeltaKcal ?? 0,
    unitSystem, weightUnit: unitSystem === 'imperial' ? 'lb' : 'kg',
    onboardingDismissedAt: now, updatedAt: now,
  };
}

const lsRead = (k: string): string | null => { try { return typeof window !== 'undefined' ? window.localStorage?.getItem(k) ?? null : null; } catch { return null; } };
const lsWrite = (k: string, v: string) => { try { if (typeof window !== 'undefined') window.localStorage?.setItem(k, v); } catch { /* ignore */ } };
const lsClear = (k: string) => { try { if (typeof window !== 'undefined') window.localStorage?.removeItem(k); } catch { /* ignore */ } };

export const isOnboardingDismissedLocally = (): boolean => lsRead(ONBOARDING_DISMISSED_STORAGE_KEY) === '1';
export const markOnboardingDismissedLocally = (): void => lsWrite(ONBOARDING_DISMISSED_STORAGE_KEY, '1');
export const clearOnboardingDismissedLocally = (): void => lsClear(ONBOARDING_DISMISSED_STORAGE_KEY);
export const saveOnboardingDraft = (draft: OnboardingDraft): void => lsWrite(ONBOARDING_DRAFT_STORAGE_KEY, JSON.stringify(draft));
export const clearOnboardingDraft = (): void => lsClear(ONBOARDING_DRAFT_STORAGE_KEY);

export async function shouldAutoOpenOnboarding(dbInstance: OpenCaloryDB): Promise<boolean> {
  if (isOnboardingDismissedLocally()) return false;
  const [goals, foodLogCount, weightLogCount, recipeCount] = await Promise.all([
    dbInstance.userGoals.get('active'), dbInstance.foodLogs.count(), dbInstance.weightLogs.count(), dbInstance.customRecipes.count(),
  ]);
  if (foodLogCount > 0 || weightLogCount > 0 || recipeCount > 0) return false;
  if (goals && (goals.onboardingCompletedAt || goals.onboardingDismissedAt || goals.updatedAt > 0 || Boolean(goals.profile))) return false;
  return true;
}

export function loadOnboardingDraft(): OnboardingDraft | null {
  try {
    const raw = lsRead(ONBOARDING_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<OnboardingDraft> | null;
    if (!p || typeof p !== 'object') return null;
    const d = createDefaultOnboardingDraft();
    return {
      ...d,
      step: typeof p.step === 'number' && p.step >= 1 && p.step <= 5 ? Math.round(p.step) : d.step,
      unitSystem: p.unitSystem === 'imperial' ? 'imperial' : 'metric',
      goalType: p.goalType === 'lose' || p.goalType === 'maintain' || p.goalType === 'gain' ? p.goalType : d.goalType,
      goalDeltaKcal: typeof p.goalDeltaKcal === 'number' && Number.isFinite(p.goalDeltaKcal) ? p.goalDeltaKcal : d.goalDeltaKcal,
      sex: p.sex === 'male' ? 'male' : 'female',
      age: posOr(p.age, d.age), weightKg: posOr(p.weightKg, d.weightKg), heightCm: posOr(p.heightCm, d.heightCm),
      activityMultiplier: posOr(p.activityMultiplier, d.activityMultiplier), proteinPerKg: posOr(p.proteinPerKg, d.proteinPerKg),
      dietaryPreferences: sanitizeStringList(p.dietaryPreferences), allergies: sanitizeStringList(p.allergies),
      dietaryNote: typeof p.dietaryNote === 'string' ? p.dietaryNote : '',
      customCalories: typeof p.customCalories === 'number' && Number.isFinite(p.customCalories) ? p.customCalories : null,
      customProteinG: typeof p.customProteinG === 'number' && Number.isFinite(p.customProteinG) ? p.customProteinG : null,
    };
  } catch {
    return null;
  }
}
