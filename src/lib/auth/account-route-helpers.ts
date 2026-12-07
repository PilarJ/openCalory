import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { AccountError } from './accounts';
import { NO_STORE_HEADERS } from './sync-auth';

export function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE_HEADERS, ...headers } });
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Maps known errors to responses; never echoes request data (passwords, tokens). */
export function accountErrorResponse(err: unknown, context: string) {
  if (err instanceof AccountError) {
    return jsonResponse({ ok: false, error: err.message }, err.status);
  }
  if (err instanceof ZodError) {
    return jsonResponse(
      { ok: false, error: err.issues[0]?.message ?? 'Invalid input' },
      400
    );
  }
  console.error(`[auth] ${context} failed: ${err instanceof Error ? err.name : 'unknown error'}`);
  return jsonResponse({ ok: false, error: 'Internal error' }, 500);
}
