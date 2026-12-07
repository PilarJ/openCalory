// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyTableMutation,
  getAllCentralTables,
  resetServerDbForTests,
  syncCentralTables,
} from '../server-db';
import type { FoodLogEntry } from '@/types/nutrition';

const OWNER = 'undo-owner';

// Recent base time: tombstones older than the retention window are not returned.
const T = Date.now() - 60_000;

// original (T) -> edit being undone (T+2) -> Undo (T+4); another writer acts at T+3.
const original: FoodLogEntry = {
  id: 'log-1',
  date: '2026-12-07',
  foodId: 'staple:chicken',
  name: 'Chicken',
  source: 'staple',
  amount: 100,
  unit: 'g',
  nutritionSnapshot: { calories: 165, protein: 31, carbs: 0, fat: 4, fiber: 0, micros: {} },
  createdAt: T,
};
const edited: FoodLogEntry = { ...original, amount: 200, updatedAt: T + 2 };
const undo: FoodLogEntry = {
  ...original,
  updatedAt: T + 4,
  revert: { at: T + 4, from: T + 2, base: T },
};

const put = (value: FoodLogEntry) =>
  applyTableMutation(OWNER, { table: 'foodLogs', op: 'put', values: [value] });

const paths = {
  'online mutation': put,
  'offline merge sync': async (value: FoodLogEntry) => {
    await syncCentralTables(OWNER, { foodLogs: [value] }, 'merge');
  },
};

describe.each(Object.entries(paths))('Undo precondition on the server (%s)', (_name, push) => {
  beforeEach(() => resetServerDbForTests());
  afterEach(() => resetServerDbForTests());

  const stored = async () => (await getAllCentralTables(OWNER)).tables;

  it('reverts the version written by the undone edit', async () => {
    await put(edited);
    await push(undo);
    expect((await stored()).foodLogs[0].amount).toBe(100);
  });

  it('applies when the undone edit never reached the server', async () => {
    await put(original);
    await push(undo);
    expect((await stored()).foodLogs[0].updatedAt).toBe(T + 4);
  });

  it('keeps a newer edit the client has not pulled', async () => {
    await put({ ...edited, amount: 777, updatedAt: T + 3 });
    await push(undo);
    expect((await stored()).foodLogs[0].amount).toBe(777);
  });

  it('does not resurrect an entry deleted meanwhile', async () => {
    await put(edited);
    await applyTableMutation(OWNER, {
      table: 'foodLogs',
      op: 'delete',
      keys: ['log-1'],
      deletedAt: T + 3,
    });
    await push(undo);
    const tables = await stored();
    expect(tables.foodLogs).toEqual([]);
    expect(tables.tombstones).toHaveLength(1);
  });

  it('ignores the marker once a later edit moved the version on', async () => {
    await put({ ...edited, updatedAt: T + 3 });
    await push({ ...undo, amount: 300, updatedAt: T + 5 });
    expect((await stored()).foodLogs[0].amount).toBe(300);
  });
});
