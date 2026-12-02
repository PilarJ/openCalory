import { deleteSession } from '@/lib/auth/accounts';
import { jsonResponse } from '@/lib/auth/account-route-helpers';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';
import { clearSessionCookie, readSessionToken } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!hasValidRequestOrigin(request)) {
    return jsonResponse({ ok: false, error: 'Invalid origin' }, 403);
  }
  const token = readSessionToken(request);
  if (token) await deleteSession(token);
  const response = jsonResponse({ ok: true });
  clearSessionCookie(response, request);
  return response;
}
