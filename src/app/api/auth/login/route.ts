import { createSession, verifyCredentials } from '@/lib/auth/accounts';
import {
  accountErrorResponse,
  jsonResponse,
  readJsonObject,
} from '@/lib/auth/account-route-helpers';
import {
  clearAttempts,
  clientAddress,
  LOGIN_FAILURE_RULE,
  recordAttempt,
  retryAfterSeconds,
} from '@/lib/auth/rate-limit';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';
import { setSessionCookie } from '@/lib/auth/session';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;
  if (!hasValidRequestOrigin(request)) {
    return jsonResponse({ ok: false, error: 'Invalid origin' }, 403);
  }

  const body = await readJsonObject(request);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!email || !password) {
    return jsonResponse({ ok: false, error: 'E-mail and password are required' }, 400);
  }

  // Failures are limited per address and per account, so rotating either one
  // alone does not lift the limit.
  const keys = [`login:ip:${clientAddress(request)}`, `login:email:${email}`];
  const retryAfter = Math.max(...keys.map((k) => retryAfterSeconds(k, LOGIN_FAILURE_RULE)));
  if (retryAfter > 0) {
    return jsonResponse({ ok: false, error: 'Too many failed attempts, try again later' }, 429, {
      'Retry-After': String(retryAfter),
    });
  }

  try {
    const user = await verifyCredentials(email, password);
    if (!user) {
      for (const key of keys) recordAttempt(key, LOGIN_FAILURE_RULE);
      return jsonResponse({ ok: false, error: 'Invalid e-mail or password' }, 401);
    }
    clearAttempts(`login:email:${email}`);
    const token = await createSession(user.id);
    const response = jsonResponse({ ok: true, user });
    setSessionCookie(response, request, token);
    return response;
  } catch (err: unknown) {
    return accountErrorResponse(err, 'login');
  }
}
