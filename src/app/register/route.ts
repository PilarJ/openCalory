import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { clientAddress, isClientAddressTrusted, type LimitedKey, reserveAttempts } from '@/lib/auth/rate-limit';
import { corsPreflight, oauthErrorResponse, oauthJson } from '@/lib/mcp/oauth-http';
import { OAuthError, registerClient } from '@/lib/mcp/oauth-store';

export const dynamic = 'force-dynamic';

const REGISTER_RULE = { limit: 30, windowMs: 60 * 60_000 };
const REGISTER_GLOBAL_RULE = { limit: 200, windowMs: 60 * 60_000 };

/** RFC 7591 dynamic client registration for public (PKCE) clients. */
export async function POST(request: Request) {
  const blocked = requireNotServerLocalOnly();
  if (blocked) return blocked;
  // Without a trusted proxy the address can be forged, so a global cap backs it up.
  const keys: LimitedKey[] = [
    { key: `oauth:register:${clientAddress(request)}`, rule: REGISTER_RULE },
  ];
  if (!isClientAddressTrusted()) keys.push({ key: 'oauth:register:global', rule: REGISTER_GLOBAL_RULE });
  const retryAfter = reserveAttempts(keys);
  if (retryAfter > 0) {
    return oauthJson({ error: 'temporarily_unavailable' }, 429, {
      'Retry-After': String(retryAfter),
    });
  }
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new OAuthError('invalid_client_metadata', 'Body must be JSON');
    }
    const client = await registerClient(body);
    return oauthJson(
      {
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      201
    );
  } catch (err: unknown) {
    return oauthErrorResponse(err);
  }
}

export const OPTIONS = corsPreflight;
