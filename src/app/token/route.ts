import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { canonicalResource, corsPreflight, oauthErrorResponse, oauthJson } from '@/lib/mcp/oauth-http';
import {
  exchangeAuthCode,
  exchangeRefreshToken,
  OAuthError,
} from '@/lib/mcp/oauth-store';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const blocked = requireNotServerLocalOnly();
  if (blocked) return blocked;
  try {
    const form = new URLSearchParams(await request.text());
    const grantType = form.get('grant_type');
    const clientId = form.get('client_id') ?? '';
    const resource = canonicalResource(request);
    const requestedResource = form.get('resource');
    let tokens;
    if (grantType === 'authorization_code') {
      tokens = await exchangeAuthCode({
        code: form.get('code') ?? '',
        clientId,
        redirectUri: form.get('redirect_uri') ?? '',
        codeVerifier: form.get('code_verifier') ?? '',
        resource,
        requestedResource,
      });
    } else if (grantType === 'refresh_token') {
      tokens = await exchangeRefreshToken({
        refreshToken: form.get('refresh_token') ?? '',
        clientId,
        resource,
        requestedResource,
      });
    } else {
      throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type');
    }
    return oauthJson({
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
    });
  } catch (err: unknown) {
    return oauthErrorResponse(err);
  }
}

export const OPTIONS = corsPreflight;
