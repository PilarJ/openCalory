# Code map

Short orientation for contributors. The README has the user-facing details.

## Commands (package.json)

| Script | What it does |
| --- | --- |
| `npm run dev` / `build` / `start` | Next.js app (build bundles the catalog worker first and verifies it after) |
| `npm test` | Vitest (jsdom, fake-indexeddb) |
| `npm run lint` | ESLint |
| `npm run db:migrate-multi-user` | Backed-up, idempotent migration of the server DB to per-user tables |
| `npm run food-db:*` | Build / pull / audit the bundled food catalog |

CI (`.github/workflows/test.yml`) runs lint, `tsc --noEmit`, tests and build on every PR.

## Data

- **Browser:** `src/lib/db/opencalory-db.ts` (Dexie / IndexedDB) is the source of truth for the UI.
  `src/lib/db/cloud-sync.ts` mirrors writes to the server through a Dexie middleware and pulls on boot.
- **Server:** `src/lib/db/server-db.ts` (libSQL: local SQLite file or Turso). Every data table has a
  `user_id` column; `LEGACY_OWNER_ID` (`''`) owns data while no account exists.
- **Local owner:** `src/lib/auth/data-owner.ts` remembers which account the IndexedDB copy belongs to
  and wipes it (without syncing the wipe) when another account signs in or on sign-out.
  `AppBootGate` shows (and syncs) a diary that belongs to an account only after the server confirms
  that account; offline, on server errors or in Local-Only Mode it shows the sign-in gate, and
  "Continue in Local-Only Mode" there starts an empty anonymous diary. If that would delete
  unsynced account records (`countDeviceOnlyRecords`), `DeviceDataLossConfirm`
  (`src/components/auth/device-data-loss-confirm.tsx`) explains it first and lets the user cancel.
  The same check guards every other owner switch: signing in or registering as another account
  (`AccountAuthCard` signs out again until confirmed; registration over another account's diary
  asks before the account is created, `countRecordsLostByRegistering`), a boot with another account's session (the
  gate keeps the data and stays locked) and signing out (`AccountCard`).
- **Anonymous diary:** the owner marker lives in `src/lib/auth/local-owner-marker.ts` (imported by
  `cloud-sync.ts` without a cycle). An anonymous diary is never synced and never attached to an
  account: `cloud-sync.ts` refuses to push or sync it, and `leaveLocalOnlyMode`
  (`src/lib/config/local-only-client.ts`) only leaves Local-Only Mode after deleting it, with the
  user's confirmation when it has records. Sign-in and registration ask the same confirmation.

## Auth

- `src/lib/auth/accounts.ts` — users (bcrypt), sessions, personal API tokens, admin block/delete.
- `src/lib/auth/session.ts` — `resolveRequestOwner()`: whose data a request may touch. With accounts:
  the session user; without: the legacy `SYNC_ACCESS_KEY` gate (`sync-auth.ts`).
- `src/lib/auth/rate-limit.ts` — in-memory login/registration limits and the client address
  (`TRUSTED_PROXY_IP_HEADER`).

## API routes (`src/app/api`)

| Route | Purpose |
| --- | --- |
| `auth/register`, `auth/login`, `auth/logout` | Accounts |
| `auth/sync-session` | Session status for the boot gate; legacy passphrase unlock |
| `account/tokens` | Personal Apple Health / MCP API tokens |
| `admin/users` | Admin: list, block, delete users |
| `db/sync` | Pull / push / mutate the signed-in owner's tables |
| `weight/latest`, `weight/import` | Apple Health shortcut (Bearer token) |
| `mcp` | MCP server, Streamable HTTP, stateless (Bearer: OAuth token or personal `mcp` API token) |
| `ai/*` | AI proxies (any authenticated request) |

## Client auth UI

- `src/components/shell/app-boot-gate.tsx` + `boot-splash-overlay.tsx` — checks the session before
  revealing the app.
- `src/components/auth/sync-unlock-modal.tsx` — passphrase form, or `AccountAuthCard` once accounts exist.
- `src/components/auth/account-auth-card.tsx` — sign in / register.
- `src/components/settings/account-card.tsx` — account status, sign-out, API tokens, admin users.

## MCP server and OAuth

- `src/app/api/mcp/route.ts` — endpoint; builds one `McpServer` per request for the authenticated user.
- `src/lib/mcp/server.ts` (tool registration) → `tools.ts` (handlers on the per-user server tables; writes
  go through `applyTableMutation`, so conflicts follow the sync rules: an entry deleted elsewhere is
  "not found", never resurrected) → `write-log.ts` (`mcp_write_log`).
- `src/lib/mcp/auth.ts` — Bearer → user: OAuth access token or personal `mcp` API token (`accounts.ts`).
- OAuth 2.1 (PKCE S256, public clients): `src/lib/mcp/oauth-store.ts` (clients, codes, tokens),
  routes `src/app/{register,authorize,token}/route.ts` and `src/app/.well-known/oauth-*`.
- Tests: `src/lib/mcp/__tests__/mcp.test.ts` (tools, cross-user isolation, conflicts, OAuth flow).
