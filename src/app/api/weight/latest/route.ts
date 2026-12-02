import { NextResponse } from 'next/server';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import {
  DEFAULT_SHORTCUT_TIMEZONE,
  getTodayDateInTimezone,
  isValidIsoDate,
} from '@/lib/auth/shortcut-auth';
import { resolveTokenOwner } from '@/lib/auth/session';
import {
  getLatestWeightLog,
  recordShortcutSyncTimestamp,
} from '@/lib/db/server-db';
import { KG_TO_LB } from '@/lib/nutrition/unit-conversion';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';

export const dynamic = 'force-dynamic';

const EMPTY_WEIGHT_RESPONSE = {
  id: null,
  date: null,
  weight_kg: null,
  weight_lb: null,
  recorded_at: null,
} as const;

export async function GET(request: Request) {
  return runDiagnosedRoute('weight_export', () => handleGet(request), {
    signal: request.signal,
  });
}

async function handleGet(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  const auth = await resolveTokenOwner(request, 'shortcut');
  if (!auth.ok) {
    return auth.response;
  }

  const { searchParams } = new URL(request.url);
  const dateParam = searchParams.get('date')?.trim() ?? '';
  const tzParam = searchParams.get('tz')?.trim() ?? '';
  const includeImported = searchParams.get('includeImported') === '1';

  let targetDate: string;
  if (dateParam) {
    if (!isValidIsoDate(dateParam)) {
      return NextResponse.json(
        { error: 'Invalid date parameter. Expected YYYY-MM-DD.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    targetDate = dateParam;
  } else {
    const timeZone = tzParam || DEFAULT_SHORTCUT_TIMEZONE;
    const resolvedDate = getTodayDateInTimezone(timeZone);
    if (!resolvedDate) {
      return NextResponse.json(
        {
          error:
            'Invalid tz parameter. Expected a valid IANA timezone (e.g. America/New_York, UTC).',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    targetDate = resolvedDate;
  }

  try {
    await recordShortcutSyncTimestamp(auth.ownerId);
    const latest = await getLatestWeightLog(
      auth.ownerId,
      targetDate,
      includeImported ? undefined : { excludeSources: ['apple_health'] }
    );
    if (!latest) {
      return NextResponse.json(EMPTY_WEIGHT_RESPONSE, {
        status: 200,
        headers: NO_STORE_HEADERS,
      });
    }

    return NextResponse.json(
      {
        id: latest.id,
        date: latest.date,
        weight_kg: Number(latest.weightKg.toFixed(2)),
        weight_lb: Number((latest.weightKg * KG_TO_LB).toFixed(2)),
        recorded_at: latest.recordedAt,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    console.error('Failed to query latest weigh-in:', err);
    return NextResponse.json(
      { error: 'Failed to retrieve latest weigh-in.' },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
