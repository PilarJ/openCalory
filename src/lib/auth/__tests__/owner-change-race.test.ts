import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db/opencalory-db';
import { DATA_OWNER_KEY, ensureLocalDataOwner, startAnonymousLocalData } from '../data-owner';

/** Privacy review: an owner assigned while the diary was being counted must survive. */
describe('owner changes', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    window.localStorage.clear();
  });

  it('startAnonymousLocalData never overwrites an owner assigned during the count', async () => {
    const realCount = db.table('foodLogs').count.bind(db.table('foodLogs'));
    vi.spyOn(db.table('foodLogs'), 'count').mockImplementation((async () => {
      const count = await realCount();
      window.localStorage.setItem(DATA_OWNER_KEY, 'u-other-tab');
      return count;
    }) as never);

    await startAnonymousLocalData();

    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe('u-other-tab');
  });

  it('serializes concurrent owner changes', async () => {
    await Promise.all([
      startAnonymousLocalData(),
      ensureLocalDataOwner({ id: 'u-a', role: 'user' }),
    ]);
    // Whatever ran first, the later change saw the earlier marker: never a stale overwrite.
    expect(window.localStorage.getItem(DATA_OWNER_KEY)).toBe('u-a');
  });
});
