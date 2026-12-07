import {
  CredentialsSchema,
  createSession,
  hasAccounts,
  registerUser,
} from '@/lib/auth/accounts';
import {
  accountErrorResponse,
  jsonResponse,
  readJsonObject,
} from '@/lib/auth/account-route-helpers';
import {
  clientAddress,
  FIRST_ACCOUNT_KEY_RULE,
  recordAttempt,
  REGISTER_RULE,
  releaseAttempt,
  reserveAttempts,
  retryAfterSeconds,
} from '@/lib/auth/rate-limit';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';
import { setSessionCookie } from '@/lib/auth/session';
import {
  isSyncAuthConfigured,
  isSyncRequestAuthenticated,
  verifyPassphrase,
} from '@/lib/auth/sync-auth';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';

export const dynamic = 'force-dynamic';

const FIRST_ACCOUNT_KEY_LIMIT = 'register:first-account-key:global';

export async function POST(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;
  if (!hasValidRequestOrigin(request)) {
    return jsonResponse({ ok: false, error: 'Invalid origin' }, 403);
  }

  const limitKey = `register:${clientAddress(request)}`;
  const retryAfter = retryAfterSeconds(limitKey, REGISTER_RULE);
  if (retryAfter > 0) {
    return jsonResponse({ ok: false, error: 'Too many attempts, try again later' }, 429, {
      'Retry-After': String(retryAfter),
    });
  }
  recordAttempt(limitKey, REGISTER_RULE);

  const body = await readJsonObject(request);
  if (!body) return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400);

  try {
    const credentials = CredentialsSchema.parse(body);

    // The first account takes over the existing single-user data. When that
    // data is protected by SYNC_ACCESS_KEY, only its holder may claim it.
    // Guesses are counted globally (addresses may be forged) and before the check.
    if (!(await hasAccounts()) && isSyncAuthConfigured()) {
      const keyRetryAfter = reserveAttempts([{ key: FIRST_ACCOUNT_KEY_LIMIT, rule: FIRST_ACCOUNT_KEY_RULE }]);
      if (keyRetryAfter > 0) {
        return jsonResponse({ ok: false, error: 'Too many attempts, try again later' }, 429, {
          'Retry-After': String(keyRetryAfter),
        });
      }
      const key = typeof body.syncAccessKey === 'string' ? body.syncAccessKey : '';
      if (verifyPassphrase(key) || isSyncRequestAuthenticated(request)) {
        releaseAttempt(FIRST_ACCOUNT_KEY_LIMIT);
      } else {
        return jsonResponse(
          { ok: false, error: 'The sync passphrase is required to create the first account', syncKeyRequired: true },
          403
        );
      }
    }

    const user = await registerUser(credentials);
    const token = await createSession(user.id);
    const response = jsonResponse({ ok: true, user }, 201);
    setSessionCookie(response, request, token);
    return response;
  } catch (err: unknown) {
    return accountErrorResponse(err, 'register');
  }
}
