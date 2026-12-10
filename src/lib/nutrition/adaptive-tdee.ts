import {
  WEEKDAY_KEYS,
  calculateMifflinStJeorTargets,
  computeWeeklyScheduleAverage,
  resolveGoalsForDate,
} from '@/lib/nutrition/goals';
import type { DailyMacroTargets, FoodLogEntry, UserGoals, WeekdayKey, WeightLogEntry } from '@/types/nutrition';

export interface DailyWeightPoint { date: string; scaleKg: number; trendKg: number; entryId: string; }
export interface TdeeSeriesPoint { date: string; observedTdee: number; avgCalories: number; }

export interface AdaptiveTdeeResult {
  status: 'calibrating' | 'ready';
  loggedFoodDays: number;
  requiredFoodDays: 10;
  weighInDays: number;
  requiredWeighInDays: 4;
  spanDays: number;
  requiredSpanDays: 10;
  latestScaleKg: number | null;
  latestTrendKg: number | null;
  weeklyRateKg: number | null;
  observedTdee: number | null;
  mifflinEstimate: number | null;
  weightSeries: DailyWeightPoint[];
  tdeeSeries: TdeeSeriesPoint[];
}

export interface WeeklyCheckInProposal {
  eligible: boolean;
  observedTdee: number;
  weeklyRateKg: number;
  currentBaselineCalories: number;
  proposedCalories: number;
  deltaCalories: number;
  proposedMacros: DailyMacroTargets;
  proposedSchedule?: Record<WeekdayKey, DailyMacroTargets>;
  preservesCycling: boolean;
}

const EMA_ALPHA_PER_DAY = 0.1;
const WINDOW_DAYS = 21;
const MIN_FOOD_DAYS = 10;
const MIN_WEIGH_INS = 4;
const MIN_SPAN_DAYS = 10;
const PARTIAL_DAY_RATIO = 0.4;
const KCAL_PER_KG = 7700;
const TDEE_MIN = 1000;
const TDEE_MAX = 6000;
const MAX_WEEKLY_SHIFT = 200;
const MIN_TARGET_CALORIES = 500;
const CHECK_IN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const roundTo10 = (v: number) => Math.round(v / 10) * 10;

function parseIsoDay(date: string): number | null {
  if (typeof date !== 'string' || date.length !== 10 || date.charCodeAt(4) !== 45 || date.charCodeAt(7) !== 45) return null;
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
}

function localIso(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function resolveDailyWeights(entries: WeightLogEntry[]): DailyWeightPoint[] {
  const byDate = new Map<string, WeightLogEntry>();
  for (const e of entries ?? []) {
    if (!e || !isFiniteNum(e.weightKg) || e.weightKg <= 0 || parseIsoDay(e.date) === null) continue;
    const prev = byDate.get(e.date);
    if (!prev || (e.createdAt ?? 0) >= (prev.createdAt ?? 0)) byDate.set(e.date, e);
  }
  return [...byDate.values()]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((e) => ({ date: e.date, scaleKg: e.weightKg, trendKg: e.weightKg, entryId: e.id }));
}

export function computeEmaTrendSeries(points: DailyWeightPoint[]): DailyWeightPoint[] {
  const out: DailyWeightPoint[] = [];
  let trend: number | null = null;
  let prevDay: number | null = null;
  for (const p of points ?? []) {
    if (!isFiniteNum(p.scaleKg)) continue;
    const curDay = parseIsoDay(p.date);
    if (trend === null || prevDay === null) {
      trend = p.scaleKg;
    } else {
      const delta = curDay !== null ? Math.max(1, curDay - prevDay) : 1;
      trend += (1 - Math.pow(1 - EMA_ALPHA_PER_DAY, delta)) * (p.scaleKg - trend);
    }
    prevDay = curDay ?? prevDay;
    out.push({ ...p, trendKg: trend });
  }
  return out;
}

interface WindowCalc {
  loggedFoodDays: number;
  weighInDays: number;
  spanDays: number;
  avgCalories: number | null;
  observedTdee: number | null;
  weeklyRateKg: number | null;
  ready: boolean;
}

function finalizeWindow(
  foodDays: number,
  kcalSum: number,
  weighInDays: number,
  first: DailyWeightPoint | undefined,
  firstDay: number,
  last: DailyWeightPoint | undefined,
  lastDay: number,
): WindowCalc {
  const spanDays = first && last ? lastDay - firstDay : 0;
  const avgCalories = foodDays > 0 ? kcalSum / foodDays : null;
  let observedTdee: number | null = null;
  let weeklyRateKg: number | null = null;

  if (first && last && spanDays > 0) {
    const deltaTrend = last.trendKg - first.trendKg;
    const rate = (deltaTrend / spanDays) * 7;
    if (Number.isFinite(rate)) weeklyRateKg = rate;
    if (avgCalories !== null) {
      const raw = avgCalories - (deltaTrend / spanDays) * KCAL_PER_KG;
      if (Number.isFinite(raw)) observedTdee = clamp(raw, TDEE_MIN, TDEE_MAX);
    }
  }

  return {
    loggedFoodDays: foodDays,
    weighInDays,
    spanDays,
    avgCalories,
    observedTdee,
    weeklyRateKg,
    ready: foodDays >= MIN_FOOD_DAYS && weighInDays >= MIN_WEIGH_INS && spanDays >= MIN_SPAN_DAYS && observedTdee !== null,
  };
}

function lowerBound(arr: number[], target: number, strict = false): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (strict ? arr[mid] <= target : arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function computeAdaptiveTdee(input: {
  weights: WeightLogEntry[];
  foodLogs: FoodLogEntry[];
  goals: UserGoals;
  today: string;
}): AdaptiveTdeeResult {
  const { weights, foodLogs, goals, today } = input;
  const series = computeEmaTrendSeries(resolveDailyWeights(weights ?? []));
  const seriesDays = series.map((p) => parseIsoDay(p.date) ?? 0);

  const dayKcal = new Map<string, number>();
  const dayNumMap = new Map<string, number>();
  for (const f of foodLogs ?? []) {
    const kcal = f?.nutritionSnapshot?.calories;
    if (!f || !isFiniteNum(kcal)) continue;
    let dNum = dayNumMap.get(f.date);
    if (dNum === undefined) {
      const parsed = parseIsoDay(f.date);
      if (parsed === null) continue;
      dNum = parsed;
      dayNumMap.set(f.date, dNum);
    }
    dayKcal.set(f.date, (dayKcal.get(f.date) ?? 0) + kcal);
  }

  const qualifyingFood: Array<{ day: number; kcal: number }> = [];
  for (const [date, kcal] of dayKcal) {
    const target = resolveGoalsForDate(goals, date).dailyCalories;
    if (kcal > 0 && kcal >= (isFiniteNum(target) ? PARTIAL_DAY_RATIO * target : 0)) {
      qualifyingFood.push({ day: dayNumMap.get(date)!, kcal });
    }
  }
  qualifyingFood.sort((a, b) => a.day - b.day);
  const foodDayNums = qualifyingFood.map((f) => f.day);

  const endDay = parseIsoDay(today) ?? (seriesDays[seriesDays.length - 1] ?? 0);
  const startDay0 = endDay - (WINDOW_DAYS - 1);
  let foodDays0 = 0;
  let kcalSum0 = 0;
  for (let i = lowerBound(foodDayNums, startDay0); i < qualifyingFood.length && qualifyingFood[i].day <= endDay; i++) {
    foodDays0++;
    kcalSum0 += qualifyingFood[i].kcal;
  }
  const wStart = lowerBound(seriesDays, startDay0);
  const wEnd = lowerBound(seriesDays, endDay, true);
  const wCount = wEnd - wStart;
  const calc = finalizeWindow(
    foodDays0,
    kcalSum0,
    wCount,
    wCount > 0 ? series[wStart] : undefined,
    wCount > 0 ? seriesDays[wStart] : 0,
    wCount > 0 ? series[wEnd - 1] : undefined,
    wCount > 0 ? seriesDays[wEnd - 1] : 0,
  );

  // Monotonic O(W + F) two-pointer sliding window across ascending weight series
  const tdeeSeries: TdeeSeriesPoint[] = [];
  let fLeft = 0;
  let fRight = 0;
  let wLeft = 0;
  let kcalSum = 0;

  for (let i = 0; i < series.length; i++) {
    const curDay = seriesDays[i];
    const startDay = curDay - (WINDOW_DAYS - 1);
    while (fRight < qualifyingFood.length && qualifyingFood[fRight].day <= curDay) kcalSum += qualifyingFood[fRight++].kcal;
    while (fLeft < fRight && qualifyingFood[fLeft].day < startDay) kcalSum -= qualifyingFood[fLeft++].kcal;
    while (wLeft < i && seriesDays[wLeft] < startDay) wLeft++;

    const c = finalizeWindow(fRight - fLeft, kcalSum, i - wLeft + 1, series[wLeft], seriesDays[wLeft], series[i], curDay);
    if (c.ready && c.observedTdee !== null && c.avgCalories !== null) {
      tdeeSeries.push({ date: series[i].date, observedTdee: c.observedTdee, avgCalories: c.avgCalories });
    }
  }

  const latest = series[series.length - 1];
  return {
    status: calc.ready ? 'ready' : 'calibrating',
    loggedFoodDays: calc.loggedFoodDays,
    requiredFoodDays: MIN_FOOD_DAYS,
    weighInDays: calc.weighInDays,
    requiredWeighInDays: MIN_WEIGH_INS,
    spanDays: calc.spanDays,
    requiredSpanDays: MIN_SPAN_DAYS,
    latestScaleKg: latest ? latest.scaleKg : null,
    latestTrendKg: latest ? latest.trendKg : null,
    weeklyRateKg: calc.ready ? calc.weeklyRateKg : null,
    observedTdee: calc.ready ? calc.observedTdee : null,
    mifflinEstimate: goals?.profile ? calculateMifflinStJeorTargets({ ...goals.profile, goalDeltaKcal: 0 }).dailyCalories : null,
    weightSeries: series,
    tdeeSeries,
  };
}

function rebaseTargets(row: DailyMacroTargets, delta: number, proteinG = row.proteinG): DailyMacroTargets {
  const calories = Math.round(Math.max(MIN_TARGET_CALORIES, row.calories + delta));
  const ratio = row.calories > 0 ? calories / row.calories : 1;
  const fatG = Math.max(0, Math.round(row.fatG * ratio));
  return {
    calories,
    proteinG,
    carbsG: Math.max(0, Math.round((calories - proteinG * 4 - fatG * 9) / 4)),
    fatG,
    fiberG: Math.max(0, Math.round((calories / 1000) * 14)),
  };
}

export function buildWeeklyCheckInProposal(goals: UserGoals, result: AdaptiveTdeeResult, now: number): WeeklyCheckInProposal | null {
  if (result.status !== 'ready' || !isFiniteNum(result.observedTdee) || !isFiniteNum(result.weeklyRateKg)) return null;

  const cycling = !!goals.weeklyCyclingEnabled && !!goals.weeklySchedule;
  const avg = cycling ? computeWeeklyScheduleAverage(goals.weeklySchedule!) : null;
  const baseline = avg ? avg.calories : goals.dailyCalories;
  if (!isFiniteNum(baseline)) return null;

  const lastTouch = Math.max(goals.lastCheckInAt ?? 0, goals.lastCheckInDismissedAt ?? 0);
  const rawDelta = goals.goalDeltaKcal ?? goals.profile?.goalDeltaKcal ?? 0;
  const goalDelta = isFiniteNum(rawDelta) ? rawDelta : 0;
  const proposedCalories = clamp(roundTo10(result.observedTdee + goalDelta), baseline - MAX_WEEKLY_SHIFT, baseline + MAX_WEEKLY_SHIFT);
  const deltaCalories = proposedCalories - baseline;

  const current: DailyMacroTargets = avg ?? {
    calories: goals.dailyCalories,
    proteinG: goals.proteinG,
    carbsG: goals.carbsG,
    fatG: goals.fatG,
    fiberG: goals.fiberG,
  };
  const ratio = current.calories > 0 ? proposedCalories / current.calories : 1;
  const proteinG = goals.targetMode !== 'custom' && goals.profile
    ? Math.round(goals.profile.weightKg * goals.profile.proteinPerKg)
    : Math.round(current.proteinG * ratio);
  const fatFloor = Math.round((proposedCalories * 0.2) / 9);
  const fatG = Math.max(fatFloor, Math.round(current.calories > 0 ? current.fatG * ratio : fatFloor));
  const proposedMacros: DailyMacroTargets = {
    calories: proposedCalories,
    proteinG,
    carbsG: Math.max(0, Math.round((proposedCalories - proteinG * 4 - fatG * 9) / 4)),
    fatG,
    fiberG: Math.round((proposedCalories / 1000) * 14),
  };

  let proposedSchedule: Record<WeekdayKey, DailyMacroTargets> | undefined;
  if (cycling) {
    proposedSchedule = {} as Record<WeekdayKey, DailyMacroTargets>;
    for (const key of WEEKDAY_KEYS) {
      const row = goals.weeklySchedule![key];
      if (row) proposedSchedule[key] = rebaseTargets(row, deltaCalories);
    }
  }

  return {
    eligible: now - lastTouch >= CHECK_IN_INTERVAL_MS,
    observedTdee: result.observedTdee,
    weeklyRateKg: result.weeklyRateKg,
    currentBaselineCalories: baseline,
    proposedCalories,
    deltaCalories,
    proposedMacros,
    proposedSchedule,
    preservesCycling: cycling,
  };
}

export function applyWeeklyCheckInToGoals(goals: UserGoals, proposal: WeeklyCheckInProposal, now: number): UserGoals {
  let weeklySchedule = goals.weeklySchedule;
  if (goals.weeklySchedule) {
    const next = { ...goals.weeklySchedule };
    for (const key of WEEKDAY_KEYS) {
      const row = goals.weeklySchedule[key];
      if (row) next[key] = proposal.proposedSchedule?.[key] ?? rebaseTargets(row, proposal.deltaCalories);
    }
    weeklySchedule = next;
  }

  const top = proposal.preservesCycling && (proposal.proposedSchedule ?? weeklySchedule)
    ? computeWeeklyScheduleAverage((proposal.proposedSchedule ?? weeklySchedule)!)
    : proposal.proposedMacros;

  return {
    ...goals,
    dailyCalories: top.calories,
    proteinG: top.proteinG,
    carbsG: top.carbsG,
    fatG: top.fatG,
    fiberG: top.fiberG,
    ...(weeklySchedule ? { weeklySchedule } : {}),
    lastCheckInAt: now,
    updatedAt: now,
  };
}

export { localIso as toLocalIsoDate };
