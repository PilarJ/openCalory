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
  applyTableMutation,
  getWeightLogById,
  recordShortcutSyncTimestamp,
} from '@/lib/db/server-db';
import { KG_TO_LB, lbToKg } from '@/lib/nutrition/unit-conversion';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';
import type { WeightLogEntry } from '@/types/nutrition';

export const dynamic = 'force-dynamic';

const MIN_WEIGHT_KG = 20;
const MAX_WEIGHT_KG = 400;

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function getOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function POST(request: Request) {
  return runDiagnosedRoute('weight_import', () => handlePost(request), {
    signal: request.signal,
  });
}

async function handlePost(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  const auth = await resolveTokenOwner(request, 'shortcut');
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body.' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return NextResponse.json(
      { error: 'Expected a JSON object payload.' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const body = rawBody as Record<string, unknown>;
  const rawKg = body.weight_kg ?? body.weightKg;
  const rawLb = body.weight_lb ?? body.weightLb;

  let rawWeightKg: number;
  if (rawKg !== undefined && rawKg !== null) {
    const parsedKg = parseFiniteNumber(rawKg);
    if (parsedKg === null) {
      return NextResponse.json(
        { error: 'Invalid weight_kg value. Expected a finite number.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    rawWeightKg = parsedKg;
  } else if (rawLb !== undefined && rawLb !== null) {
    const parsedLb = parseFiniteNumber(rawLb);
    if (parsedLb === null) {
      return NextResponse.json(
        { error: 'Invalid weight_lb value. Expected a finite number.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    rawWeightKg = lbToKg(parsedLb);
  } else {
    return NextResponse.json(
      { error: 'Missing weight value. Provide weight_kg or weight_lb.' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (rawWeightKg < MIN_WEIGHT_KG || rawWeightKg > MAX_WEIGHT_KG) {
    return NextResponse.json(
      {
        error: `Weight out of allowed range (${MIN_WEIGHT_KG}-${MAX_WEIGHT_KG} kg equivalent).`,
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const now = new Date();
  const { searchParams } = new URL(request.url);
  const rawTz =
    body.tz ?? body.timezone ?? searchParams.get('tz') ?? undefined;
  const tzParam =
    rawTz !== undefined && rawTz !== null ? String(rawTz).trim() : '';

  const effectiveTimeZone = tzParam || DEFAULT_SHORTCUT_TIMEZONE;
  const todayInTz = getTodayDateInTimezone(effectiveTimeZone, now);
  if (!todayInTz) {
    return NextResponse.json(
      {
        error:
          'Invalid tz parameter. Expected a valid IANA timezone (e.g. America/New_York, UTC).',
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const rawDate = body.date;
  let targetDate: string;
  if (rawDate !== undefined && rawDate !== null && String(rawDate).trim() !== '') {
    const dateStr = typeof rawDate === 'string' ? rawDate.trim() : '';
    if (!isValidIsoDate(dateStr)) {
      return NextResponse.json(
        { error: 'Invalid date parameter. Expected YYYY-MM-DD.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    targetDate = dateStr;
  } else {
    targetDate = todayInTz;
  }

  const rawRecordedAt = body.recorded_at ?? body.recordedAt;
  let recordedAt: string;
  if (
    rawRecordedAt !== undefined &&
    rawRecordedAt !== null &&
    String(rawRecordedAt).trim() !== ''
  ) {
    const recordedAtStr =
      typeof rawRecordedAt === 'string' ? rawRecordedAt.trim() : '';
    const parsedRecordedAt = new Date(recordedAtStr);
    if (!recordedAtStr || Number.isNaN(parsedRecordedAt.getTime())) {
      return NextResponse.json(
        { error: 'Invalid recorded_at timestamp. Expected an ISO-8601 date string.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    recordedAt = parsedRecordedAt.toISOString();
  } else {
    recordedAt =
      targetDate === todayInTz
        ? now.toISOString()
        : `${targetDate}T12:00:00.000Z`;
  }

  const note = getOptionalString(body.note)?.slice(0, 280);
  const weightKg = Number(rawWeightKg.toFixed(2));
  const weightLb = Number((weightKg * KG_TO_LB).toFixed(2));
  const id = `w_apple_health_${targetDate}`;
  const nowMs = now.getTime();

  try {
    const existing = await getWeightLogById(auth.ownerId, id);
    const entry: WeightLogEntry = {
      id,
      date: targetDate,
      weightKg,
      ...(note ? { note } : {}),
      source: 'apple_health',
      recordedAt,
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
    };

    await applyTableMutation(auth.ownerId, {
      table: 'weightLogs',
      op: 'put',
      values: [entry],
    });
    await recordShortcutSyncTimestamp(auth.ownerId, now.toISOString());

    return NextResponse.json(
      {
        ok: true,
        id: entry.id,
        date: entry.date,
        weight_kg: weightKg,
        weight_lb: weightLb,
        recorded_at: entry.recordedAt,
        source: entry.source,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    console.error('Failed to import Apple Health weigh-in:', err);
    return NextResponse.json(
      { error: 'Failed to save imported weigh-in.' },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
