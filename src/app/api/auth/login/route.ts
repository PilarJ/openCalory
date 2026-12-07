import { createSession, verifyCredentials } from '@/lib/auth/accounts';
import {
  accountErrorResponse,
  jsonResponse,
  readJsonObject,
} from '@/lib/auth/account-route-helpers';
import {
  clearAttempts,
  clientAddress,
  isClientAddressTrusted,
  type LimitedKey,
  LOGIN_FAILURE_RULE,
  LOGIN_GLOBAL_FAILURE_RULE,
  releaseAttempt,
  reserveAttempts,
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
  // alone does not lift the limit. Without a trusted proxy the address can be
  // forged, so a global cap backs it up (behind a trusted proxy that cap would
  // only let one client lock everyone out). The attempt is counted before the
  // password check and given back on success.
  const ipKey = `login:ip:${clientAddress(request)}`;
  const emailKey = `login:email:${email}`;
  const globalKey = 'login:global';
  const limitedKeys: LimitedKey[] = [
    { key: ipKey, rule: LOGIN_FAILURE_RULE },
    { key: emailKey, rule: LOGIN_FAILURE_RULE },
  ];
  if (!isClientAddressTrusted()) limitedKeys.push({ key: globalKey, rule: LOGIN_GLOBAL_FAILURE_RULE });
  const retryAfter = reserveAttempts(limitedKeys);
  if (retryAfter > 0) {
    return jsonResponse({ ok: false, error: 'Too many failed attempts, try again later' }, 429, {
      'Retry-After': String(retryAfter),
    });
  }

  try {
    const user = await verifyCredentials(email, password);
    if (!user) {
      return jsonResponse({ ok: false, error: 'Invalid e-mail or password' }, 401);
    }
    clearAttempts(emailKey);
    releaseAttempt(ipKey);
    releaseAttempt(globalKey);
    const token = await createSession(user.id);
    const response = jsonResponse({ ok: true, user });
    setSessionCookie(response, request, token);
    return response;
  } catch (err: unknown) {
    return accountErrorResponse(err, 'login');
  }
}
