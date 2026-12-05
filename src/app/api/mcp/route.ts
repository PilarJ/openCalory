import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { resolveMcpPrincipal } from '@/lib/mcp/auth';
import { resourceMetadataUrl } from '@/lib/mcp/oauth-http';
import { createMcpServer } from '@/lib/mcp/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** MCP over Streamable HTTP, stateless: one server + transport per request. */
async function handle(request: Request): Promise<Response> {
  const blocked = requireNotServerLocalOnly();
  if (blocked) return blocked;
  const principal = await resolveMcpPrincipal(request);
  if (!principal) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401,
      headers: {
        ...NO_STORE_HEADERS,
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl(request)}"`,
      },
    });
  }
  const server = createMcpServer(principal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    // JSON responses are fully buffered, so the server can be released now.
    void server.close();
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
