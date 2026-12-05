import { NextResponse } from 'next/server';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { OAuthError } from './oauth-store';

/** Public base URL: OPENCALORY_PUBLIC_ORIGIN when set, else the request origin. */
export function issuerOf(request: Request): string {
  const configured = process.env.OPENCALORY_PUBLIC_ORIGIN?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.origin === configured.toLowerCase().replace(/\/$/, '')) return url.origin;
    } catch {
      // fall through to the request origin
    }
  }
  return new URL(request.url).origin;
}

/** Canonical MCP resource identifier (RFC 8707) that access tokens are bound to. */
export function canonicalResource(request: Request): string {
  return `${issuerOf(request)}/api/mcp`;
}

export function resourceMetadataUrl(request: Request): string {
  return `${issuerOf(request)}/.well-known/oauth-protected-resource/api/mcp`;
}

export function oauthJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { ...NO_STORE_HEADERS, 'Access-Control-Allow-Origin': '*', ...headers },
  });
}

export function oauthErrorResponse(err: unknown) {
  if (err instanceof OAuthError) {
    return oauthJson({ error: err.code, error_description: err.message }, err.status);
  }
  console.error('[oauth] unexpected error:', err instanceof Error ? err.message : err);
  return oauthJson({ error: 'server_error' }, 500);
}

export function corsPreflight(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version',
    },
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
