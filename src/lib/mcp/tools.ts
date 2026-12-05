import crypto from 'node:crypto';
import { z } from 'zod';
import {
  FoodLogEntrySchema,
  UserGoalsSchema,
  WeightLogEntrySchema,
} from '@/lib/db/backup';
import {
  applyTableMutation,
  ensureServerSchema,
  getLibsqlClient,
  updateFoodLogIfUnchanged,
} from '@/lib/db/server-db';
import { lookupServerCatalogFoodById, searchServerCatalog } from '@/lib/foods/server-catalog';
import type { FoodLogEntry, Micronutrients } from '@/types/nutrition';
import { announceMcpWrite, mcpWriteStatement, type McpPrincipal } from './write-log';

export class McpToolError extends Error {}

export const DateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(
    (value) => new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value,
    'Not a real date'
  );

const MAX_RANGE_DAYS = 92;
const round1 = (value: number): number => Math.round(value * 10) / 10;

function scaleSnapshot(
  snapshot: FoodLogEntry['nutritionSnapshot'],
  factor: number
): FoodLogEntry['nutritionSnapshot'] {
  const micros: Micronutrients = {};
  for (const [key, value] of Object.entries(snapshot.micros)) {
    if (typeof value === 'number') micros[key] = round1(value * factor);
  }
  return {
    calories: round1(snapshot.calories * factor),
    protein: round1(snapshot.protein * factor),
    carbs: round1(snapshot.carbs * factor),
    fat: round1(snapshot.fat * factor),
    fiber: round1(snapshot.fiber * factor),
    micros,
  };
}

async function loadFoodLog(
  ownerId: string,
  id: string
): Promise<{ raw: string; entry: FoodLogEntry } | null> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'SELECT data FROM food_logs WHERE user_id = ? AND id = ?',
    args: [ownerId, id],
  });
  const raw = (res.rows[0] as Record<string, unknown> | undefined)?.data;
  return typeof raw === 'string'
    ? { raw, entry: FoodLogEntrySchema.parse(JSON.parse(raw)) }
    : null;
}

// ---------- reads ----------

export async function getDiary(ownerId: string, from: string, to: string) {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days < 0 || days >= MAX_RANGE_DAYS) {
    throw new McpToolError(`Range must be 0-${MAX_RANGE_DAYS - 1} days and from <= to`);
  }
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `SELECT data FROM food_logs WHERE user_id = ? AND date BETWEEN ? AND ?
          ORDER BY date ASC, created_at ASC`,
    args: [ownerId, from, to],
  });
  return res.rows.map((row) =>
    FoodLogEntrySchema.parse(JSON.parse(String((row as Record<string, unknown>).data)))
  );
}

export async function getGoals(ownerId: string) {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'SELECT data FROM user_goals WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1',
    args: [ownerId],
  });
  const raw = (res.rows[0] as Record<string, unknown> | undefined)?.data;
  return typeof raw === 'string' ? UserGoalsSchema.parse(JSON.parse(raw)) : null;
}

export async function getDayTotals(ownerId: string, date: string) {
  const [entries, goals] = await Promise.all([getDiary(ownerId, date, date), getGoals(ownerId)]);
  const totals = { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
  for (const entry of entries) {
    totals.calories += entry.nutritionSnapshot.calories;
    totals.protein += entry.nutritionSnapshot.protein;
    totals.carbs += entry.nutritionSnapshot.carbs;
    totals.fat += entry.nutritionSnapshot.fat;
    totals.fiber += entry.nutritionSnapshot.fiber;
  }
  const rounded = {
    calories: round1(totals.calories),
    protein: round1(totals.protein),
    carbs: round1(totals.carbs),
    fat: round1(totals.fat),
    fiber: round1(totals.fiber),
  };
  const targets = goals
    ? {
        calories: goals.dailyCalories,
        protein: goals.proteinG,
        carbs: goals.carbsG,
        fat: goals.fatG,
        fiber: goals.fiberG,
      }
    : null;
  return {
    date,
    entryCount: entries.length,
    totals: rounded,
    targets,
    remaining: targets
      ? {
          calories: round1(targets.calories - rounded.calories),
          protein: round1(targets.protein - rounded.protein),
          carbs: round1(targets.carbs - rounded.carbs),
          fat: round1(targets.fat - rounded.fat),
          fiber: round1(targets.fiber - rounded.fiber),
        }
      : null,
  };
}

export async function searchFoods(query: string, limit: number) {
  const items = await searchServerCatalog(query, { limit });
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    brand: item.brand,
    basis: item.basis,
    servingSize: item.servingSize,
    servingUnit: item.servingUnit,
    nutrientsPerBasis: item.nutrientsPerBasis,
  }));
}

export async function getWeightHistory(ownerId: string, from: string | undefined, to: string | undefined, limit: number) {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `SELECT data FROM weight_logs WHERE user_id = ? AND date >= ? AND date <= ?
          ORDER BY date DESC, recorded_at DESC, created_at DESC LIMIT ?`,
    args: [ownerId, from ?? '0000-00-00', to ?? '9999-12-31', limit],
  });
  return res.rows.map((row) =>
    WeightLogEntrySchema.parse(JSON.parse(String((row as Record<string, unknown>).data)))
  );
}

// ---------- writes ----------

export const AddFoodEntryShape = z.object({
    date: DateSchema,
    mealSlot: z.string().trim().min(1).max(40).optional(),
    amount: z.number().positive().max(100_000),
    catalogFoodId: z.string().min(1).max(200).optional(),
    custom: z
      .object({
        name: z.string().trim().min(1).max(200),
        unit: z.string().trim().min(1).max(20).default('serving'),
        calories: z.number().min(0).max(100_000),
        protein: z.number().min(0).max(10_000).default(0),
        carbs: z.number().min(0).max(10_000).default(0),
        fat: z.number().min(0).max(10_000).default(0),
        fiber: z.number().min(0).max(10_000).default(0),
      })
      .optional(),
    note: z.string().max(500).optional(),
});
export const AddFoodEntrySchema = AddFoodEntryShape.refine(
  (v) => Boolean(v.catalogFoodId) !== Boolean(v.custom),
  { message: 'Provide exactly one of catalogFoodId or custom' }
);
export type AddFoodEntryInput = z.infer<typeof AddFoodEntrySchema>;

export async function addFoodEntry(principal: McpPrincipal, input: AddFoodEntryInput) {
  let entry: FoodLogEntry;
  const base = {
    id: crypto.randomUUID(),
    date: input.date,
    mealSlot: input.mealSlot ?? 'log',
    amount: input.amount,
    note: input.note,
    createdAt: Date.now(),
  };
  if (input.custom) {
    // Custom macros are totals for `amount` of `unit`.
    const { name, unit, calories, protein, carbs, fat, fiber } = input.custom;
    entry = {
      ...base,
      foodId: `mcp:${base.id}`,
      name,
      source: 'custom_food',
      unit,
      nutritionSnapshot: { calories, protein, carbs, fat, fiber, micros: {} },
    };
  } else {
    const food = await lookupServerCatalogFoodById(input.catalogFoodId as string);
    if (!food) throw new McpToolError('Food not found in catalogue; use search_foods for an id');
    const perServing = food.basis === 'perServing';
    const factor = perServing ? input.amount : input.amount / 100;
    entry = {
      ...base,
      foodId: food.id,
      name: food.name,
      source: food.source,
      unit: perServing ? 'serving' : food.basis === 'per100ml' ? 'ml' : 'g',
      nutritionSnapshot: scaleSnapshot(
        { ...food.nutrientsPerBasis, micros: food.micronutrientsPerBasis },
        factor
      ),
    };
  }
  const parsed = FoodLogEntrySchema.parse(entry);
  await applyTableMutation(
    principal.userId,
    { table: 'foodLogs', op: 'put', values: [parsed] },
    [mcpWriteStatement(principal, 'add_food_entry', { id: parsed.id, date: parsed.date })]
  );
  announceMcpWrite(principal, 'add_food_entry');
  return parsed;
}

export const UpdateFoodEntrySchema = z.object({
  id: z.string().min(1).max(100),
  date: DateSchema.optional(),
  mealSlot: z.string().trim().min(1).max(40).optional(),
  amount: z.number().positive().max(100_000).optional(),
  note: z.string().max(500).optional(),
});
export type UpdateFoodEntryInput = z.infer<typeof UpdateFoodEntrySchema>;

/**
 * Edits an entry that still exists on the server. An entry the browser already
 * deleted is gone (delete wins over a later edit, as in sync), so it is reported
 * as not found instead of being resurrected by a put.
 */
export async function updateFoodEntry(principal: McpPrincipal, input: UpdateFoodEntryInput) {
  const loaded = await loadFoodLog(principal.userId, input.id);
  if (!loaded) throw new McpToolError('Entry not found (it may have been deleted)');
  const { raw, entry: existing } = loaded;
  const factor = input.amount !== undefined ? input.amount / existing.amount : 1;
  const updated = FoodLogEntrySchema.parse({
    ...existing,
    date: input.date ?? existing.date,
    mealSlot: input.mealSlot ?? existing.mealSlot,
    note: input.note ?? existing.note,
    amount: input.amount ?? existing.amount,
    nutritionSnapshot: scaleSnapshot(existing.nutritionSnapshot, factor),
    // Strictly newer than the stored version, so a stale browser copy cannot overwrite it in sync.
    updatedAt: Math.max(Date.now(), (existing.updatedAt ?? existing.createdAt) + 1),
  });
  // Compare-and-set: fails (and rolls back, audit row included) if the row changed or vanished since the read.
  const written = await updateFoodLogIfUnchanged(principal.userId, raw, updated, [
    mcpWriteStatement(principal, 'update_food_entry', { id: updated.id }),
  ]);
  if (!written) {
    throw new McpToolError('Entry changed or was deleted meanwhile; reload it and retry');
  }
  announceMcpWrite(principal, 'update_food_entry');
  return updated;
}

export async function deleteFoodEntry(principal: McpPrincipal, id: string) {
  const existing = await loadFoodLog(principal.userId, id);
  if (!existing) throw new McpToolError('Entry not found (it may have been deleted)');
  await applyTableMutation(
    principal.userId,
    {
      table: 'foodLogs',
      op: 'delete',
      keys: [id],
      // Strictly newer than the record, so a same-millisecond stale copy cannot revive it in sync.
      deletedAt: Math.max(Date.now(), (existing.entry.updatedAt ?? existing.entry.createdAt) + 1),
    },
    [mcpWriteStatement(principal, 'delete_food_entry', { id })]
  );
  announceMcpWrite(principal, 'delete_food_entry');
  return { id, deleted: true };
}

export const AddWeightSchema = z.object({
  weightKg: z.number().min(20).max(500),
  date: DateSchema.optional(),
  note: z.string().max(500).optional(),
});

export async function addWeight(principal: McpPrincipal, input: z.infer<typeof AddWeightSchema>) {
  const now = Date.now();
  const entry = WeightLogEntrySchema.parse({
    id: crypto.randomUUID(),
    date: input.date ?? new Date(now).toISOString().slice(0, 10),
    weightKg: input.weightKg,
    note: input.note,
    source: 'manual',
    recordedAt: new Date(now).toISOString(),
    createdAt: now,
    updatedAt: now,
  });
  await applyTableMutation(
    principal.userId,
    { table: 'weightLogs', op: 'put', values: [entry] },
    [mcpWriteStatement(principal, 'add_weight', { id: entry.id, date: entry.date })]
  );
  announceMcpWrite(principal, 'add_weight');
  return entry;
}
