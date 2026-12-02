import { NextResponse } from 'next/server';
import { LEGACY_OWNER_ID } from '@/lib/db/server-db';
import {
  getSessionUser,
  hasAccounts,
  SESSION_MAX_AGE_SECONDS,
  verifyApiToken,
  type AccountUser,
  type ApiTokenScope,
} from './accounts';
import { shouldUseSecureCookie } from './request-origin';
import { requireShortcutAuth } from './shortcut-auth';
import {
  extractBearerToken,
  extractCookieValue,
  isSyncRequestAuthenticated,
  NO_STORE_HEADERS,
} from './sync-auth';

export const ACCOUNT_SESSION_COOKIE = 'opencalory_session';

export type OwnerResolution =
  | { ok: true; ownerId: string; user: AccountUser | null }
  | { ok: false; response: NextResponse };

function unauthorized(accountsEnabled: boolean): OwnerResolution {
  // Single-user installs keep the exact pre-accounts response body.
  const body = accountsEnabled
    ? { ok: false, error: 'Unauthorized', authRequired: true, accountsEnabled: true }
    : { ok: false, error: 'Unauthorized', authRequired: true };
  return {
    ok: false,
    response: NextResponse.json(
      body,
      { status: 401, headers: NO_STORE_HEADERS }
    ),
  };
}

export function readSessionToken(request?: Request): string | null {
  return extractCookieValue(request?.headers.get('cookie') ?? null, ACCOUNT_SESSION_COOKIE);
}

export async function getRequestUser(request?: Request): Promise<AccountUser | null> {
  const token = readSessionToken(request);
  return token ? getSessionUser(token) : null;
}

/**
 * Resolves whose data a browser request may touch.
 * - Accounts exist: only a valid account session counts; the owner is that user.
 *   SYNC_ACCESS_KEY no longer grants access because it cannot identify a user.
 * - No accounts (single-user install): behaves as before (SYNC_ACCESS_KEY
 *   session/bearer, or open when the key is not set); owner is LEGACY_OWNER_ID.
 */
export async function resolveRequestOwner(request?: Request): Promise<OwnerResolution> {
  if (await hasAccounts()) {
    const user = await getRequestUser(request);
    return user ? { ok: true, ownerId: user.id, user } : unauthorized(true);
  }
  return isSyncRequestAuthenticated(request)
    ? { ok: true, ownerId: LEGACY_OWNER_ID, user: null }
    : unauthorized(false);
}

/** Like resolveRequestOwner, but requires a signed-in account (no legacy mode). */
export async function requireAccountUser(
  request?: Request
): Promise<{ ok: true; user: AccountUser } | { ok: false; response: NextResponse }> {
  const user = await getRequestUser(request);
  if (user) return { ok: true, user };
  return {
    ok: false,
    response: NextResponse.json(
      { ok: false, error: 'Unauthorized', authRequired: true },
      { status: 401, headers: NO_STORE_HEADERS }
    ),
  };
}

/**
 * Apple Health shortcut endpoints: per-user API tokens once accounts exist,
 * the single SHORTCUT_API_KEY otherwise.
 */
export async function resolveTokenOwner(
  request: Request,
  scope: ApiTokenScope
): Promise<OwnerResolution> {
  if (await hasAccounts()) {
    const token = extractBearerToken(request.headers.get('authorization'));
    const user = token ? await verifyApiToken(token, scope) : null;
    if (!user) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'Unauthorized' },
          { status: 401, headers: NO_STORE_HEADERS }
        ),
      };
    }
    return { ok: true, ownerId: user.id, user };
  }
  const legacy = requireShortcutAuth(request);
  if ('response' in legacy) return { ok: false, response: legacy.response };
  return { ok: true, ownerId: LEGACY_OWNER_ID, user: null };
}

export function setSessionCookie(
  response: NextResponse,
  request: Request,
  token: string
): void {
  response.cookies.set(ACCOUNT_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
    secure: shouldUseSecureCookie(request),
  });
}

export function clearSessionCookie(response: NextResponse, request?: Request): void {
  response.cookies.set(ACCOUNT_SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
    secure: shouldUseSecureCookie(request),
  });
}

/** For routes that only need "is this request allowed" (e.g. AI proxies). */
export async function requireRequestAuth(request?: Request): Promise<NextResponse | null> {
  const owner = await resolveRequestOwner(request);
  return owner.ok ? null : owner.response;
}
