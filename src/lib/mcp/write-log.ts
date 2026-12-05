import crypto from 'node:crypto';
import { ensureServerSchema, getLibsqlClient } from '@/lib/db/server-db';

export interface McpPrincipal {
  userId: string;
  /** Human-readable client, e.g. the OAuth client name or "API token: <label>". */
  client: string;
}

/** Records who changed what through MCP (kept in `mcp_write_log`). */
export async function logMcpWrite(
  principal: McpPrincipal,
  tool: string,
  detail: Record<string, unknown>
): Promise<void> {
  await ensureServerSchema();
  const at = Date.now();
  await getLibsqlClient().execute({
    sql: 'INSERT INTO mcp_write_log (id, user_id, at, client, tool, detail) VALUES (?, ?, ?, ?, ?, ?)',
    args: [crypto.randomUUID(), principal.userId, at, principal.client, tool, JSON.stringify(detail)],
  });
  console.info(
    `[mcp] write user=${principal.userId} client=${JSON.stringify(principal.client)} tool=${tool} at=${new Date(at).toISOString()}`
  );
}
