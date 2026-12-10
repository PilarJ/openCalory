# openCalory

**openCalory** is a free, self-hostable, offline-first calorie, macronutrient, and micronutrient tracker built as a Progressive Web App (PWA) with Next.js.

It stores your nutrition data locally in your browser (`IndexedDB`) for instant offline speed, optionally syncs across devices via SQLite or [Turso](https://turso.tech), and integrates with any OpenAI-compatible vision API for meal photo scanning, nutrition label OCR, and macro-fitting meal ideas—with zero subscriptions or third-party account lock-in.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FNathanP278%2FopenCalory&env=USDA_API_KEY,AI_BASE_URL,AI_API_KEY,AI_MODEL,TURSO_DATABASE_URL,TURSO_AUTH_TOKEN,SYNC_ACCESS_KEY,SHORTCUT_API_KEY&envDescription=All%20environment%20variables%20are%20optional.%20Add%20Turso%20for%20cloud%20sync%20and%20an%20OpenAI-compatible%20vision%20API%20for%20AI%20meal%20scanning.&project-name=opencalory&repository-name=opencalory)

<p align="center">
  <img src="docs/images/hero-ecosystem.png" alt="openCalory cross-device ecosystem showcase across Desktop Dashboard, Tablet Trends and Adaptive TDEE, and Mobile Dashboard" width="100%" />
</p>

---

## Product Showcase & Responsive Preview

Built mobile-first for effortless one-handed logging throughout the day, expanding seamlessly into high-density multi-column bento workspaces on tablets and desktops.

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/showcase-desktop.png" alt="openCalory Desktop multi-page showcase featuring the 12-column Bento Dashboard, Trends and Adaptive TDEE charts, and Food Log" width="100%" />
      <br />
      <strong>Desktop Workspace</strong> — Sticky floating glass sidebar (<code>⌘K</code> command search, Barcode &amp; AI Scan pills), 12-column Bento Dashboard with 240° calorie arc &amp; 30-day logging heatmap, alongside Trends &amp; Food Log.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/showcase-tablet.png" alt="openCalory Tablet multi-page showcase showing 2-column Dashboard bento, Trends EMA chart, and Recipes & Custom Foods cards" width="100%" />
      <br />
      <strong>Tablet Layout</strong> — Balanced 2-column bento grids, inline <code>Search for a food</code> dock with <code>⌘K</code> / Barcode / AI Scan badges, floating bottom capsule nav, Trends, and Recipes &amp; Custom Foods.
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/images/showcase-mobile.png" alt="openCalory Mobile multi-page showcase featuring thumb-zone Dashboard, Food Log diary, and Trends & Weekly Check-In" width="100%" />
      <br />
      <strong>Mobile PWA</strong> — Single-column thumb-zone layout with centered platinum <code>+</code> quick-action FAB, Food Log diary, and mobile Trends &amp; Weekly Check-In telemetry.
    </td>
  </tr>
</table>

---

## Features

- **Adherence-Neutral Dashboard & Guided Onboarding:** Daily calorie progress arc (`Consumed` / `Remaining` toggle), protein/carbs/fat/fiber bars, 7-day stacked macro pace, 30-day logging heatmap, micronutrient breakdown with top-contributor drill-down, and an animated 5-step guided onboarding wizard for first-time setup (without interrupting existing users). Surplus intake is displayed calmly without punitive red alarms.
- **Metric & Imperial Units + Flexible Diary Views:** Switch seamlessly between **Metric** (`kg` / `cm`) and **Imperial** (`lb` / `ft·in`) across Goals, Weigh-Ins, Trends, and Onboarding (stored canonically in metric), and toggle your diary between chronological **Timeline** and grouped **Meals** (`Breakfast`, `Lunch`, `Dinner`, `Snack`) views on both Home and Food Log.
- **Fast Multi-Source Food Logging (130,362 Verified & Branded Foods Built-In):**
  - **Built-In Unified SQLite FTS5 Catalog + Rust-WASM Ranker (Offline-First):** Ships directly inside the repo with **130,362 deeply deduplicated foods** compiled from USDA Foundation, SR Legacy, FNDDS & Branded (25k slice), Health Canada's Canadian Nutrient File (CNF), 24-country region-balanced Open Food Facts branded products (SEA, East Asia, Europe, Oceania, Canada, India, LatAm, US), and curated international cuisine & restaurant chain packs—compressed into a **20.17 MiB** bundle (`public/data/food-catalog.db.gz`) with zero-loss barcode aliasing (`food_barcode_aliases`) that deploys straight to Vercel and runs on-device via SQLite-WASM + a **Rust-WASM FTS5 candidate ranker** (`public/wasm/fts-ranker.wasm`, up to **8× faster** fuzzy/typo scoring) in an OPFS Web Worker for **sub-10ms** offline full-text search, natural household serving units, typo tolerance, multilingual aliases, and barcode lookup (with automatic server & JS fallback when OPFS/WASM is unavailable).
  - **Live External Search & Opt-In Commercial Providers:** Smart fallback + on-demand **Search online** via stateless server proxies for **USDA FoodData Central** and **Open Food Facts**, plus strictly opt-in live-only providers (**FatSecret**, **Edamam**, **Nutritionix**) when you supply your own API keys in `.env.local`.
  - **In-App CSV/JSON Food Importer:** Bring your own food tables or restaurant menus—upload custom `.csv` or `.json` files directly in **Settings → Food Database Catalog** for instant schema validation and local indexing.
  - **Camera Barcode Scanner:** Scan packaged barcodes directly in the browser (`html5-qrcode`) and add custom barcode products when missing.
  - **Quick Add, Copy From Date & Pinned Foods:** Log raw macros directly, copy meals from yesterday/any date, or pin frequent foods and recipes.
- **Custom Foods & Recipe Builder:** Create reusable custom foods and multi-ingredient recipes with cooked-weight yield overrides and portion pickers.
- **Optional AI Vision & Meal Assistant (Human-in-the-Loop + Live Streaming):**
  - **AI Meal Photo Scan & Text Meal Breakdown:** Snap or describe a meal with real-time streaming progress (`connecting` → `analyzing` → live chunks + cancel) to break it into estimated ingredients, adjust gram weights, or swap items against verified food entries before logging.
  - **Nutrition Label OCR:** Scan nutrition facts panels to auto-populate custom food entries.
  - **AI Meal Ideas:** Generate streaming meal ideas tailored to your remaining daily macros, dietary preferences, and allergies, and hand them directly into the HITL review sheet.
  - **Multi-Provider Failover:** Works with any OpenAI-compatible API (OpenRouter, OpenAI, Gemini OpenAI-compat with low-latency reasoning tuning, Ollama, etc.) with optional fallback keys and models.
- **Trends & Adaptive TDEE:** Weight trend smoothing (Metric or Imperial), intake trends, weekly calorie bank, estimated adaptive TDEE, and weekly target check-ins.
- **Local-Only Mode & Optional Cross-Device Sync:** Run 100% locally on-device via the in-app **Local-Only Mode** toggle or server-enforced `LOCAL_ONLY=true` (disabling cloud sync, AI, and shortcut routes with HTTP 403 and optional offline-only food search), or enable hybrid IndexedDB + SQLite/Turso sync with tombstone deletion tracking and an optional passphrase lock (`SYNC_ACCESS_KEY`).
- **Two-Way Apple Health iOS Shortcut Sync:** Optional authenticated `GET /api/weight/latest` (export) and `POST /api/weight/import` (import) endpoints with built-in echo-loop prevention to sync daily weigh-ins between openCalory and Apple Health via iOS Shortcuts.
- **Full Data Portability:** Export/import complete JSON backups (`opencalory-backup.json`) and export nutrition logs to CSV at any time.
- **PWA & Theme Support:** Installable on iOS, Android, and desktop with dark, light, and system themes.

---

## How Everything Works

### Architecture Overview

```text
Browser (PWA)
 ├── React 19 + Next.js App Router UI (Tailwind CSS v4, Motion, Zustand)
 ├── Dexie.js IndexedDB (`openCaloryDB`)  <── instant offline reads & writes
 │    ├── foodLogs, foodsCache, customRecipes, userGoals
 │    ├── weightLogs, pinnedFoods, tombstones
 │    └── Central Sync Middleware (pushes mutations & merges on startup)
 └── OPFS SQLite-WASM Web Worker (`food-catalog.db.gz` — 130,362 verified foods + Rust-WASM FTS5 ranker, <10ms)
         │
         ▼  (Optional / Live API calls)
Next.js Server (Route Handlers)
 ├── /api/db/sync          ── libSQL client → Local SQLite (`opencalory.db`) or Turso Cloud
 ├── /api/auth/sync-session── HMAC-SHA256 HTTP-only cookie unlock (when SYNC_ACCESS_KEY is set)
 ├── /api/foods/*          ── Unified FTS5 search, barcode lookup, streaming catalog & live providers
 ├── /api/ai/*             ── OpenAI-compatible vision proxy (meal-scan, label-ocr, meal-ideas, refine, health)
 ├── /api/usda/[...path]   ── USDA FoodData Central proxy (cached 24h)
 ├── /api/off/*            ── Open Food Facts search & barcode proxy
 └── /api/weight/*         ── Apple Health iOS Shortcut endpoint (`SHORTCUT_API_KEY`)
```

### Local-First Storage & Hybrid Sync

1. **Client-side (`src/lib/db/opencalory-db.ts`):** Every write goes straight to IndexedDB via Dexie.js so the UI never blocks on network latency and works fully offline.
2. **Central sync (`src/lib/db/server-db.ts` & `src/lib/db/cloud-sync.ts`):**
   - When running locally or in Docker without `TURSO_DATABASE_URL`, the server automatically creates and uses a local SQLite file (`file:./opencalory.db`, or `file:/app/data/opencalory.db` in Docker).
   - When deployed on a serverless platform like Vercel, setting `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` switches the same `@libsql/client` layer to Turso Cloud.
   - Schema tables (`food_logs`, `foods_cache`, `custom_recipes`, `user_goals`, `weight_logs`, `pinned_foods`, `tombstones`) are auto-created on first request—no manual migration step is required.
   - Deletes are recorded as **tombstones** (retained for 90 days) so deleted entries do not reappear when merging across multiple devices.

### AI Vision Pipeline & Failover

- All AI calls go through server-side routes (`/api/ai/meal-scan`, `/api/ai/label-ocr`, `/api/ai/meal-ideas`, `/api/ai/refine`, `/api/ai/health`). Credentials stay strictly on the server and are stripped from any error messages.
- If you configure fallback keys (`AI_FALLBACK_API_KEYS`) or fallback models (`AI_FALLBACK_MODELS`), `src/lib/ai/openai-compat.ts` runs a fast parallel health ping, picks the highest-priority healthy `(key, model)` candidate, caches health for 60 seconds, deduplicates in-flight requests, and automatically falls back if a provider returns an error or rate limit.

### Security & Access Control

- **Personal / Local Use:** Leave `SYNC_ACCESS_KEY` unset for zero-friction local usage, or enable **Local-Only Mode** in Settings (or `LOCAL_ONLY=true` on your server) to disable all sync, AI, and shortcut API routes (`403 Forbidden`) and keep everything strictly on-device.
- **Public / Internet-Facing Self-Hosting:** Set `SYNC_ACCESS_KEY` to a strong passphrase. This gates `/api/db/sync` and all `/api/ai/*` endpoints behind either an HMAC-SHA256 signed `HttpOnly` session cookie (30-day TTL, unlocked via the in-app modal or Settings) or an `Authorization: Bearer <SYNC_ACCESS_KEY>` header. When running behind an HTTPS reverse proxy, set `OPENCALORY_PUBLIC_ORIGIN` (e.g., `https://calory.example.com`) so origin checks and `Secure` cookie attributes match your public URL.
- **iOS Shortcut Endpoints:** `/api/weight/latest` and `/api/weight/import` use an independent Bearer token (`SHORTCUT_API_KEY`) and return `503` if unset. Once accounts exist, each user creates a personal token instead (see [Accounts](#accounts-multi-user)).
- **Accounts (multi-user):** optional e-mail + password accounts with per-user data. See [Accounts](#accounts-multi-user).

### Accounts (multi-user)

An install starts in **single-user mode** and works exactly as before (no login, or the `SYNC_ACCESS_KEY` passphrase). Creating the first account switches the server to multi-user mode:

- **Registration** is open: anyone who can reach the app can create an account (**Settings → Account**, or the sign-in screen). Passwords need at least 10 characters and are stored as bcrypt hashes; the session is an `HttpOnly`, `SameSite=Lax` cookie (`Secure` on HTTPS). Put the app behind an access gate you control (e.g. a Cloudflare Access allowlist) if it is reachable from the internet: **every account can use the AI endpoints** and spend your AI provider credit.
- **First account = admin.** It takes over all data from the single-user era (diary, goals, weight, recipes) and the browser that already holds that data keeps it. If `SYNC_ACCESS_KEY` is set, the first registration must also enter that passphrase, so a stranger cannot claim the existing data.
- **Every later account** starts empty and sees only its own diary, goals, weight and settings. `SYNC_ACCESS_KEY` no longer grants access once accounts exist, because it cannot tell users apart.
- **Admin:** in **Settings → Account** the admin sees all users and can block (signs them out, refuses new sign-ins) or delete them (removes their data).
- **Apple Health shortcut:** each user creates a personal API token in **Settings → Account** and uses it as `Authorization: Bearer <token>`; `SHORTCUT_API_KEY` only applies in single-user mode.
- **Shared device:** signing in with a different account removes the previous account's local copy from that browser (it stays on the server); signing out syncs first, then removes it.
- **Brute-force protection:** failed logins are limited per account (5 per 15 min) and per client address. Set `TRUSTED_PROXY_IP_HEADER` to the header your reverse proxy sets with the real client IP (`cf-connecting-ip` behind Cloudflare); otherwise client-sent proxy headers are ignored and a global cap of 30 failed logins per 15 min applies.

#### Migrating an existing database

The server migrates its database to the per-user schema automatically on first start. To do it ahead of time (e.g. before upgrading a production container) and see what happened:

```bash
DATABASE_URL=file:./opencalory.db npm run db:migrate-multi-user
```

Before changing anything it writes a copy of a local SQLite file to `opencalory.db.pre-multiuser-<timestamp>.bak` and keeps each old table as `<table>_pre_multiuser_backup` inside the database. It prints the row count of every table; running it again changes nothing. Single-user installs keep working after the migration; their data belongs to the first account created later.

### Project Structure

```text
src/
├── app/
│   ├── page.tsx                  # Dashboard (daily arc, macros, micronutrients, pace, heatmap)
│   ├── log/page.tsx              # Food diary & date navigation
│   ├── trends/page.tsx           # Weight & intake trends, adaptive TDEE, weekly check-in
│   ├── recipes/page.tsx          # Custom foods & recipe manager
│   ├── settings/page.tsx         # Goals calculator, themes, sync/AI status, catalog & backup
│   └── api/                      # Next.js Route Handlers (ai, auth, db, foods, off, usda, weight)
├── components/                   # Feature-grouped UI components & drawers
├── hooks/                        # Barcode lookup & accessibility focus-trap hooks
├── lib/
│   ├── ai/                       # OpenAI-compatible client & Zod response schemas
│   ├── auth/                     # Accounts, sessions, API tokens, rate limits, passphrase verification
│   ├── db/                       # Dexie IndexedDB, libSQL server DB, sync, JSON/CSV backup
│   ├── foods/                    # SQLite FTS5 catalog (OPFS worker + server), dedup, normalizer, live providers
│   ├── media/                    # Client-side image compression before AI upload
│   ├── nutrition/                # Macro scaling, daily summaries, analytics, adaptive TDEE
│   ├── recipes/                  # Recipe nutrition & yield calculations
│   └── scanner/                  # Barcode decoding utilities
├── stores/                       # Zustand UI state (active date, drawers, auth lock)
└── types/                        # Shared TypeScript nutrition & sync models
public/
├── data/                         # Bundled unified SQLite FTS5 catalog (`food-catalog.db.gz`, manifest)
├── icons/                        # PWA app icons
├── wasm/                         # SQLite-WASM (`sqlite3.wasm`), Rust-WASM ranker (`fts-ranker.wasm`), prebundled worker
└── sw.js                         # Service worker (`opencalory-v6`) for offline PWA support
scripts/
├── build-food-catalog.ts         # Multi-source compiler for the unified SQLite FTS5 catalog
├── build-fts-ranker-wasm.mjs     # Builds `tools/fts-ranker` to `public/wasm/fts-ranker.wasm`
├── bundle-catalog-worker.mjs     # Prebundles the OPFS catalog Web Worker with esbuild
├── migrate-multi-user.ts         # `npm run db:migrate-multi-user`: backed-up, idempotent per-user schema migration
└── catalog-adapters/             # Upstream dataset adapters (USDA, MenuStat, OFF, national tables, curated)
tools/
├── catalog-dedup/                # Native Rust multi-threaded food catalog auditor & deep deduplicator
└── fts-ranker/                   # Rust-to-WASM FTS5 candidate scorer & fuzzy typo ranker (`wasm32-unknown-unknown`)
```

---

## This fork vs. upstream

This fork ([PilarJ/openCalory](https://github.com/PilarJ/openCalory)) tracks [NathanP278/openCalory](https://github.com/NathanP278/openCalory) and adds its own changes (user accounts, MCP server) that upstream is unlikely to accept.

**Upstream sync** (`.github/workflows/upstream-sync.yml`): every Monday and on demand (Actions → *Upstream sync* → *Run workflow*) it fetches upstream `main`. If there are new commits, it pushes `sync/upstream-YYYY-MM-DD` and opens a PR `sync: upstream YYYY-MM-DD` into `main`; with no new commits nothing happens. It never pushes to `main`.

- Clean merge: the branch is a merge commit of `main` + upstream.
- Conflict: the PR is still opened, lists the conflicting files in its description and gets the `agent-ready` label. The branch holds no conflict markers (upstream tip); resolve by merging `origin/main` into it and pushing.
- Requires *Settings → Actions → General → Allow GitHub Actions to create and approve pull requests*.
- **Checks do not start on their own** (PRs created with `GITHUB_TOKEN` do not trigger workflows), and that is intentional: the PR contains unreviewed upstream code, and same-repository runs execute it with this repo's workflows and token. Review the exact sync commit (its SHA is in the PR description, `git diff main...<sha>`) first; only then authorize a run. For code you do not trust, validate it in a fork or a separate environment with read-only permissions and no secrets instead.
- A re-run on the same day never replaces an existing sync branch (your conflict resolution is kept); new upstream commits are merged on top of it. If they conflict with the resolution, the branch is left as is, the PR is reported as a conflict (`agent-ready`) and its description names the upstream commits still to merge and the conflicting files.
- Logic lives in `scripts/upstream-sync.sh`; test it with `bash scripts/upstream-sync.test.sh`.

## Self-Hosting Guide

You can self-host openCalory in three ways: **Node.js**, **Docker Compose**, or **Vercel + Turso**.

> **HTTPS note for mobile devices:** Browser camera access (barcode scanning) and PWA installation require HTTPS on non-`localhost` origins. If you self-host on a VPS or home server, place it behind a reverse proxy with TLS (such as Caddy, Nginx Proxy Manager, Traefik, or Tailscale Serve).

### Option 1: Local / Self-Hosted Node.js

**Prerequisites:** Node.js 20+ (Node 22 LTS recommended) and npm.

```bash
# 1. Clone the repository
git clone https://github.com/NathanP278/openCalory.git
cd openCalory

# 2. Install dependencies
npm install

# 3. Copy the environment template and fill in any optional keys you want
cp .env.example .env.local

# 4. Run in development mode
npm run dev

# Or build and run in production mode
npm run build
npm start
```

Open [http://localhost:3000](http://localhost:3000). By default, server sync persists to `./opencalory.db` in the project directory.

---

### Option 2: Docker & Docker Compose (VPS / Home Server)

#### Pre-Built Multi-Arch Image (GHCR — Recommended)

Official multi-architecture images (`linux/amd64` and `linux/arm64`) are published automatically to GitHub Container Registry on every `main` commit and release tag:

```bash
docker run -d \
  --name opencalory \
  --restart unless-stopped \
  -p 3000:3000 \
  -v ./data:/app/data \
  -e TURSO_DATABASE_URL=file:/app/data/opencalory.db \
  ghcr.io/nathanp278/opencalory:latest
```

To run in strict server-enforced Local-Only Mode (no cloud sync, AI, or shortcut routes), add `-e LOCAL_ONLY=true`.

#### Build Locally with Docker Compose

The included `Dockerfile` and `docker-compose.yml` build a lean Next.js standalone image and mount `./data` to persist your SQLite database across container restarts and updates.

```bash
# 1. Clone the repository
git clone https://github.com/NathanP278/openCalory.git
cd openCalory

# 2. (Optional) Configure environment variables
cp .env.example .env
# Edit .env to set SYNC_ACCESS_KEY, AI_*, USDA_API_KEY, etc.

# 3. Build and start the container
docker compose up -d --build
```

openCalory will be available on `http://localhost:3000` (change `PORT` in `.env` if needed). Your SQLite database is stored on the host at `./data/opencalory.db`.

To update later:

```bash
git pull
docker compose up -d --build
```

---

### Option 3: Vercel + Turso (Free-Tier Cloud Hosting)

Because Vercel Functions have an ephemeral filesystem, pair Vercel with a free [Turso](https://turso.tech) libSQL database for persistent cross-device sync:

1. **Create a Turso database:**
   - Sign up at [turso.tech](https://turso.tech) and create a database (or via CLI: `turso db create opencalory`).
   - Copy the database URL (`libsql://...`) and generate an auth token (`turso db tokens create opencalory`).
2. **Deploy to Vercel:**
   - Click the **Deploy with Vercel** button at the top of this README, or fork the repo and import it in the [Vercel Dashboard](https://vercel.com/new).
3. **Set Environment Variables in Vercel:**
   - `TURSO_DATABASE_URL` = your `libsql://...` URL
   - `TURSO_AUTH_TOKEN` = your Turso auth token
   - `SYNC_ACCESS_KEY` = a strong random passphrase (strongly recommended so others cannot read/write your sync DB or use your AI quota)
   - Optionally add `USDA_API_KEY`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, and `SHORTCUT_API_KEY`.
4. **Verify in Settings:**
   - Open your deployed URL, go to **Settings**, unlock sync with your `SYNC_ACCESS_KEY`, and verify **Cloud Sync & Storage** reports `Turso Cloud (libSQL)` and **AI Meal & Label Scanning** reports `Reachable`.

---

## Environment Variables Reference

All variables are **optional**, and all except `NEXT_PUBLIC_LOCAL_ONLY` are **server-side only** (`NEXT_PUBLIC_LOCAL_ONLY` is an optional build-time client flag, while runtime `LOCAL_ONLY=true` is server-side). Copy `.env.example` to `.env.local` (Node.js) or `.env` (Docker) to configure them.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FOOD_CATALOG_DIR` | No | `./data/catalog`, `/app/data/catalog`, `./public/data` | Optional override directory containing a custom `food-catalog.db.gz` and `catalog-manifest.json`. |
| `USDA_API_KEY` | No | `DEMO_KEY` | Free [USDA FoodData Central API key](https://fdc.nal.usda.gov/api-key-signup.html) for higher rate limits on live whole-food searches. |
| `FATSECRET_CLIENT_ID` / `FATSECRET_CLIENT_SECRET` | No | — | Strictly opt-in live-only FatSecret OAuth2 credentials (never scraped or stored in distributed catalog files). |
| `EDAMAM_APP_ID` / `EDAMAM_APP_KEY` | No | — | Strictly opt-in live-only Edamam Food Database API credentials. |
| `NUTRITIONIX_APP_ID` / `NUTRITIONIX_APP_KEY` | No | — | Strictly opt-in live-only Nutritionix API credentials. |
| `AI_BASE_URL` | No | — | Base URL of an OpenAI-compatible API (e.g., `https://openrouter.ai/api/v1`, `https://api.openai.com/v1`, `http://localhost:11434/v1`). |
| `AI_API_KEY` | No | — | Primary API key for your AI provider. |
| `AI_MODEL` | No | — | Primary vision-capable model ID (e.g., `google/gemini-2.5-flash`, `gpt-4o-mini`). |
| `AI_FALLBACK_API_KEYS` | No | — | Comma-separated backup API keys tried automatically if the primary fails or rate-limits. |
| `AI_FALLBACK_MODELS` | No | — | Comma-separated backup model IDs tried in priority order. |
| `AI_CUSTOM_HEADERS` | No | `{}` | JSON object of extra headers sent to the AI provider (e.g., `{"HTTP-Referer":"https://example.com","X-Title":"openCalory"}`). |
| `TURSO_DATABASE_URL` | No | `file:./opencalory.db` | libSQL/SQLite connection URL (`libsql://...` for Turso Cloud or `file:...` for local SQLite). Also accepts `DATABASE_URL`. |
| `TURSO_AUTH_TOKEN` | No | — | Auth token for Turso Cloud. Also accepts `DATABASE_AUTH_TOKEN`. |
| `SYNC_ACCESS_KEY` | No | — | Passphrase protecting `/api/db/sync` and `/api/ai/*`. Strongly recommended on public deployments. |
| `OPENCALORY_PUBLIC_ORIGIN` | No | — | Strict public HTTPS origin (e.g., `https://calory.example.com`, no path or trailing slash) for reverse-proxy `Origin` validation and `Secure` session cookies on `/api/auth/sync-session`. |
| `SHORTCUT_API_KEY` | No | — | Bearer token enabling two-way Apple Health sync (`GET /api/weight/latest` and `POST /api/weight/import`) in single-user mode. With accounts, each user creates a personal token in Settings. |
| `TRUSTED_PROXY_IP_HEADER` | No | — | Header your reverse proxy sets with the real client IP, used by login/registration rate limits: `cf-connecting-ip`, `x-real-ip` or `x-forwarded-for` (last hop). Leave empty when the app is reachable directly. |
| `OPENCALORY_LOG_FILE` | No | — | Optional file path (e.g., `/app/data/diagnostics.jsonl`) for rotating metadata-only JSONL server diagnostics (`1 MiB × 3`). Zero file I/O when unset. |
| `LOCAL_ONLY` | No | `false` | Runtime server flag (`true`) enforcing Local-Only Mode: returns HTTP `403` on sync, AI, and weight shortcut routes and locks the UI into on-device mode. |
| `NEXT_PUBLIC_LOCAL_ONLY` | No | `false` | Optional build-time equivalent of `LOCAL_ONLY=true` for static/Vercel deployments. |

---

## Optional Integrations

### Configuring AI Providers

openCalory works with any OpenAI-compatible `/chat/completions` endpoint that supports image inputs:

- **OpenRouter:** `AI_BASE_URL=https://openrouter.ai/api/v1`, `AI_MODEL=google/gemini-2.5-flash`
- **OpenAI:** `AI_BASE_URL=https://api.openai.com/v1`, `AI_MODEL=gpt-4o-mini`
- **Google Gemini (OpenAI compatibility endpoint):** `AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `AI_MODEL=gemini-2.5-flash`
- **Local Ollama / vLLM:** `AI_BASE_URL=http://localhost:11434/v1`, `AI_API_KEY=ollama`, `AI_MODEL=llama3.2-vision`

### Two-Way Apple Health iOS Shortcut Sync

If you set `SHORTCUT_API_KEY`, open **Settings → Apple Health iOS Shortcut** in the app for copy-paste **Export** and **Import** iOS Personal Automation guides (automatically prefilled with your browser's IANA timezone):

```http
# Export today's latest manual weigh-in to Apple Health (excludes imported apple_health rows to prevent echo loops)
GET /api/weight/latest?tz=America/New_York
Authorization: Bearer <SHORTCUT_API_KEY>

# Import a weigh-in from Apple Health into openCalory (idempotent daily upsert; accepts weight_kg or weight_lb)
POST /api/weight/import
Authorization: Bearer <SHORTCUT_API_KEY>
Content-Type: application/json

{"weight_kg": 72.4, "tz": "America/New_York"}
```

`GET /api/weight/latest` returns today's latest manual weigh-in (`id`, `date`, `weight_kg`, `weight_lb`, `recorded_at`), or `null` fields if no manual weigh-in was logged today.

### Built-In Food Database Catalog

openCalory embeds a unified **SQLite FTS5 catalog** (`public/data/food-catalog.db.gz` and `public/data/catalog-manifest.json`) directly in the repository with **130,362 deeply deduplicated foods** compressed to **20.17 MiB** (83.39 MiB uncompressed) — zero runtime fetching or extra setup required on Vercel, Docker, or local installs. In supported browsers, a background Web Worker verifies available OPFS storage quota, syncs the catalog once, and runs full-text and barcode queries locally with **~7ms median latency** offline (falling back transparently to `/api/foods/search` and `/api/foods/barcode/[code]` when OPFS is unavailable).

To rebuild the built-in catalog locally from upstream open datasets (or include your own local CSV nutrition tables):

```bash
npm run food-db:build
```

You can also import your own `.csv` or `.json` nutrition tables directly in the app via **Settings → Food Database Catalog**. See [DATA_LICENSES.md](./DATA_LICENSES.md) for the full list of upstream open nutrition datasets and attributions.

---

## Testing instance on srv

Test instance of this fork on the srv Mac, deployed by PilarJ/server-tools `manage_repos` from the `testing` branch
(`main` plus the PRs labelled `na-testing`). `opencalory.pilarj.cz` is a testing domain (there is no live production web; decisions of Jakub, 2026-12-03 and 2026-12-06). The older instance there is the upstream image deployed
by PilarJ/opencalory-deploy on `opencalory.pilarj.cz`, which this setup does not touch.

| | testing |
|---|---|
| manifest | `.deploys.yml` (`testing` instance owns the domain) |
| domain | `opencalory.pilarj.cz`, a testing domain. `install.sh` never registers it in the ingress; its first registration is done only by the guarded switch (`tunnel/switch_testing_domain.sh`). The data of the existing instance (volume of opencalory-deploy) must not be deleted or overwritten when switching; backup and verification are done by the runbook in [server-tools PR #315](https://github.com/PilarJ/server-tools/pull/315). This repo never touches that volume |
| browser data | IndexedDB (`openCaloryDB`) and the root service-worker scope belong to the origin, so the legacy app and testing share them on `opencalory.pilarj.cz`; a schema upgrade by testing survives an ingress rollback. Cutover runbook, before the ingress switch: (1) in every browser in use export the data with the in-app JSON backup; (2) switch the ingress only through the guarded migration, `install.sh` never writes the ingress; (3) after the switch restore the backup in the same browser and verify record counts against the export; (4) before a rollback export again, then unregister the service worker and clear site data, and restore the export into the legacy app. Data that was not exported must be treated as lost |
| port | `21180`, published on `127.0.0.1` only (registered in server-tools `tunnel/ports.md`) |
| compose | `docker-compose.testing.yml`, project `opencalory-testing` and container `openCalory-web-testing` (the names manage_repos derives from the repo name; scripts compare case-insensitively), own named volume `data` (SQLite), no host bind |
| scripts | `install.sh`/`update.sh` refuse any instance other than `testing`, any compose project other than `opencalory-testing` and any container other than `openCalory-web-testing` |
| access | HTTP Basic Auth in `src/proxy.ts` (`src/lib/testing-gate.ts`), shared testing login `pilartest`; 503 when credentials are missing; `X-Robots-Tag: noindex, nofollow` |
| env | checkout `.env` with only `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD` (see `.env.testing.example`) |
| external services | none: no `AI_*`, food-API keys, Turso, `SYNC_ACCESS_KEY` or `SHORTCUT_API_KEY` are passed, and `LOCAL_ONLY=true` is set, so AI scan, cloud sync and shortcuts answer 403 |
| backups | none, the data is disposable |

The gate is active only when `APP_INSTANCE=testing` (set by the testing compose file); local dev and production are unaffected.
Once testing is served on its public domain, set `OPENCALORY_PUBLIC_ORIGIN=https://opencalory.pilarj.cz` in the checkout `.env`.

## Development & Testing

```bash
npm run dev            # Start Next.js dev server (Turbopack)
npm test               # Run all Vitest unit & component tests
npm run test:watch     # Run Vitest in interactive watch mode
npm run lint           # Run ESLint
npm run build          # Build for production (bundles worker & verifies WASM assets)
npm run rust:fts-ranker # Rebuild public/wasm/fts-ranker.wasm from tools/fts-ranker (requires Rust + wasm32-unknown-unknown)
```

---

## Contributing

Contributions, bug reports, and feature ideas are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for development guidelines, core principles, and pull request expectations.

## License

The openCalory application source code is licensed under the [MIT License](./LICENSE).

The compiled food catalog artifacts (`food-catalog.db` / `food-catalog.db.gz`) combine open nutrition datasets (including Open Food Facts and OpenNutrition) and are distributed under the **Open Database License (ODbL-1.0)**; see [DATA_LICENSES.md](./DATA_LICENSES.md) for full dataset attributions and commercial API policies.
