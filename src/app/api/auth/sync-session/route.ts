import { NextResponse } from 'next/server';
import {
  NO_STORE_HEADERS,
  SYNC_SESSION_COOKIE,
  SYNC_SESSION_MAX_AGE_SECONDS,
  createSyncSessionToken,
  isSyncAuthConfigured,
  isSyncRequestAuthenticated,
  verifyPassphrase,
} from '@/lib/auth/sync-auth';
import {
  hasValidRequestOrigin,
  shouldUseSecureCookie,
} from '@/lib/auth/request-origin';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';
import { hasAccounts } from '@/lib/auth/accounts';
import { getRequestUser } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

function invalidOriginResponse() {
  return NextResponse.json(
    { ok: false, error: 'Invalid origin' },
    { status: 403, headers: NO_STORE_HEADERS }
  );
}

export async function GET(request?: Request) {
  return runDiagnosedRoute('auth_session', () => handleGet(request), {
    signal: request?.signal,
  });
}

async function handleGet(request?: Request) {
  if (await hasAccounts()) {
    const user = await getRequestUser(request);
    return NextResponse.json(
      { authRequired: true, authenticated: Boolean(user), accountsEnabled: true, user },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }

  // Single-user mode: unchanged response (no accountsEnabled field).
  const authRequired = isSyncAuthConfigured();
  const authenticated = isSyncRequestAuthenticated(request);

  return NextResponse.json(
    { authRequired, authenticated },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function POST(request: Request) {
  return runDiagnosedRoute('auth_session', () => handlePost(request), {
    signal: request.signal,
  });
}

async function handlePost(request: Request) {
  if (!hasValidRequestOrigin(request)) {
    return invalidOriginResponse();
  }

  if (!isSyncAuthConfigured()) {
    return NextResponse.json(
      { ok: true, authRequired: false, authenticated: true },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Invalid JSON request body' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { ok: false, error: 'Request body must be a JSON object' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const { passphrase } = body as { passphrase?: unknown };
  if (typeof passphrase !== 'string' || !verifyPassphrase(passphrase)) {
    return NextResponse.json(
      {
        ok: false,
        error: 'Invalid passphrase',
        authRequired: true,
        authenticated: false,
      },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const token = createSyncSessionToken();
  const response = NextResponse.json(
    { ok: true, authRequired: true, authenticated: true },
    { status: 200, headers: NO_STORE_HEADERS }
  );
  response.cookies.set(SYNC_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SYNC_SESSION_MAX_AGE_SECONDS,
    secure: shouldUseSecureCookie(request),
  });
  return response;
}

export async function DELETE(request?: Request) {
  return runDiagnosedRoute('auth_session', () => handleDelete(request), {
    signal: request?.signal,
  });
}

async function handleDelete(request?: Request) {
  if (!hasValidRequestOrigin(request)) {
    return invalidOriginResponse();
  }

  const authRequired = isSyncAuthConfigured();
  const response = NextResponse.json(
    { ok: true, authRequired, authenticated: !authRequired },
    { status: 200, headers: NO_STORE_HEADERS }
  );
  response.cookies.set(SYNC_SESSION_COOKIE, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
    expires: new Date(0),
    secure: shouldUseSecureCookie(request),
  });
  return response;
}
