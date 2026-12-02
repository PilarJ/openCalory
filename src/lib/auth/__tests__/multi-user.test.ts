import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as syncGet, POST as syncPost } from '@/app/api/db/sync/route';
import { POST as registerPost } from '@/app/api/auth/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { POST as logoutPost } from '@/app/api/auth/logout/route';
import { GET as sessionGet } from '@/app/api/auth/sync-session/route';
import {
  DELETE as tokensDelete,
  GET as tokensGet,
  POST as tokensPost,
} from '@/app/api/account/tokens/route';
import {
  DELETE as adminDelete,
  GET as adminGet,
  PATCH as adminPatch,
} from '@/app/api/admin/users/route';
import { POST as weightImport } from '@/app/api/weight/import/route';
import { GET as weightLatest } from '@/app/api/weight/latest/route';
import { GET as weightStatus } from '@/app/api/weight/status/route';
import { POST as refinePost } from '@/app/api/ai/refine/route';
import { getAllCentralTables, LEGACY_OWNER_ID, resetServerDbForTests } from '@/lib/db/server-db';
import { resetRateLimitsForTests } from '../rate-limit';

const BASE = 'http://localhost';

function jsonRequest(
  path: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function sessionCookieOf(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  const match = /opencalory_session=([^;]*)/.exec(header);
  if (!match?.[1]) throw new Error('no session cookie');
  return `opencalory_session=${match[1]}`;
}

async function register(email: string, password = 'correct-horse-battery', extra = {}) {
  const res = await registerPost(jsonRequest('/api/auth/register', 'POST', { email, password, ...extra }));
  return { res, cookie: res.status === 201 ? sessionCookieOf(res) : '' };
}

const makeLog = (id: string, name: string) => ({
  id,
  date: '2026-11-15',
  mealSlot: 'lunch',
  foodId: 'staple:chicken',
  name,
  source: 'staple',
  amount: 150,
  unit: 'g',
  nutritionSnapshot: { calories: 248, protein: 46.5, carbs: 0, fat: 5.4, fiber: 0, micros: {} },
  createdAt: 1_700_000_000_000,
});

const makeGoals = (dailyCalories: number, updatedAt: number) => ({
  id: 'active',
  dailyCalories,
  proteinG: 160,
  carbsG: 200,
  fatG: 65,
  fiberG: 30,
  micronutrientTargets: {},
  mealSlots: [{ id: 'lunch', name: 'Lunch', weightPct: 100 }],
  updatedAt,
});

const makeWeight = (id: string, weightKg: number) => ({
  id,
  date: '2026-11-20',
  weightKg,
  source: 'manual',
  recordedAt: '2026-11-20T07:00:00.000Z',
  createdAt: 1000,
  updatedAt: 1000,
});

async function mutate(cookie: string, table: string, op: string, extra: Record<string, unknown>) {
  return syncPost(jsonRequest('/api/db/sync', 'POST', { action: 'mutate', table, op, ...extra }, { cookie }));
}

async function readTables(cookie: string) {
  const res = await syncGet(new Request(`${BASE}/api/db/sync`, { headers: { cookie } }));
  expect(res.status).toBe(200);
  return (await res.json()).tables;
}

describe('multi-user accounts', () => {
  const env = { ...process.env };

  beforeEach(() => {
    delete process.env.SYNC_ACCESS_KEY;
    delete process.env.SHORTCUT_API_KEY;
    delete process.env.OPENCALORY_PUBLIC_ORIGIN;
    resetServerDbForTests();
    resetRateLimitsForTests();
  });

  afterEach(() => {
    process.env = { ...env };
    resetServerDbForTests();
  });

  describe('registration, login and session cookie', () => {
    it('makes the first account admin and later ones regular users', async () => {
      const first = await register('admin@example.com');
      const second = await register('user@example.com');
      expect(first.res.status).toBe(201);
      expect((await first.res.json()).user.role).toBe('admin');
      expect((await second.res.json()).user.role).toBe('user');

      const duplicate = await register('ADMIN@example.com');
      expect(duplicate.res.status).toBe(409);
    });

    it('sets an httpOnly, SameSite=Lax, Secure session cookie and never returns the password hash', async () => {
      process.env.OPENCALORY_PUBLIC_ORIGIN = 'https://calories.example.com';
      const res = await registerPost(
        jsonRequest(
          '/api/auth/register',
          'POST',
          { email: 'a@example.com', password: 'correct-horse-battery' },
          { origin: 'https://calories.example.com' }
        )
      );
      expect(res.status).toBe(201);
      const cookie = res.headers.get('set-cookie') ?? '';
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/Secure/i);
      const text = JSON.stringify(await res.json());
      expect(text).not.toMatch(/password|\$2[aby]\$/i);
    });

    it('rejects weak passwords, invalid e-mails and cross-site requests', async () => {
      expect((await register('a@example.com', 'short')).res.status).toBe(400);
      expect((await register('not-an-email')).res.status).toBe(400);
      const crossSite = await registerPost(
        jsonRequest(
          '/api/auth/register',
          'POST',
          { email: 'a@example.com', password: 'correct-horse-battery' },
          { 'sec-fetch-site': 'cross-site' }
        )
      );
      expect(crossSite.status).toBe(403);
    });

    it('requires the existing SYNC_ACCESS_KEY to create the first account', async () => {
      process.env.SYNC_ACCESS_KEY = 'legacy-passphrase';
      const without = await register('a@example.com');
      expect(without.res.status).toBe(403);
      const wrong = await register('a@example.com', 'correct-horse-battery', { syncAccessKey: 'nope' });
      expect(wrong.res.status).toBe(403);
      const withKey = await register('a@example.com', 'correct-horse-battery', {
        syncAccessKey: 'legacy-passphrase',
      });
      expect(withKey.res.status).toBe(201);
      // Later registrations do not need it.
      expect((await register('b@example.com')).res.status).toBe(201);
    });

    it('logs in, reports the user via sync-session and logs out', async () => {
      await register('a@example.com');
      const login = await loginPost(
        jsonRequest('/api/auth/login', 'POST', { email: 'A@example.com', password: 'correct-horse-battery' })
      );
      expect(login.status).toBe(200);
      const cookie = sessionCookieOf(login);

      const session = await (await sessionGet(new Request(`${BASE}/api/auth/sync-session`, { headers: { cookie } }))).json();
      expect(session).toMatchObject({ accountsEnabled: true, authenticated: true, user: { email: 'a@example.com' } });

      const logout = await logoutPost(jsonRequest('/api/auth/logout', 'POST', undefined, { cookie }));
      expect(logout.status).toBe(200);
      expect(logout.headers.get('set-cookie')).toMatch(/opencalory_session=;/);
      const after = await syncGet(new Request(`${BASE}/api/db/sync`, { headers: { cookie } }));
      expect(after.status).toBe(401);
    });

    it('rate-limits failed logins (429 + Retry-After), even for the right password', async () => {
      await register('a@example.com');
      const attempt = (password: string) =>
        loginPost(jsonRequest('/api/auth/login', 'POST', { email: 'a@example.com', password }));
      for (let i = 0; i < 5; i += 1) {
        expect((await attempt('wrong-password-123')).status).toBe(401);
      }
      const blocked = await attempt('correct-horse-battery');
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    });
  });

  describe('data isolation through /api/db/sync', () => {
    it('user B cannot read or write user A diary, goals, weight or pins', async () => {
      const a = await register('a@example.com');
      const b = await register('b@example.com');

      expect((await mutate(a.cookie, 'foodLogs', 'put', { values: [makeLog('log-a', 'A steak')] })).status).toBe(200);
      expect((await mutate(a.cookie, 'userGoals', 'put', { values: [makeGoals(2000, 1000)] })).status).toBe(200);
      expect((await mutate(a.cookie, 'weightLogs', 'put', { values: [makeWeight('w-a', 80)] })).status).toBe(200);

      // B sees nothing of A.
      const bTables = await readTables(b.cookie);
      expect(bTables.foodLogs).toEqual([]);
      expect(bTables.userGoals).toEqual([]);
      expect(bTables.weightLogs).toEqual([]);

      // B writes the same ids (goals always use id "active") -> separate rows.
      await mutate(b.cookie, 'userGoals', 'put', { values: [makeGoals(1500, 9999)] });
      await mutate(b.cookie, 'foodLogs', 'put', { values: [makeLog('log-a', 'B hijack')] });

      // B deletes / clears / replace-syncs: A is untouched.
      await mutate(b.cookie, 'foodLogs', 'delete', { keys: ['log-a'] });
      await mutate(b.cookie, 'weightLogs', 'clear', {});
      const replace = await syncPost(
        jsonRequest(
          '/api/db/sync',
          'POST',
          { action: 'sync', mode: 'replace', tables: { foodLogs: [], userGoals: [], weightLogs: [] } },
          { cookie: b.cookie }
        )
      );
      expect(replace.status).toBe(200);
      const merge = await syncPost(
        jsonRequest(
          '/api/db/sync',
          'POST',
          { action: 'sync', mode: 'merge', tables: { userGoals: [makeGoals(1200, 99_999)] } },
          { cookie: b.cookie }
        )
      );
      const mergeBody = await merge.json();
      expect(mergeBody.tables.foodLogs).toEqual([]);
      expect(mergeBody.tables.userGoals[0].dailyCalories).toBe(1200);

      const aTables = await readTables(a.cookie);
      expect(aTables.foodLogs.map((l: { name: string }) => l.name)).toEqual(['A steak']);
      expect(aTables.userGoals[0].dailyCalories).toBe(2000);
      expect(aTables.weightLogs.map((w: { id: string }) => w.id)).toEqual(['w-a']);
      expect(aTables.tombstones).toEqual([]);
    });

    it('rejects requests without a session once accounts exist, including the old SYNC_ACCESS_KEY', async () => {
      process.env.SYNC_ACCESS_KEY = 'legacy-passphrase';
      await register('a@example.com', 'correct-horse-battery', { syncAccessKey: 'legacy-passphrase' });

      const anonymous = await syncGet(new Request(`${BASE}/api/db/sync`));
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ authRequired: true, accountsEnabled: true });

      const legacyBearer = await syncGet(
        new Request(`${BASE}/api/db/sync`, { headers: { authorization: 'Bearer legacy-passphrase' } })
      );
      expect(legacyBearer.status).toBe(401);

      // AI proxies (paid API keys) need an account session too.
      const ai = await refinePost(jsonRequest('/api/ai/refine', 'POST', {}, { authorization: 'Bearer legacy-passphrase' }));
      expect(ai.status).toBe(401);

      const forged = await syncGet(
        new Request(`${BASE}/api/db/sync`, { headers: { cookie: 'opencalory_session=forged' } })
      );
      expect(forged.status).toBe(401);
    });
  });

  describe('single-user mode (no accounts) is unchanged', () => {
    it('keeps using SYNC_ACCESS_KEY and the legacy owner', async () => {
      process.env.SYNC_ACCESS_KEY = 'legacy-passphrase';
      const anonymous = await syncGet(new Request(`${BASE}/api/db/sync`));
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ ok: false, error: 'Unauthorized', authRequired: true });

      const auth = { authorization: 'Bearer legacy-passphrase' };
      const put = await syncPost(
        jsonRequest('/api/db/sync', 'POST', { action: 'mutate', table: 'foodLogs', op: 'put', values: [makeLog('l1', 'Solo')] }, auth)
      );
      expect(put.status).toBe(200);
      const read = await syncGet(new Request(`${BASE}/api/db/sync`, { headers: auth }));
      expect((await read.json()).tables.foodLogs[0].name).toBe('Solo');

      const session = await (await sessionGet(new Request(`${BASE}/api/auth/sync-session`))).json();
      expect(session).toEqual({ authRequired: true, authenticated: false });
    });

    it('keeps SHORTCUT_API_KEY for the weight endpoints', async () => {
      process.env.SHORTCUT_API_KEY = 'shortcut-secret';
      const res = await weightImport(
        jsonRequest('/api/weight/import', 'POST', { weight_kg: 70.5, date: '2026-12-01' }, { authorization: 'Bearer shortcut-secret' })
      );
      expect(res.status).toBe(200);
    });
  });

  describe('per-user weight API keys', () => {
    it('stores weight only for the key owner and rejects SHORTCUT_API_KEY once accounts exist', async () => {
      process.env.SHORTCUT_API_KEY = 'shortcut-secret';
      const a = await register('a@example.com');
      const b = await register('b@example.com');

      const created = await tokensPost(jsonRequest('/api/account/tokens', 'POST', { scope: 'shortcut', label: 'iPhone' }, { cookie: a.cookie }));
      expect(created.status).toBe(201);
      const { token, info } = await created.json();
      expect(token).toMatch(/^oc_shortcut_/);

      const listed = await (await tokensGet(new Request(`${BASE}/api/account/tokens`, { headers: { cookie: a.cookie } }))).json();
      expect(listed.tokens).toEqual([expect.objectContaining({ id: info.id, label: 'iPhone', scope: 'shortcut' })]);
      expect(JSON.stringify(listed)).not.toContain(token);
      const bList = await (await tokensGet(new Request(`${BASE}/api/account/tokens`, { headers: { cookie: b.cookie } }))).json();
      expect(bList.tokens).toEqual([]);

      const legacy = await weightImport(
        jsonRequest('/api/weight/import', 'POST', { weight_kg: 70, date: '2026-12-01' }, { authorization: 'Bearer shortcut-secret' })
      );
      expect(legacy.status).toBe(401);

      const imported = await weightImport(
        jsonRequest('/api/weight/import', 'POST', { weight_kg: 71.3, date: '2026-12-01' }, { authorization: `Bearer ${token}` })
      );
      expect(imported.status).toBe(200);
      expect((await readTables(a.cookie)).weightLogs).toHaveLength(1);
      expect((await readTables(b.cookie)).weightLogs).toHaveLength(0);

      const latest = await weightLatest(new Request(`${BASE}/api/weight/latest`, { headers: { authorization: `Bearer ${token}` } }));
      expect(latest.status).toBe(200);

      const status = await weightStatus(new Request(`${BASE}/api/weight/status`, { headers: { cookie: a.cookie } }));
      expect(await status.json()).toMatchObject({ configured: true, connected: true, perUserKeys: true });
      const bStatus = await weightStatus(new Request(`${BASE}/api/weight/status`, { headers: { cookie: b.cookie } }));
      expect(await bStatus.json()).toMatchObject({ connected: false });

      // B cannot revoke A's token; A can.
      const bRevoke = await tokensDelete(new Request(`${BASE}/api/account/tokens?id=${info.id}`, { method: 'DELETE', headers: { cookie: b.cookie } }));
      expect(bRevoke.status).toBe(404);
      const aRevoke = await tokensDelete(new Request(`${BASE}/api/account/tokens?id=${info.id}`, { method: 'DELETE', headers: { cookie: a.cookie } }));
      expect(aRevoke.status).toBe(200);
      const afterRevoke = await weightLatest(new Request(`${BASE}/api/weight/latest`, { headers: { authorization: `Bearer ${token}` } }));
      expect(afterRevoke.status).toBe(401);
    });
  });

  describe('admin', () => {
    it('lets only the admin list, block and delete users', async () => {
      const admin = await register('admin@example.com');
      const user = await register('user@example.com');
      const userId = (await user.res.json()).user.id;
      const adminId = (await admin.res.json()).user.id;
      await mutate(user.cookie, 'foodLogs', 'put', { values: [makeLog('u-log', 'User food')] });

      const forbidden = await adminGet(new Request(`${BASE}/api/admin/users`, { headers: { cookie: user.cookie } }));
      expect(forbidden.status).toBe(403);
      const userTriesBlock = await adminPatch(jsonRequest('/api/admin/users', 'PATCH', { id: adminId, blocked: true }, { cookie: user.cookie }));
      expect(userTriesBlock.status).toBe(403);

      const list = await (await adminGet(new Request(`${BASE}/api/admin/users`, { headers: { cookie: admin.cookie } }))).json();
      expect(list.users.map((u: { email: string }) => u.email)).toEqual(['admin@example.com', 'user@example.com']);

      const selfBlock = await adminPatch(jsonRequest('/api/admin/users', 'PATCH', { id: adminId, blocked: true }, { cookie: admin.cookie }));
      expect(selfBlock.status).toBe(400);

      const block = await adminPatch(jsonRequest('/api/admin/users', 'PATCH', { id: userId, blocked: true }, { cookie: admin.cookie }));
      expect(block.status).toBe(200);
      const blockedRead = await syncGet(new Request(`${BASE}/api/db/sync`, { headers: { cookie: user.cookie } }));
      expect(blockedRead.status).toBe(401);
      const blockedLogin = await loginPost(jsonRequest('/api/auth/login', 'POST', { email: 'user@example.com', password: 'correct-horse-battery' }));
      expect(blockedLogin.status).toBe(401);

      const del = await adminDelete(new Request(`${BASE}/api/admin/users?id=${userId}`, { method: 'DELETE', headers: { cookie: admin.cookie } }));
      expect(del.status).toBe(200);
      const remaining = await (await adminGet(new Request(`${BASE}/api/admin/users`, { headers: { cookie: admin.cookie } }))).json();
      expect(remaining.users).toHaveLength(1);
      // The deleted user's data is gone and did not fall back to the legacy owner.
      expect((await getAllCentralTables(userId)).counts.foodLogs).toBe(0);
      expect((await getAllCentralTables(LEGACY_OWNER_ID)).counts.foodLogs).toBe(0);
    });
  });
});
