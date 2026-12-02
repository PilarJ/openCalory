import { z } from 'zod';
import { createApiToken, listApiTokens, revokeApiToken } from '@/lib/auth/accounts';
import {
  accountErrorResponse,
  jsonResponse,
  readJsonObject,
} from '@/lib/auth/account-route-helpers';
import { hasValidRequestOrigin } from '@/lib/auth/request-origin';
import { requireAccountUser } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

const CreateTokenSchema = z.object({
  scope: z.enum(['shortcut', 'mcp']),
  label: z.string().max(80).optional().default(''),
});

export async function GET(request: Request) {
  const auth = await requireAccountUser(request);
  if (!auth.ok) return auth.response;
  return jsonResponse({ ok: true, tokens: await listApiTokens(auth.user.id) });
}

/** Creates a personal API token; the plaintext is only in this response. */
export async function POST(request: Request) {
  if (!hasValidRequestOrigin(request)) {
    return jsonResponse({ ok: false, error: 'Invalid origin' }, 403);
  }
  const auth = await requireAccountUser(request);
  if (!auth.ok) return auth.response;
  try {
    const input = CreateTokenSchema.parse((await readJsonObject(request)) ?? {});
    const { token, info } = await createApiToken(auth.user.id, input.scope, input.label);
    return jsonResponse({ ok: true, token, info }, 201);
  } catch (err: unknown) {
    return accountErrorResponse(err, 'create token');
  }
}

export async function DELETE(request: Request) {
  if (!hasValidRequestOrigin(request)) {
    return jsonResponse({ ok: false, error: 'Invalid origin' }, 403);
  }
  const auth = await requireAccountUser(request);
  if (!auth.ok) return auth.response;
  const id = new URL(request.url).searchParams.get('id') ?? '';
  const revoked = id ? await revokeApiToken(auth.user.id, id) : false;
  return revoked
    ? jsonResponse({ ok: true })
    : jsonResponse({ ok: false, error: 'Token not found' }, 404);
}
