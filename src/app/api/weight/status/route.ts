import { NextResponse } from 'next/server';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { hasAccounts } from '@/lib/auth/accounts';
import { getRequestUser } from '@/lib/auth/session';
import { getShortcutSyncStatus, LEGACY_OWNER_ID } from '@/lib/db/server-db';

export const dynamic = 'force-dynamic';

export async function GET(request?: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  // With accounts, every user has their own shortcut API key (always available)
  // and only sees their own sync status.
  let ownerId: string = LEGACY_OWNER_ID;
  let configured = Boolean(process.env.SHORTCUT_API_KEY?.trim());
  let perUserKeys = false;
  if (await hasAccounts().catch(() => false)) {
    const user = await getRequestUser(request);
    if (!user) {
      return NextResponse.json(
        { error: 'Unauthorized', authRequired: true },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }
    ownerId = user.id;
    configured = true;
    perUserKeys = true;
  }

  let connected = false;
  let lastSyncedAt: string | null = null;

  if (configured) {
    try {
      const syncStatus = await getShortcutSyncStatus(ownerId);
      connected = syncStatus.connected;
      lastSyncedAt = syncStatus.lastSyncedAt;
    } catch {
      connected = false;
      lastSyncedAt = null;
    }
  }

  return NextResponse.json(
    perUserKeys
      ? { configured, connected, lastSyncedAt, perUserKeys }
      : { configured, connected, lastSyncedAt },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
