import { corsPreflight, issuerOf, oauthJson } from '@/lib/mcp/oauth-http';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  const issuer = issuerOf(request);
  return oauthJson({
    resource: `${issuer}/api/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
  });
}

export const OPTIONS = corsPreflight;
