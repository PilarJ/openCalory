import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import {
  claimLegacyData,
  deleteOwnerData,
  ensureServerSchema,
  getLibsqlClient,
} from '@/lib/db/server-db';

export type UserRole = 'admin' | 'user';
export type ApiTokenScope = 'shortcut' | 'mcp';

export interface AccountUser {
  id: string;
  email: string;
  role: UserRole;
  blocked: boolean;
  createdAt: number;
}

export interface ApiTokenInfo {
  id: string;
  scope: ApiTokenScope;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export const SESSION_MAX_AGE_SECONDS = 2_592_000; // 30 days
const BCRYPT_COST = 12;
/** bcrypt only hashes the first 72 bytes; longer passwords are rejected. */
const MAX_PASSWORD_BYTES = 72;
export const MIN_PASSWORD_LENGTH = 10;

// Used to equalize timing when the e-mail does not exist.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('opencalory-dummy-password', BCRYPT_COST);

export const CredentialsSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email()),
  password: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Password must have at least ${MIN_PASSWORD_LENGTH} characters`)
    .refine(
      (value) => Buffer.byteLength(value, 'utf8') <= MAX_PASSWORD_BYTES,
      `Password must be at most ${MAX_PASSWORD_BYTES} bytes`
    ),
});

export type Credentials = z.infer<typeof CredentialsSchema>;

export class AccountError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = 'AccountError';
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function rowToUser(row: Record<string, unknown>): AccountUser {
  return {
    id: String(row.id),
    email: String(row.email),
    role: row.role === 'admin' ? 'admin' : 'user',
    blocked: Number(row.blocked) === 1,
    createdAt: Number(row.created_at),
  };
}

export async function hasAccounts(): Promise<boolean> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute(
    'SELECT EXISTS(SELECT 1 FROM users) AS has_users'
  );
  return Number((res.rows[0] as Record<string, unknown>)?.has_users) === 1;
}

/**
 * Creates an account. The first account becomes admin and receives the data
 * stored in single-user mode. The role is decided inside the INSERT so two
 * concurrent first registrations cannot both become admin.
 */
export async function registerUser(credentials: Credentials): Promise<AccountUser> {
  await ensureServerSchema();
  const client = getLibsqlClient();
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(credentials.password, BCRYPT_COST);
  const now = Date.now();

  try {
    await client.execute({
      sql: `INSERT INTO users (id, email, password_hash, role, blocked, created_at)
            SELECT ?, ?, ?, CASE WHEN EXISTS(SELECT 1 FROM users) THEN 'user' ELSE 'admin' END, 0, ?`,
      args: [id, credentials.email, passwordHash, now],
    });
  } catch (err: unknown) {
    if (err instanceof Error && /UNIQUE/i.test(err.message)) {
      throw new AccountError('An account with this e-mail already exists', 409);
    }
    throw err;
  }

  const user = await getUserById(id);
  if (!user) throw new Error('Registered user not found');
  if (user.role === 'admin') {
    await claimLegacyData(user.id);
  }
  return user;
}

export async function getUserById(id: string): Promise<AccountUser | null> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'SELECT id, email, role, blocked, created_at FROM users WHERE id = ?',
    args: [id],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? rowToUser(row) : null;
}

/** Returns the user for valid credentials of a non-blocked account, else null. */
export async function verifyCredentials(
  email: string,
  password: string
): Promise<AccountUser | null> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'SELECT id, email, role, blocked, created_at, password_hash FROM users WHERE email = ?',
    args: [email.trim().toLowerCase()],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  const hash = row && typeof row.password_hash === 'string' ? row.password_hash : DUMMY_PASSWORD_HASH;
  const matches = await bcrypt.compare(password, hash);
  if (!row || !matches) return null;
  const user = rowToUser(row);
  return user.blocked ? null : user;
}

export async function createSession(userId: string): Promise<string> {
  await ensureServerSchema();
  const token = randomToken();
  const now = Date.now();
  await getLibsqlClient().execute({
    sql: 'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    args: [sha256(token), userId, now + SESSION_MAX_AGE_SECONDS * 1000, now],
  });
  return token;
}

export async function getSessionUser(token: string): Promise<AccountUser | null> {
  if (!token) return null;
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `SELECT u.id, u.email, u.role, u.blocked, u.created_at
          FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ? AND s.expires_at > ? AND u.blocked = 0`,
    args: [sha256(token), Date.now()],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? rowToUser(row) : null;
}

export async function deleteSession(token: string): Promise<void> {
  await ensureServerSchema();
  await getLibsqlClient().execute({
    sql: 'DELETE FROM sessions WHERE token_hash = ?',
    args: [sha256(token)],
  });
}

export async function listUsers(): Promise<AccountUser[]> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute(
    'SELECT id, email, role, blocked, created_at FROM users ORDER BY created_at ASC'
  );
  return (res.rows as Array<Record<string, unknown>>).map(rowToUser);
}

function assertNotSelf(admin: AccountUser, targetId: string): void {
  if (admin.id === targetId) {
    throw new AccountError('Admins cannot block or delete their own account', 400);
  }
}

export async function setUserBlocked(
  admin: AccountUser,
  targetId: string,
  blocked: boolean
): Promise<void> {
  assertNotSelf(admin, targetId);
  await ensureServerSchema();
  const client = getLibsqlClient();
  const res = await client.execute({
    sql: 'UPDATE users SET blocked = ? WHERE id = ?',
    args: [blocked ? 1 : 0, targetId],
  });
  if (res.rowsAffected === 0) throw new AccountError('User not found', 404);
  if (blocked) {
    await client.execute({ sql: 'DELETE FROM sessions WHERE user_id = ?', args: [targetId] });
  }
}

/** Deletes the account, its sessions, its tokens and all of its data. */
export async function deleteUser(admin: AccountUser, targetId: string): Promise<void> {
  assertNotSelf(admin, targetId);
  await ensureServerSchema();
  const client = getLibsqlClient();
  const res = await client.execute({ sql: 'DELETE FROM users WHERE id = ?', args: [targetId] });
  if (res.rowsAffected === 0) throw new AccountError('User not found', 404);
  await client.batch(
    [
      { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [targetId] },
      { sql: 'DELETE FROM api_tokens WHERE user_id = ?', args: [targetId] },
      { sql: 'DELETE FROM oauth_tokens WHERE user_id = ?', args: [targetId] },
      { sql: 'DELETE FROM oauth_codes WHERE user_id = ?', args: [targetId] },
      { sql: 'DELETE FROM mcp_write_log WHERE user_id = ?', args: [targetId] },
    ],
    'write'
  );
  await deleteOwnerData(targetId);
}

/** Creates a personal API token. The plaintext is returned once and never stored. */
export async function createApiToken(
  userId: string,
  scope: ApiTokenScope,
  label: string
): Promise<{ token: string; info: ApiTokenInfo }> {
  await ensureServerSchema();
  const token = `oc_${scope}_${randomToken()}`;
  const info: ApiTokenInfo = {
    id: crypto.randomUUID(),
    scope,
    label: label.trim().slice(0, 80) || scope,
    createdAt: Date.now(),
    lastUsedAt: null,
  };
  await getLibsqlClient().execute({
    sql: `INSERT INTO api_tokens (id, user_id, token_hash, scope, label, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [info.id, userId, sha256(token), scope, info.label, info.createdAt],
  });
  return { token, info };
}

export async function listApiTokens(userId: string): Promise<ApiTokenInfo[]> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: `SELECT id, scope, label, created_at, last_used_at FROM api_tokens
          WHERE user_id = ? ORDER BY created_at DESC`,
    args: [userId],
  });
  return (res.rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    scope: row.scope === 'mcp' ? 'mcp' : 'shortcut',
    label: String(row.label),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  }));
}

export async function revokeApiToken(userId: string, tokenId: string): Promise<boolean> {
  await ensureServerSchema();
  const res = await getLibsqlClient().execute({
    sql: 'DELETE FROM api_tokens WHERE user_id = ? AND id = ?',
    args: [userId, tokenId],
  });
  return res.rowsAffected > 0;
}

/** Resolves a personal API token of the given scope to its (non-blocked) owner. */
export async function verifyApiToken(
  token: string,
  scope: ApiTokenScope
): Promise<AccountUser | null> {
  if (!token.startsWith(`oc_${scope}_`)) return null;
  await ensureServerSchema();
  const client = getLibsqlClient();
  const hash = sha256(token);
  const res = await client.execute({
    sql: `SELECT u.id, u.email, u.role, u.blocked, u.created_at
          FROM api_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.token_hash = ? AND t.scope = ? AND u.blocked = 0`,
    args: [hash, scope],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  await client.execute({
    sql: 'UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?',
    args: [Date.now(), hash],
  });
  return rowToUser(row);
}
