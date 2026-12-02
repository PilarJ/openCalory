import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const mockGetServerDbStatus = vi.fn();
const mockGetAllCentralTables = vi.fn();
const mockSyncCentralTables = vi.fn();
const mockApplyTableMutation = vi.fn();

vi.mock('@/lib/db/server-db', () => ({
  getServerDbStatus: () => mockGetServerDbStatus(),
  getAllCentralTables: (...args: unknown[]) => mockGetAllCentralTables(...args),
  syncCentralTables: (...args: unknown[]) => mockSyncCentralTables(...args),
  applyTableMutation: (...args: unknown[]) => mockApplyTableMutation(...args),
}));

// Auth is covered elsewhere; these tests target the error-logging path.
vi.mock('@/lib/auth/session', () => ({
  resolveRequestOwner: async () => ({ ok: true, ownerId: '', user: null }),
}));

import { GET, POST } from '@/app/api/db/sync/route';

describe('/api/db/sync error logging', () => {
  const originalSyncAccessKey = process.env.SYNC_ACCESS_KEY;

  beforeEach(() => {
    delete process.env.SYNC_ACCESS_KEY;
    vi.clearAllMocks();
    mockGetServerDbStatus.mockReturnValue({
      configured: true,
      mode: 'local-sqlite',
      label: 'Local SQLite',
    });
  });

  afterEach(() => {
    if (originalSyncAccessKey === undefined) {
      delete process.env.SYNC_ACCESS_KEY;
    } else {
      process.env.SYNC_ACCESS_KEY = originalSyncAccessKey;
    }
    vi.restoreAllMocks();
  });

  it('logs error message and cause on GET failure while returning 500', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetAllCentralTables.mockRejectedValueOnce(
      new Error('sync failed', { cause: new Error('SQLITE_CANTOPEN') })
    );

    const res = await GET(new Request('http://localhost/api/db/sync'));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json).toEqual({ ok: false, error: 'sync failed' });
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const logged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(logged).toContain('[sync] GET failed:');
    expect(logged).toContain('sync failed');
    expect(logged).toContain('SQLITE_CANTOPEN');
  });

  it('logs error message and cause on POST failure while returning 500', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSyncCentralTables.mockRejectedValueOnce(
      new Error('sync failed', { cause: new Error('SQLITE_CANTOPEN') })
    );

    const res = await POST(
      new Request('http://localhost/api/db/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync', mode: 'merge', tables: {} }),
      })
    );
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json).toEqual({ ok: false, error: 'sync failed' });
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const logged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(logged).toContain('[sync] POST failed:');
    expect(logged).toContain('sync failed');
    expect(logged).toContain('SQLITE_CANTOPEN');
  });

  it('sanitizes credentials and handles nested causes without leaking tokens', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deepCause = new Error(
      'libsql://user:super-secret-pass@db.turso.io?authToken=topsecret123 Bearer my-secret-jwt'
    );
    const midCause = new Error('transport error', { cause: deepCause });
    mockGetAllCentralTables.mockRejectedValueOnce(
      new Error('sync failed', { cause: midCause })
    );

    const res = await GET(new Request('http://localhost/api/db/sync'));
    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const logged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(logged).toContain('sync failed');
    expect(logged).toContain('transport error');
    expect(logged).not.toContain('super-secret-pass');
    expect(logged).not.toContain('topsecret123');
    expect(logged).not.toContain('my-secret-jwt');
  });

  it('includes sanitized err.code when present and redacts payload values in ZodError logs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const codedErr = Object.assign(new Error('unable to open database file'), {
      code: 'SQLITE_CANTOPEN',
    });
    mockGetAllCentralTables.mockRejectedValueOnce(codedErr);

    const getRes = await GET(new Request('http://localhost/api/db/sync'));
    expect(getRes.status).toBe(500);
    const getLogged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(getLogged).toContain('[SQLITE_CANTOPEN]');
    expect(getLogged).toContain('unable to open database file');

    errorSpy.mockClear();

    const zodResult = z
      .object({ note: z.number() })
      .safeParse({ note: 'private-diary-entry-secret-text' });
    expect(zodResult.success).toBe(false);
    if (!zodResult.success) {
      mockSyncCentralTables.mockRejectedValueOnce(zodResult.error);
    }

    const postRes = await POST(
      new Request('http://localhost/api/db/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync', mode: 'merge', tables: {} }),
      })
    );
    expect(postRes.status).toBe(400);
    const postLogged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(postLogged).toContain('Validation error (1 issue): note (invalid_type)');
    expect(postLogged).not.toContain('private-diary-entry-secret-text');
  });
});
