import crypto from 'node:crypto';
import type { InStatement } from '@libsql/client';

export interface McpPrincipal {
  userId: string;
  /** Human-readable client, e.g. the OAuth client name or "API token: <label>". */
  client: string;
}

/** Audit row for `mcp_write_log`; run it in the same transaction as the diary change. */
export function mcpWriteStatement(
  principal: McpPrincipal,
  tool: string,
  detail: Record<string, unknown>
): InStatement {
  return {
    sql: 'INSERT INTO mcp_write_log (id, user_id, at, client, tool, detail) VALUES (?, ?, ?, ?, ?, ?)',
    args: [crypto.randomUUID(), principal.userId, Date.now(), principal.client, tool, JSON.stringify(detail)],
  };
}

/** Server log line, emitted only after the write and its audit row committed. */
export function announceMcpWrite(principal: McpPrincipal, tool: string): void {
  console.info(
    `[mcp] write user=${principal.userId} client=${JSON.stringify(principal.client)} tool=${tool} at=${new Date().toISOString()}`
  );
}
