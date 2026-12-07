import { z } from 'zod';
import { deleteUser, listUsers, setUserBlocked, type AccountUser } from '@/lib/auth/accounts';
import {
  accountErrorResponse,
  jsonResponse,
  readJsonObject,
} from '@/lib/auth/account-route-helpers';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';
import { requireAccountUser } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

const BlockSchema = z.object({ id: z.string().min(1), blocked: z.boolean() });

type AdminCheck = { ok: true; admin: AccountUser } | { ok: false; response: Response };

async function requireAdmin(request: Request, mutating: boolean): Promise<AdminCheck> {
  if (mutating && !hasValidRequestOrigin(request)) {
    return { ok: false, response: jsonResponse({ ok: false, error: 'Invalid origin' }, 403) };
  }
  const auth = await requireAccountUser(request);
  if (!auth.ok) return auth;
  if (auth.user.role !== 'admin') {
    return { ok: false, response: jsonResponse({ ok: false, error: 'Forbidden' }, 403) };
  }
  return { ok: true, admin: auth.user };
}

export async function GET(request: Request) {
  const check = await requireAdmin(request, false);
  if (!check.ok) return check.response;
  return jsonResponse({ ok: true, users: await listUsers() });
}

export async function PATCH(request: Request) {
  const check = await requireAdmin(request, true);
  if (!check.ok) return check.response;
  try {
    const input = BlockSchema.parse((await readJsonObject(request)) ?? {});
    await setUserBlocked(check.admin, input.id, input.blocked);
    console.info(`[admin] ${check.admin.id} set blocked=${input.blocked} for ${input.id}`);
    return jsonResponse({ ok: true });
  } catch (err: unknown) {
    return accountErrorResponse(err, 'block user');
  }
}

export async function DELETE(request: Request) {
  const check = await requireAdmin(request, true);
  if (!check.ok) return check.response;
  try {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    await deleteUser(check.admin, id);
    console.info(`[admin] ${check.admin.id} deleted user ${id}`);
    return jsonResponse({ ok: true });
  } catch (err: unknown) {
    return accountErrorResponse(err, 'delete user');
  }
}
