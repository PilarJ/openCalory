import crypto from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { POST as mcpPost, GET as mcpGet } from '@/app/api/mcp/route';
import { GET as authorizeGet, POST as authorizePost } from '@/app/authorize/route';
import { POST as registerClientPost } from '@/app/register/route';
import { POST as tokenPost } from '@/app/token/route';
import { GET as metadataGet } from '@/app/.well-known/oauth-authorization-server/route';
import { GET as resourceGet } from '@/app/.well-known/oauth-protected-resource/[[...resource]]/route';
import { GET as syncGet, POST as syncPost } from '@/app/api/db/sync/route';
import { POST as registerPost } from '@/app/api/auth/register/route';
import { POST as tokensPost } from '@/app/api/account/tokens/route';
import { getLibsqlClient, resetServerDbForTests } from '@/lib/db/server-db';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';

const BASE = 'http://localhost';
const PASSWORD = 'correct-horse-battery';
const REDIRECT = 'http://localhost:6274/oauth/callback';

function json(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function createUser(email: string) {
  const res = await registerPost(json('/api/auth/register', { email, password: PASSWORD }));
  expect(res.status).toBe(201);
  const cookie = `opencalory_session=${/opencalory_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '')?.[1]}`;
  const tokenRes = await tokensPost(json('/api/account/tokens', { scope: 'mcp', label: 'test' }, { cookie }));
  const { token } = await tokenRes.json();
  return { cookie, token: token as string };
}

let rpcId = 0;
async function rpc(token: string | null, method: string, params: unknown = {}) {
  const res = await mcpPost(
    json(
      '/api/mcp',
      { jsonrpc: '2.0', id: ++rpcId, method, params },
      {
        Accept: 'application/json, text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'User-Agent': 'vitest-client',
      }
    )
  );
  return { res, body: res.status === 200 ? await res.json() : null };
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc(token, 'tools/call', { name, arguments: args });
  const result = body.result;
  const text = result.content[0].text as string;
  return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
}

async function pullTables(cookie: string) {
  const res = await syncGet(new Request(`${BASE}/api/db/sync`, { headers: { cookie } }));
  return (await res.json()).tables;
}

const custom = { name: 'Test bowl', unit: 'serving', calories: 500, protein: 30, carbs: 50, fat: 15 };

describe('MCP endpoint', () => {
  beforeEach(() => {
    delete process.env.SYNC_ACCESS_KEY;
    delete process.env.OPENCALORY_PUBLIC_ORIGIN;
    resetServerDbForTests();
    resetRateLimitsForTests();
  });

  it('rejects requests without a valid token and points to the OAuth metadata', async () => {
    await createUser('a@example.com');
    const anon = await rpc(null, 'tools/list');
    expect(anon.res.status).toBe(401);
    expect(anon.res.headers.get('www-authenticate')).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/mcp"'
    );
    expect((await rpc('oc_mcp_bogus', 'tools/list')).res.status).toBe(401);
    // A shortcut-scope token is not an MCP token.
    const { cookie } = await createUser('b@example.com');
    const shortcut = await (
      await tokensPost(json('/api/account/tokens', { scope: 'shortcut', label: 's' }, { cookie }))
    ).json();
    expect((await rpc(shortcut.token, 'tools/list')).res.status).toBe(401);
    expect((await mcpGet(new Request(`${BASE}/api/mcp`))).status).toBe(401);
  });

  it('lists the read and write tools', async () => {
    const { token } = await createUser('a@example.com');
    const { body } = await rpc(token, 'tools/list');
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      'add_food_entry',
      'add_weight',
      'delete_food_entry',
      'get_day_totals',
      'get_diary',
      'get_goals',
      'get_weight_history',
      'search_foods',
      'update_food_entry',
    ]);
  });

  it('writes through MCP, shows the data after a sync pull and logs who wrote it', async () => {
    const a = await createUser('a@example.com');
    const added = await callTool(a.token, 'add_food_entry', {
      date: '2026-12-01',
      mealSlot: 'lunch',
      amount: 2,
      custom,
    });
    expect(added.isError).toBe(false);

    const tables = await pullTables(a.cookie);
    expect(tables.foodLogs.map((l: { id: string }) => l.id)).toContain(added.data.id);

    const totals = await callTool(a.token, 'get_day_totals', { date: '2026-12-01' });
    expect(totals.data.totals.calories).toBe(500);

    const updated = await callTool(a.token, 'update_food_entry', { id: added.data.id, amount: 4 });
    expect(updated.data.nutritionSnapshot.calories).toBe(1000);

    await callTool(a.token, 'add_weight', { weightKg: 80.5, date: '2026-12-01' });
    const weights = await callTool(a.token, 'get_weight_history', {});
    expect(weights.data).toHaveLength(1);
    expect((await pullTables(a.cookie)).weightLogs).toHaveLength(1);

    const deleted = await callTool(a.token, 'delete_food_entry', { id: added.data.id });
    expect(deleted.isError).toBe(false);
    expect((await pullTables(a.cookie)).foodLogs).toHaveLength(0);

    const log = await getLibsqlClient().execute('SELECT * FROM mcp_write_log ORDER BY at ASC');
    expect(log.rows.map((r) => r.tool)).toEqual([
      'add_food_entry',
      'update_food_entry',
      'add_weight',
      'delete_food_entry',
    ]);
    for (const row of log.rows) {
      expect(row.user_id).toBeTruthy();
      expect(row.client).toBe('api-token: vitest-client');
      expect(Number(row.at)).toBeGreaterThan(0);
    }
  });

  it("keeps user A's token away from user B's data (read, update, delete)", async () => {
    const a = await createUser('a@example.com');
    const b = await createUser('b@example.com');
    const bEntry = (
      await callTool(b.token, 'add_food_entry', { date: '2026-12-02', amount: 1, custom })
    ).data;
    await callTool(b.token, 'add_weight', { weightKg: 70, date: '2026-12-02' });

    const aDiary = await callTool(a.token, 'get_diary', { from: '2026-12-01', to: '2026-12-31' });
    expect(aDiary.data).toEqual([]);
    expect((await callTool(a.token, 'get_day_totals', { date: '2026-12-02' })).data.entryCount).toBe(0);
    expect((await callTool(a.token, 'get_weight_history', {})).data).toEqual([]);

    const edit = await callTool(a.token, 'update_food_entry', { id: bEntry.id, amount: 99 });
    expect(edit.isError).toBe(true);
    const del = await callTool(a.token, 'delete_food_entry', { id: bEntry.id });
    expect(del.isError).toBe(true);

    const bDiary = await callTool(b.token, 'get_diary', { from: '2026-12-02' });
    expect(bDiary.data).toHaveLength(1);
    expect(bDiary.data[0].amount).toBe(1);
    expect((await pullTables(a.cookie)).foodLogs).toHaveLength(0);
  });

  it('resolves browser delete vs MCP edit with the sync rules', async () => {
    const a = await createUser('a@example.com');
    const entry = (await callTool(a.token, 'add_food_entry', { date: '2026-12-03', amount: 1, custom })).data;

    // Browser deletes the record (tombstone newer than the record).
    await syncPost(
      json('/api/db/sync', { action: 'mutate', table: 'foodLogs', op: 'delete', keys: [entry.id], deletedAt: Date.now() + 1000 }, { cookie: a.cookie })
    );
    // MCP edit of the deleted record must not resurrect it.
    const edit = await callTool(a.token, 'update_food_entry', { id: entry.id, amount: 3 });
    expect(edit.isError).toBe(true);
    expect((await pullTables(a.cookie)).foodLogs).toHaveLength(0);

    // A stale copy pushed by another device (older than the tombstone) stays deleted in merge sync.
    await syncPost(
      json('/api/db/sync', { action: 'sync', mode: 'merge', tables: { foodLogs: [entry] } }, { cookie: a.cookie })
    );
    expect((await pullTables(a.cookie)).foodLogs).toHaveLength(0);

    // And the reverse: MCP deletes, then the browser syncs its older copy: delete wins.
    const second = (await callTool(a.token, 'add_food_entry', { date: '2026-12-03', amount: 1, custom })).data;
    await callTool(a.token, 'delete_food_entry', { id: second.id });
    await syncPost(
      json('/api/db/sync', { action: 'sync', mode: 'merge', tables: { foodLogs: [second] } }, { cookie: a.cookie })
    );
    expect((await pullTables(a.cookie)).foodLogs).toHaveLength(0);
  });

  it('validates tool input', async () => {
    const a = await createUser('a@example.com');
    expect((await callTool(a.token, 'add_food_entry', { date: '2026-12-01', amount: 1 })).isError).toBe(true);
    expect(
      (await callTool(a.token, 'add_food_entry', { date: '2026-12-01', amount: 1, custom, catalogFoodId: 'x' })).isError
    ).toBe(true);
    expect((await callTool(a.token, 'get_diary', { from: '2026-12-31', to: '2026-12-01' })).isError).toBe(true);
    expect((await callTool(a.token, 'add_weight', { weightKg: -3 })).isError).toBe(true);
  });
});

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

describe('OAuth 2.1 flow', () => {
  beforeEach(() => {
    delete process.env.OPENCALORY_PUBLIC_ORIGIN;
    resetServerDbForTests();
    resetRateLimitsForTests();
  });

  async function registerClient(redirect = REDIRECT) {
    const res = await registerClientPost(json('/register', { client_name: 'MCP Inspector', redirect_uris: [redirect] }));
    return { res, body: await res.json() };
  }

  function authorizeParams(clientId: string, challenge: string, redirect = REDIRECT) {
    return {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      state: 'xyz',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
  }

  async function authorize(clientId: string, challenge: string, email: string, password = PASSWORD) {
    const form = new URLSearchParams({ ...authorizeParams(clientId, challenge), email, password });
    return authorizePost(
      new Request(`${BASE}/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      })
    );
  }

  function tokenRequest(params: Record<string, string>) {
    return tokenPost(
      new Request(`${BASE}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params),
      })
    );
  }

  it('publishes discovery metadata', async () => {
    const as = await (await metadataGet(new Request(`${BASE}/.well-known/oauth-authorization-server`))).json();
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      code_challenge_methods_supported: ['S256'],
    });
    const rs = await (await resourceGet(new Request(`${BASE}/.well-known/oauth-protected-resource/api/mcp`))).json();
    expect(rs).toMatchObject({ resource: `${BASE}/api/mcp`, authorization_servers: [BASE] });
  });

  it('runs register → authorize (PKCE) → token → MCP call → refresh', async () => {
    const user = await createUser('a@example.com');
    const { res, body: client } = await registerClient();
    expect(res.status).toBe(201);

    const { verifier, challenge } = pkce();
    const page = await authorizeGet(
      new Request(`${BASE}/authorize?${new URLSearchParams(authorizeParams(client.client_id, challenge))}`)
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('MCP Inspector');

    const redirect = await authorize(client.client_id, challenge, 'a@example.com');
    expect(redirect.status).toBe(303);
    const location = new URL(redirect.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('xyz');
    const code = location.searchParams.get('code') ?? '';

    const tokenParams = {
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    };
    const tokenRes = await tokenRequest(tokenParams);
    expect(tokenRes.status).toBe(200);
    const tokens = await tokenRes.json();
    expect(tokens.token_type).toBe('Bearer');

    // Code is single use.
    expect((await tokenRequest(tokenParams)).status).toBe(400);

    const added = await callTool(tokens.access_token, 'add_food_entry', { date: '2026-12-04', amount: 1, custom });
    expect(added.isError).toBe(false);
    expect((await pullTables(user.cookie)).foodLogs).toHaveLength(1);
    const log = await getLibsqlClient().execute('SELECT client FROM mcp_write_log');
    expect(log.rows[0].client).toBe('oauth: MCP Inspector');

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    });
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).access_token).not.toBe(tokens.access_token);
    // The rotated refresh token no longer works.
    expect(
      (await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id })).status
    ).toBe(400);
  });

  it('rejects wrong PKCE verifier, wrong password, unknown redirect URI and bad registrations', async () => {
    await createUser('a@example.com');
    const { body: client } = await registerClient();
    const { challenge } = pkce();

    expect((await authorize(client.client_id, challenge, 'a@example.com', 'wrong-password-123')).status).toBe(401);

    const ok = await authorize(client.client_id, challenge, 'a@example.com');
    const code = new URL(ok.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const bad = await tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_verifier: pkce().verifier,
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('invalid_grant');

    const evil = await authorizeGet(
      new Request(`${BASE}/authorize?${new URLSearchParams(authorizeParams(client.client_id, challenge, 'https://evil.example/cb'))}`)
    );
    expect(evil.status).toBe(400);

    expect((await registerClient('javascript:alert(1)')).res.status).toBe(400);
    expect((await registerClient('http://evil.example/cb')).res.status).toBe(400);
  });

  it('does not accept OAuth tokens of a blocked or deleted account', async () => {
    await createUser('a@example.com');
    const { body: client } = await registerClient();
    const { verifier, challenge } = pkce();
    const redirect = await authorize(client.client_id, challenge, 'a@example.com');
    const code = new URL(redirect.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokens = await (
      await tokenRequest({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      })
    ).json();
    await getLibsqlClient().execute('UPDATE users SET blocked = 1');
    expect((await rpc(tokens.access_token, 'tools/list')).res.status).toBe(401);
  });
});

describe('OAuth registration hardening', () => {
  beforeEach(() => {
    resetServerDbForTests();
    resetRateLimitsForTests();
  });

  it('shows the redirect host on the consent page and prunes unused clients', async () => {
    const reg = await (
      await registerClientPost(json('/register', { client_name: 'Evil', redirect_uris: ['https://cb.example.org/x'] }))
    ).json();
    const { challenge } = pkce();
    const page = await authorizeGet(
      new Request(
        `${BASE}/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://cb.example.org/x', code_challenge: challenge, code_challenge_method: 'S256' })}`
      )
    );
    const html = await page.text();
    expect(html).toContain('cb.example.org');
    expect(html).toContain('unverified');

    await getLibsqlClient().execute('UPDATE oauth_clients SET created_at = 1');
    await registerClientPost(json('/register', { redirect_uris: ['https://cb.example.org/y'] }));
    const left = await getLibsqlClient().execute('SELECT COUNT(*) AS n FROM oauth_clients');
    expect(Number(left.rows[0].n)).toBe(1);
  });
});
