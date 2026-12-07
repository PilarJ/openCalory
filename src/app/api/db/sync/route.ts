import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import {
  applyTableMutation,
  getAllCentralTables,
  getServerDbStatus,
  syncCentralTables,
  type CentralTableName,
} from '@/lib/db/server-db';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { resolveRequestOwner } from '@/lib/auth/session';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';

export const dynamic = 'force-dynamic';

const VALID_TABLES = new Set<CentralTableName>([
  'foodLogs',
  'foodsCache',
  'customRecipes',
  'userGoals',
  'weightLogs',
  'pinnedFoods',
]);
const VALID_OPS = new Set(['put', 'delete', 'clear']);

function sanitizeLogText(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/]+@/g, '$1[redacted]@')
    .replace(
      /([?&](?:auth_?token|access_?key|token|key|api_?key|password|secret)=)[^&\s]+/gi,
      '$1[redacted]'
    )
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
}

function formatZodSummary(err: ZodError): string {
  const issueSummaries = err.issues.slice(0, 5).map((issue) => {
    const fieldPath = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `${fieldPath} (${issue.code})`;
  });
  const suffix = err.issues.length > 5 ? `, +${err.issues.length - 5} more` : '';
  return `Validation error (${err.issues.length} ${err.issues.length === 1 ? 'issue' : 'issues'}): ${issueSummaries.join(', ')}${suffix}`;
}

function extractErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('code' in err)) return null;
  const rawCode = (err as { code?: unknown }).code;
  if (typeof rawCode !== 'string' && typeof rawCode !== 'number') return null;
  const cleaned = sanitizeLogText(String(rawCode)).trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function formatSyncError(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;

  for (
    let depth = 0;
    depth < 6 && current !== undefined && current !== null;
    depth++
  ) {
    if (typeof current === 'object') {
      if (seen.has(current)) break;
      seen.add(current);
    }

    const code = extractErrorCode(current);
    const rawMessage =
      current instanceof ZodError
        ? formatZodSummary(current)
        : current instanceof Error
          ? current.message
          : typeof current === 'string'
            ? current
            : 'Unknown error';
    const sanitized = sanitizeLogText(rawMessage);
    const formatted = code ? `[${code}] ${sanitized}` : sanitized;
    if (depth === 0) {
      parts.push(formatted);
    } else if (formatted) {
      parts.push(`cause: ${formatted}`);
    }

    current = current instanceof Error ? current.cause : undefined;
  }

  return parts.join(' | ');
}

export async function GET(request?: Request) {
  return runDiagnosedRoute('sync_read', () => handleGet(request), {
    signal: request?.signal,
  });
}

async function handleGet(request?: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  const owner = await resolveRequestOwner(request);
  if (!owner.ok) return owner.response;

  try {
    const status = getServerDbStatus();
    const data = await getAllCentralTables(owner.ownerId);
    return NextResponse.json(
      { ok: true, ...status, ...data },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    console.error(`[sync] GET failed: ${formatSyncError(err)}`);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { ok: false, error: message },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: Request) {
  return runDiagnosedRoute('sync_write', () => handlePost(request), {
    signal: request.signal,
  });
}

async function handlePost(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  const owner = await resolveRequestOwner(request);
  if (!owner.ok) return owner.response;

  try {
    const body = (await request.json()) as Record<string, unknown>;

    if (body?.action === 'mutate') {
      const table = body.table as CentralTableName;
      const op = body.op as 'put' | 'delete' | 'clear';

      if (!VALID_TABLES.has(table) || !VALID_OPS.has(op)) {
        return NextResponse.json(
          { ok: false, error: 'Invalid table or operation' },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      await applyTableMutation(owner.ownerId, {
        table,
        op,
        values: Array.isArray(body.values) ? body.values : undefined,
        keys: Array.isArray(body.keys) ? body.keys.map(String) : undefined,
        deletedAt:
          typeof body.deletedAt === 'number' && Number.isFinite(body.deletedAt)
            ? body.deletedAt
            : undefined,
      });

      return NextResponse.json(
        { ok: true },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    if (body?.action === 'sync') {
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const tables = body.tables ?? {};
      const result = await syncCentralTables(owner.ownerId, tables, mode);
      const status = getServerDbStatus();

      return NextResponse.json(
        { ok: true, ...status, ...result },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { ok: false, error: 'Invalid sync action' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    console.error(`[sync] POST failed: ${formatSyncError(err)}`);
    const statusCode =
      err instanceof ZodError || err instanceof SyntaxError ? 400 : 500;
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { ok: false, error: message },
      { status: statusCode, headers: NO_STORE_HEADERS }
    );
  }
}
