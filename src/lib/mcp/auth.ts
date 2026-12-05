import { hasAccounts, verifyApiToken } from '@/lib/auth/accounts';
import { extractBearerToken } from '@/lib/auth/sync-auth';
import { canonicalResource } from './oauth-http';
import { verifyOAuthAccessToken } from './oauth-store';
import type { McpPrincipal } from './write-log';

/** Resolves an MCP request to a user: OAuth access token or personal `mcp` API token. */
export async function resolveMcpPrincipal(request: Request): Promise<McpPrincipal | null> {
  if (!(await hasAccounts())) return null;
  const token = extractBearerToken(request.headers.get('authorization'));
  if (!token) return null;

  const oauth = await verifyOAuthAccessToken(token, canonicalResource(request));
  if (oauth) return { userId: oauth.user.id, client: `oauth: ${oauth.clientName}` };

  const user = await verifyApiToken(token, 'mcp');
  if (!user) return null;
  const agent = (request.headers.get('user-agent') ?? 'unknown').slice(0, 80);
  return { userId: user.id, client: `api-token: ${agent}` };
}
