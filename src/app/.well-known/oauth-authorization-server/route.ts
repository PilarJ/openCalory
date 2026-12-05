import { corsPreflight, issuerOf, oauthJson } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  const issuer = issuerOf(request);
  return oauthJson({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  });
}

export const OPTIONS = corsPreflight;
