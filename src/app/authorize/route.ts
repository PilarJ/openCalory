import { NextResponse } from 'next/server';
import { verifyCredentials } from '@/lib/auth/accounts';
import {
  clearAttempts,
  clientAddress,
  isClientAddressTrusted,
  type LimitedKey,
  LOGIN_FAILURE_RULE,
  LOGIN_GLOBAL_FAILURE_RULE,
  releaseAttempt,
  reserveAttempts,
} from '@/lib/auth/rate-limit';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { canonicalResource, escapeHtml } from '@/lib/mcp/oauth-http';
import { assertRequestedResource, createAuthCode, getClient, type OAuthClient } from '@/lib/mcp/oauth-store';

export const dynamic = 'force-dynamic';

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

const FORWARDED = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'scope', 'resource'] as const;

function page(body: string, status = 200): NextResponse {
  return new NextResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>openCalory</title><style>body{font-family:system-ui,sans-serif;max-width:24rem;margin:3rem auto;padding:0 1rem}label,input,button{display:block;width:100%;box-sizing:border-box;margin-top:.5rem}button{padding:.6rem}.err{color:#b00020}</style></head><body>${body}</body></html>`,
    { status, headers: PAGE_HEADERS }
  );
}

interface AuthParams {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  values: Record<string, string>;
}

/** Errors before the redirect target is trusted are shown, never redirected. */
async function validate(
  request: Request,
  source: URLSearchParams | FormData
): Promise<AuthParams | NextResponse> {
  const get = (name: string): string => {
    const value = source.get(name);
    return typeof value === 'string' ? value : '';
  };
  const client = await getClient(get('client_id'));
  const redirectUri = get('redirect_uri');
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return page('<h1>Invalid request</h1><p>Unknown client or redirect URI.</p>', 400);
  }
  const state = get('state') || null;
  const fail = (error: string) => {
    const url = new URL(redirectUri);
    url.searchParams.set('error', error);
    if (state) url.searchParams.set('state', state);
    return NextResponse.redirect(url, 302);
  };
  if (get('response_type') !== 'code') return fail('unsupported_response_type');
  const codeChallenge = get('code_challenge');
  if (get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail('invalid_request');
  }
  try {
    assertRequestedResource(get('resource') || null, canonicalResource(request));
  } catch {
    return fail('invalid_target');
  }
  const values: Record<string, string> = {};
  for (const name of FORWARDED) values[name] = get(name);
  values.response_type = 'code';
  values.code_challenge_method = 'S256';
  return { client, redirectUri, state, codeChallenge, values };
}

function form(params: AuthParams, error?: string): NextResponse {
  const hidden = Object.entries(params.values)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('');
  return page(
    `<h1>Connect to openCalory</h1>
<p><strong>${escapeHtml(params.client.clientName)}</strong> (unverified app, self-registered) wants to read and write your food diary.</p>
<p>After you allow, you are sent to <strong>${escapeHtml(new URL(params.redirectUri).host)}</strong>. Only continue if you started this connection yourself.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/authorize">${hidden}
<label>E-mail<input name="email" type="email" autocomplete="username" required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">Sign in and allow</button></form>`,
    error ? 401 : 200
  );
}

export async function GET(request: Request) {
  const blocked = requireNotServerLocalOnly();
  if (blocked) return blocked;
  const params = await validate(request, new URL(request.url).searchParams);
  return params instanceof NextResponse ? params : form(params);
}

export async function POST(request: Request) {
  const blocked = requireNotServerLocalOnly();
  if (blocked) return blocked;
  const data = await request.formData();
  const params = await validate(request, data);
  if (params instanceof NextResponse) return params;

  const email = String(data.get('email') ?? '').trim().toLowerCase();
  const password = String(data.get('password') ?? '');
  // Same failure limits as /api/auth/login.
  const ipKey = `login:ip:${clientAddress(request)}`;
  const emailKey = `login:email:${email}`;
  const globalKey = 'login:global';
  const keys: LimitedKey[] = [
    { key: ipKey, rule: LOGIN_FAILURE_RULE },
    { key: emailKey, rule: LOGIN_FAILURE_RULE },
  ];
  if (!isClientAddressTrusted()) keys.push({ key: globalKey, rule: LOGIN_GLOBAL_FAILURE_RULE });
  if (reserveAttempts(keys) > 0) return form(params, 'Too many failed attempts, try again later');

  const user = email && password ? await verifyCredentials(email, password) : null;
  if (!user) return form(params, 'Invalid e-mail or password');
  clearAttempts(emailKey);
  releaseAttempt(ipKey);
  releaseAttempt(globalKey);

  const code = await createAuthCode({
    clientId: params.client.clientId,
    userId: user.id,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    resource: canonicalResource(request),
  });
  const target = new URL(params.redirectUri);
  target.searchParams.set('code', code);
  if (params.state) target.searchParams.set('state', params.state);
  return NextResponse.redirect(target, 303);
}
