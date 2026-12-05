import crypto from 'node:crypto';
import { z } from 'zod';
import { ensureServerSchema, getLibsqlClient } from '@/lib/db/server-db';
import { getUserById, type AccountUser } from '@/lib/auth/accounts';

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_MS = 30 * 86_400_000;
const AUTH_CODE_TTL_MS = 10 * 60_000;
const MAX_CLIENTS = 1000;
const UNUSED_CLIENT_TTL_MS = 24 * 3_600_000;

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function randomToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

function isAllowedRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  // Loopback redirects for native clients (MCP Inspector, Claude Code).
  return (
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  );
}

export const RegistrationSchema = z.object({
  client_name: z.string().trim().max(100).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
});

/** RFC 7591 dynamic client registration (public clients only, PKCE required). */
export async function registerClient(input: unknown): Promise<OAuthClient> {
  const parsed = RegistrationSchema.safeParse(input);
  if (!parsed.success || !parsed.data.redirect_uris.every(isAllowedRedirectUri)) {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https or loopback URLs');
  }
  await ensureServerSchema();
  const client = getLibsqlClient();
  // Expired grants must not keep a registration alive; then registrations without any
  // live grant would otherwise fill the cap permanently.
  const now = Date.now();
  await client.batch(
    [
      { sql: 'DELETE FROM oauth_codes WHERE expires_at < ?', args: [now] },
      { sql: 'DELETE FROM oauth_tokens WHERE expires_at < ?', args: [now] },
    ],
    'write'
  );
  await client.execute({
    sql: `DELETE FROM oauth_clients WHERE created_at < ?
          AND client_id NOT IN (SELECT client_id FROM oauth_tokens)
          AND client_id NOT IN (SELECT client_id FROM oauth_codes)`,
    args: [now - UNUSED_CLIENT_TTL_MS],
  });
  const count = await client.execute('SELECT COUNT(*) AS n FROM oauth_clients');
  if (Number((count.rows[0] as Record<string, unknown>).n) >= MAX_CLIENTS) {
    throw new OAuthError('temporarily_unavailable', 'Too many registered clients', 429);
  }
  const registered: OAuthClient = {
    clientId: crypto.randomUUID(),
    clientName: parsed.data.client_name || 'MCP client',
    redirectUris: parsed.data.redirect_uris,
  };
  await client.execute({
    sql: `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at)
          VALUES (?, ?, ?, ?)`,
    args: [
      registered.clientId,
      registered.clientName,
      JSON.stringify(registered.redirectUris),
      Date.now(),
    ],
  });
  return registered;
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?',
    args: [clientId],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    clientId: String(row.client_id),
    clientName: String(row.client_name),
    redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
  };
}

/** A client may only ask for the canonical resource (RFC 8707); anything else is rejected. */
export function assertRequestedResource(requested: string | null, canonical: string): void {
  if (requested && requested.replace(/\/$/, '') !== canonical) {
    throw new OAuthError('invalid_target', 'Unknown resource; use the MCP endpoint URL');
  }
}

export async function createAuthCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
}): Promise<string> {
  await ensureServerSchema();
  const code = randomToken('occ_');
  await getLibsqlClient().execute({
    sql: `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      sha256(code),
      input.clientId,
      input.userId,
      input.redirectUri,
      input.codeChallenge,
      input.resource,
      Date.now() + AUTH_CODE_TTL_MS,
    ],
  });
  return code;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

async function issueTokens(
  clientId: string,
  userId: string,
  resource: string
): Promise<IssuedTokens> {
  const accessToken = randomToken('oca_');
  const refreshToken = randomToken('ocr_');
  const now = Date.now();
  await getLibsqlClient().batch(
    [
      {
        sql: `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, resource, expires_at, created_at)
              VALUES (?, 'access', ?, ?, ?, ?, ?)`,
        args: [sha256(accessToken), clientId, userId, resource, now + ACCESS_TOKEN_TTL_SECONDS * 1000, now],
      },
      {
        sql: `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, resource, expires_at, created_at)
              VALUES (?, 'refresh', ?, ?, ?, ?, ?)`,
        args: [sha256(refreshToken), clientId, userId, resource, now + REFRESH_TOKEN_TTL_MS, now],
      },
    ],
    'write'
  );
  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Exchanges a single-use authorization code (PKCE S256) for tokens. */
export async function exchangeAuthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  /** Canonical resource of this server, and the `resource` the client sent (if any). */
  resource: string;
  requestedResource: string | null;
}): Promise<IssuedTokens> {
  assertRequestedResource(input.requestedResource, input.resource);
  await ensureServerSchema();
  const client = getLibsqlClient();
  const codeHash = sha256(input.code);
  // DELETE ... RETURNING makes the code single-use even under concurrent requests.
  const res = await client.execute({
    sql: 'DELETE FROM oauth_codes WHERE code_hash = ? RETURNING client_id, user_id, redirect_uri, code_challenge, resource, expires_at',
    args: [codeHash],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (
    !row ||
    Number(row.expires_at) < Date.now() ||
    row.client_id !== input.clientId ||
    row.redirect_uri !== input.redirectUri ||
    row.resource !== input.resource ||
    !pkceMatches(input.codeVerifier, String(row.code_challenge))
  ) {
    throw new OAuthError('invalid_grant', 'Invalid or expired authorization code');
  }
  const user = await getUserById(String(row.user_id));
  if (!user || user.blocked) throw new OAuthError('invalid_grant', 'Account unavailable');
  return issueTokens(input.clientId, user.id, input.resource);
}

/** Rotates a refresh token: the old one is consumed, a new pair is returned. */
export async function exchangeRefreshToken(input: {
  refreshToken: string;
  clientId: string;
  resource: string;
  requestedResource: string | null;
}): Promise<IssuedTokens> {
  assertRequestedResource(input.requestedResource, input.resource);
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'
          RETURNING client_id, user_id, resource, expires_at`,
    args: [sha256(input.refreshToken)],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (
    !row ||
    Number(row.expires_at) < Date.now() ||
    row.client_id !== input.clientId ||
    row.resource !== input.resource
  ) {
    throw new OAuthError('invalid_grant', 'Invalid or expired refresh token');
  }
  const user = await getUserById(String(row.user_id));
  if (!user || user.blocked) throw new OAuthError('invalid_grant', 'Account unavailable');
  return issueTokens(input.clientId, user.id, input.resource);
}

/** Accepts only tokens issued for `resource` (this server's canonical MCP URL). */
export async function verifyOAuthAccessToken(
  token: string,
  resource: string
): Promise<{ user: AccountUser; clientName: string } | null> {
  if (!token.startsWith('oca_')) return null;
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `SELECT t.user_id, t.resource, t.expires_at, c.client_name
          FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id
          WHERE t.token_hash = ? AND t.kind = 'access'`,
    args: [sha256(token)],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row || Number(row.expires_at) < Date.now() || row.resource !== resource) return null;
  const user = await getUserById(String(row.user_id));
  if (!user || user.blocked) return null;
  return { user, clientName: String(row.client_name ?? 'OAuth client') };
}
