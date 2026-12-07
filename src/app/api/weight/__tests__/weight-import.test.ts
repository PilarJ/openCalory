import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  applyTableMutation,
  LEGACY_OWNER_ID,
  getAllCentralTables,
  resetServerDbForTests,
} from '@/lib/db/server-db';
import { POST } from '../import/route';
import { GET as getLatest } from '../latest/route';
import { GET as getStatus } from '../status/route';

const EMPTY_PAYLOAD = {
  id: null,
  date: null,
  weight_kg: null,
  weight_lb: null,
  recorded_at: null,
};

function makeImportRequest(
  body: unknown,
  options?: { token?: string | null; url?: string }
): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (options?.token !== null) {
    headers.Authorization = `Bearer ${options?.token ?? 'shortcut-secret'}`;
  }
  return new Request(options?.url ?? 'http://localhost/api/weight/import', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/weight/import & echo-loop prevention', () => {
  const originalShortcutKey = process.env.SHORTCUT_API_KEY;

  beforeEach(async () => {
    resetServerDbForTests();
    await applyTableMutation(LEGACY_OWNER_ID, { table: 'weightLogs', op: 'clear' });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalShortcutKey === undefined) {
      delete process.env.SHORTCUT_API_KEY;
    } else {
      process.env.SHORTCUT_API_KEY = originalShortcutKey;
    }
    resetServerDbForTests();
  });

  it('enforces SHORTCUT_API_KEY (503 unconfigured, 401 missing/invalid Bearer token)', async () => {
    delete process.env.SHORTCUT_API_KEY;
    const unconfiguredRes = await POST(
      makeImportRequest({ weight_kg: 70, date: '2026-12-01' })
    );
    expect(unconfiguredRes.status).toBe(503);
    expect(unconfiguredRes.headers.get('cache-control')).toMatch(/no-store/i);

    process.env.SHORTCUT_API_KEY = 'shortcut-secret';

    const missingAuthRes = await POST(
      makeImportRequest({ weight_kg: 70, date: '2026-12-01' }, { token: null })
    );
    expect(missingAuthRes.status).toBe(401);
    expect(missingAuthRes.headers.get('cache-control')).toMatch(/no-store/i);

    const wrongAuthRes = await POST(
      makeImportRequest(
        { weight_kg: 70, date: '2026-12-01' },
        { token: 'wrong-key' }
      )
    );
    expect(wrongAuthRes.status).toBe(401);

    // Failed auth must NOT mark shortcut as connected
    const statusRes = await getStatus();
    expect(await statusRes.json()).toEqual({
      configured: true,
      connected: false,
      lastSyncedAt: null,
    });
  });

  it('returns 400 on malformed JSON, out-of-range weight (<20kg or >400kg), or invalid date/tz', async () => {
    process.env.SHORTCUT_API_KEY = 'shortcut-secret';

    const badJsonRes = await POST(makeImportRequest('{not-json'));
    expect(badJsonRes.status).toBe(400);

    const missingWeightRes = await POST(
      makeImportRequest({ date: '2026-12-01' })
    );
    expect(missingWeightRes.status).toBe(400);

    const tooLowKgRes = await POST(
      makeImportRequest({ weight_kg: 19.9, date: '2026-12-01' })
    );
    expect(tooLowKgRes.status).toBe(400);

    const tooHighKgRes = await POST(
      makeImportRequest({ weight_kg: 400.1, date: '2026-12-01' })
    );
    expect(tooHighKgRes.status).toBe(400);

    // 40 lb (~18.14 kg) < 20 kg
    const tooLowLbRes = await POST(
      makeImportRequest({ weight_lb: 40, date: '2026-12-01' })
    );
    expect(tooLowLbRes.status).toBe(400);

    // 900 lb (~408.23 kg) > 400 kg
    const tooHighLbRes = await POST(
      makeImportRequest({ weight_lb: 900, date: '2026-12-01' })
    );
    expect(tooHighLbRes.status).toBe(400);

    const badDateRes = await POST(
      makeImportRequest({ weight_kg: 70, date: '2026-02-30' })
    );
    expect(badDateRes.status).toBe(400);

    const badTzRes = await POST(
      makeImportRequest({ weight_kg: 70, tz: 'Not/A_Timezone' })
    );
    expect(badTzRes.status).toBe(400);

    const badRecordedAtRes = await POST(
      makeImportRequest({
        weight_kg: 70,
        date: '2026-12-01',
        recorded_at: 'not-a-timestamp',
      })
    );
    expect(badRecordedAtRes.status).toBe(400);
  });

  it('upserts w_apple_health_<YYYY-MM-DD> from weight_lb, preserves createdAt on same-day re-import, and records sync timestamp', async () => {
    process.env.SHORTCUT_API_KEY = 'shortcut-secret';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T07:00:00.000Z'));

    const firstRes = await POST(
      makeImportRequest({ weight_lb: 154.32, date: '2026-12-01' })
    );
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get('cache-control')).toMatch(/no-store/i);

    const firstBody = (await firstRes.json()) as {
      ok: boolean;
      id: string;
      date: string;
      weight_kg: number;
      weight_lb: number;
      recorded_at: string;
      source: string;
    };
    expect(firstBody).toEqual({
      ok: true,
      id: 'w_apple_health_2026-12-01',
      date: '2026-12-01',
      weight_kg: 70,
      weight_lb: 154.32,
      recorded_at: '2026-12-01T07:00:00.000Z',
      source: 'apple_health',
    });

    const afterFirst = await getAllCentralTables(LEGACY_OWNER_ID);
    expect(afterFirst.tables.weightLogs).toHaveLength(1);
    const savedFirst = afterFirst.tables.weightLogs[0];
    expect(savedFirst.id).toBe('w_apple_health_2026-12-01');
    expect(savedFirst.source).toBe('apple_health');
    expect(savedFirst.weightKg).toBe(70);
    const initialCreatedAt = savedFirst.createdAt;

    // Shortcut sync status is now connected with lastSyncedAt recorded
    const statusRes = await getStatus();
    const statusBody = (await statusRes.json()) as {
      configured: boolean;
      connected: boolean;
      lastSyncedAt: string | null;
    };
    expect(statusBody.configured).toBe(true);
    expect(statusBody.connected).toBe(true);
    expect(statusBody.lastSyncedAt).toBe('2026-12-01T07:00:00.000Z');

    // Re-import later the same day -> preserves createdAt, updates weightKg & updatedAt
    vi.setSystemTime(new Date('2026-12-01T19:30:00.000Z'));
    const secondRes = await POST(
      makeImportRequest({ weightKg: 70.6, date: '2026-12-01' })
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as {
      ok: boolean;
      id: string;
      weight_kg: number;
      source: string;
    };
    expect(secondBody.ok).toBe(true);
    expect(secondBody.id).toBe('w_apple_health_2026-12-01');
    expect(secondBody.weight_kg).toBe(70.6);
    expect(secondBody.source).toBe('apple_health');

    const afterSecond = await getAllCentralTables(LEGACY_OWNER_ID);
    expect(afterSecond.tables.weightLogs).toHaveLength(1);
    const savedSecond = afterSecond.tables.weightLogs[0];
    expect(savedSecond.createdAt).toBe(initialCreatedAt);
    expect(savedSecond.updatedAt).toBeGreaterThan(initialCreatedAt);
    expect(savedSecond.weightKg).toBe(70.6);
  });

  it('resolves date from tz (defaulting to UTC) when date is omitted', async () => {
    process.env.SHORTCUT_API_KEY = 'shortcut-secret';
    vi.useFakeTimers();
    // 2026-12-01T02:00:00.000Z is 2026-11-30 21:00 in America/New_York, 2026-12-01 in UTC
    vi.setSystemTime(new Date('2026-12-01T02:00:00.000Z'));

    const utcRes = await POST(makeImportRequest({ weight_kg: 72.5 }));
    expect(utcRes.status).toBe(200);
    expect((await utcRes.json()).id).toBe('w_apple_health_2026-12-01');

    const nyRes = await POST(
      makeImportRequest({ weight_kg: 72.2, timezone: 'America/New_York' })
    );
    expect(nyRes.status).toBe(200);
    expect((await nyRes.json()).id).toBe('w_apple_health_2026-11-30');
  });

  it('prevents echo loops: GET /api/weight/latest excludes apple_health imports by default and returns them only with includeImported=1', async () => {
    process.env.SHORTCUT_API_KEY = 'shortcut-secret';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T09:00:00.000Z'));

    // 1. Import an Apple Health weigh-in for 2026-12-01
    const importRes = await POST(
      makeImportRequest({ weight_lb: 154.32, date: '2026-12-01' })
    );
    expect(importRes.status).toBe(200);

    // 2. Default GET /api/weight/latest must NOT echo back the imported Apple Health row
    const latestDefaultRes = await getLatest(
      new Request('http://localhost/api/weight/latest?date=2026-12-01', {
        headers: { Authorization: 'Bearer shortcut-secret' },
      })
    );
    expect(latestDefaultRes.status).toBe(200);
    expect(await latestDefaultRes.json()).toEqual(EMPTY_PAYLOAD);

    // 3. Escape hatch ?includeImported=1 DOES return the imported row
    const latestIncludedRes = await getLatest(
      new Request(
        'http://localhost/api/weight/latest?date=2026-12-01&includeImported=1',
        {
          headers: { Authorization: 'Bearer shortcut-secret' },
        }
      )
    );
    expect(latestIncludedRes.status).toBe(200);
    expect(await latestIncludedRes.json()).toEqual({
      id: 'w_apple_health_2026-12-01',
      date: '2026-12-01',
      weight_kg: 70,
      weight_lb: 154.32,
      recorded_at: '2026-12-01T09:00:00.000Z',
    });

    // 4. When a manual weigh-in also exists earlier that day, default GET returns the manual one (not the newer apple_health import)
    await applyTableMutation(LEGACY_OWNER_ID, {
      table: 'weightLogs',
      op: 'put',
      values: [
        {
          id: 'w_manual_morning',
          date: '2026-12-01',
          weightKg: 70.4,
          source: 'manual',
          recordedAt: '2026-12-01T06:00:00.000Z',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });

    const latestManualOnlyRes = await getLatest(
      new Request('http://localhost/api/weight/latest?date=2026-12-01', {
        headers: { Authorization: 'Bearer shortcut-secret' },
      })
    );
    expect(latestManualOnlyRes.status).toBe(200);
    expect(await latestManualOnlyRes.json()).toEqual({
      id: 'w_manual_morning',
      date: '2026-12-01',
      weight_kg: 70.4,
      weight_lb: 155.21,
      recorded_at: '2026-12-01T06:00:00.000Z',
    });
  });
});
