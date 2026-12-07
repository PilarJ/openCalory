import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as registerPost } from '@/app/api/auth/register/route';
import { POST as loginPost } from '@/app/api/auth/login/route';
import { resetServerDbForTests } from '@/lib/db/server-db';
import {
  clientAddress,
  FIRST_ACCOUNT_KEY_RULE,
  LOGIN_FAILURE_RULE,
  LOGIN_GLOBAL_FAILURE_RULE,
  MAX_BUCKETS,
  recordAttempt,
  resetRateLimitsForTests,
  retryAfterSeconds,
} from '../rate-limit';

const BASE = 'http://localhost';

function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const login = (email: string, password: string, headers: Record<string, string> = {}) =>
  loginPost(jsonRequest('/api/auth/login', { email, password }, headers));

describe('auth rate limiting hardening', () => {
  const env = { ...process.env };

  beforeEach(() => {
    delete process.env.SYNC_ACCESS_KEY;
    delete process.env.TRUSTED_PROXY_IP_HEADER;
    delete process.env.OPENCALORY_PUBLIC_ORIGIN;
    resetServerDbForTests();
    resetRateLimitsForTests();
  });

  afterEach(() => {
    process.env = { ...env };
    resetServerDbForTests();
  });

  describe('check-then-act race (TOCTOU)', () => {
    it('counts concurrent failed logins before the slow password check finishes', async () => {
      await registerPost(
        jsonRequest('/api/auth/register', { email: 'a@example.com', password: 'correct-horse-battery' })
      );
      const burst = await Promise.all(
        Array.from({ length: LOGIN_FAILURE_RULE.limit * 3 }, () =>
          login('a@example.com', 'wrong-password-123')
        )
      );
      const unauthorized = burst.filter((r) => r.status === 401).length;
      expect(unauthorized).toBeLessThanOrEqual(LOGIN_FAILURE_RULE.limit);
      expect(burst.filter((r) => r.status === 429).length).toBe(
        burst.length - unauthorized
      );
    });

    it('does not count a successful login against the client address', async () => {
      await registerPost(
        jsonRequest('/api/auth/register', { email: 'a@example.com', password: 'correct-horse-battery' })
      );
      for (let i = 0; i < LOGIN_FAILURE_RULE.limit + 2; i += 1) {
        expect((await login('a@example.com', 'correct-horse-battery')).status).toBe(200);
      }
    });
  });

  describe('client address', () => {
    it('ignores client-supplied proxy headers when no trusted proxy is configured', () => {
      const req = (headers: Record<string, string>) => new Request(`${BASE}/x`, { headers });
      // Next.js fills x-forwarded-for from the socket when the client sent none.
      expect(clientAddress(req({ 'x-forwarded-for': '10.0.0.5' }))).toBe('10.0.0.5');
      expect(
        clientAddress(req({ 'x-forwarded-for': '10.0.0.5', 'cf-connecting-ip': '1.2.3.4' }))
      ).toBe('10.0.0.5');
      expect(clientAddress(req({ 'x-forwarded-for': '10.0.0.5', 'x-real-ip': '1.2.3.4' }))).toBe(
        '10.0.0.5'
      );
    });

    it('trusts only the configured proxy header', () => {
      process.env.TRUSTED_PROXY_IP_HEADER = 'cf-connecting-ip';
      const withHeaders = new Request(`${BASE}/x`, {
        headers: { 'x-forwarded-for': '10.0.0.5', 'cf-connecting-ip': '1.2.3.4' },
      });
      expect(clientAddress(withHeaders)).toBe('1.2.3.4');

      process.env.TRUSTED_PROXY_IP_HEADER = 'x-forwarded-for';
      const chain = new Request(`${BASE}/x`, {
        headers: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' },
      });
      // The nearest proxy appends the address it saw; earlier hops are client-controlled.
      expect(clientAddress(chain)).toBe('1.2.3.4');
    });

    it('does not let a rotated cf-connecting-ip lift the per-address login limit', async () => {
      const attempt = (i: number) =>
        login(`user${i}@example.com`, 'wrong-password-123', {
          'cf-connecting-ip': `203.0.113.${i}`,
        });
      for (let i = 0; i < LOGIN_FAILURE_RULE.limit; i += 1) {
        expect((await attempt(i)).status).toBe(401);
      }
      expect((await attempt(99)).status).toBe(429);
    });

    it('caps failed logins globally so forged x-forwarded-for values cannot spray passwords', async () => {
      let lastStatus = 0;
      for (let i = 0; i <= LOGIN_GLOBAL_FAILURE_RULE.limit; i += 1) {
        const res = await login(`user${i}@example.com`, 'wrong-password-123', {
          'x-forwarded-for': `198.51.100.${i % 250}, 192.0.2.${i % 250}`,
        });
        lastStatus = res.status;
      }
      expect(lastStatus).toBe(429);
    }, 60_000);
  });

  it('does not apply the global cap behind a trusted proxy (no lockout of other clients)', async () => {
    process.env.TRUSTED_PROXY_IP_HEADER = 'cf-connecting-ip';
    await registerPost(
      jsonRequest(
        '/api/auth/register',
        { email: 'a@example.com', password: 'correct-horse-battery' },
        { 'cf-connecting-ip': '192.0.2.250' }
      )
    );
    for (let i = 0; i <= LOGIN_GLOBAL_FAILURE_RULE.limit; i += 1) {
      await login(`user${i}@example.com`, 'wrong-password-123', {
        'cf-connecting-ip': `198.51.100.${i % 250}`,
      });
    }
    const res = await login('a@example.com', 'correct-horse-battery', {
      'cf-connecting-ip': '192.0.2.1',
    });
    expect(res.status).toBe(200);
  }, 60_000);

  describe('first-account sync passphrase check', () => {
    it('is limited globally, across client addresses', async () => {
      process.env.SYNC_ACCESS_KEY = 'legacy-sync-passphrase';
      process.env.TRUSTED_PROXY_IP_HEADER = 'cf-connecting-ip';
      const attempt = (i: number, syncAccessKey: string) =>
        registerPost(
          jsonRequest(
            '/api/auth/register',
            { email: 'admin@example.com', password: 'correct-horse-battery', syncAccessKey },
            { 'cf-connecting-ip': `203.0.113.${i}` }
          )
        );
      for (let i = 0; i < FIRST_ACCOUNT_KEY_RULE.limit; i += 1) {
        expect((await attempt(i, `guess-${i}`)).status).toBe(403);
      }
      // Even the right key is refused until the window passes.
      expect((await attempt(200, 'legacy-sync-passphrase')).status).toBe(429);
    });
  });

  describe('bucket eviction', () => {
    it('never evicts a locked bucket when the map is flooded with new keys', () => {
      const victim = 'login:email:victim@example.com';
      for (let i = 0; i < LOGIN_FAILURE_RULE.limit; i += 1) recordAttempt(victim, LOGIN_FAILURE_RULE);
      expect(retryAfterSeconds(victim, LOGIN_FAILURE_RULE)).toBeGreaterThan(0);

      for (let i = 0; i < MAX_BUCKETS + 10; i += 1) {
        recordAttempt(`login:email:spray${i}@example.com`, LOGIN_FAILURE_RULE);
      }
      expect(retryAfterSeconds(victim, LOGIN_FAILURE_RULE)).toBeGreaterThan(0);
    });
  });
});
