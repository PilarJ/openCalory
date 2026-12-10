import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createClient, type InStatement } from '@libsql/client';
import { CATALOG_SCHEMA_SQL, foodItemToCatalogRow, type CatalogFoodInput, type CatalogManifest } from '@/lib/foods/catalog-schema';
import { deduplicateCatalogRecords } from '@/lib/foods/dedup';
import type { AdapterLoadOptions, CatalogAdapter } from './catalog-adapters/types';
import { usdaAdapter } from './catalog-adapters/usda';
import { openNutritionAdapter } from './catalog-adapters/opennutrition';
import { nationalTablesAdapter } from './catalog-adapters/national-tables';
import { menuStatOpenNoshAdapter } from './catalog-adapters/menustat-opennosh';
import { offFoodRepoAdapter } from './catalog-adapters/off-foodrepo';
import { curatedAdapter } from './catalog-adapters/curated';

const BATCH_SIZE = 400;

export interface CompileCatalogMeta {
  tier: 'core' | 'expanded';
  version: string;
  gzipOutPath?: string;
  manifestOutPath?: string;
}

const INSERT_FOOD_SQL = `INSERT INTO foods (
  id, barcode, source, accuracy_tier, region, category, name, brand, aliases,
  basis, serving_size, serving_unit, serving_weight_grams,
  calories, protein, carbs, fat, fiber, micronutrients_json, serving_options_json, search_rank
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ADAPTERS: CatalogAdapter[] = [
  usdaAdapter, openNutritionAdapter, nationalTablesAdapter, menuStatOpenNoshAdapter, offFoodRepoAdapter, curatedAdapter,
];

function atomicWrite(destPath: string, data: Buffer | string): void {
  fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true });
  const tmp = `${destPath}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, destPath);
}

export async function compileCatalogToSqlite(
  records: CatalogFoodInput[],
  outputDbPath: string,
  meta: CompileCatalogMeta
): Promise<CatalogManifest> {
  fs.mkdirSync(path.dirname(path.resolve(outputDbPath)), { recursive: true });
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const p = `${outputDbPath}${suffix}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const { foods, legacyAliases } = deduplicateCatalogRecords(records);
  const builtAt = new Date().toISOString();
  const client = createClient({ url: `file:${path.resolve(outputDbPath).replace(/\\/g, '/')}` });

  try {
    await client.execute('PRAGMA journal_mode = OFF');
    await client.execute('PRAGMA synchronous = OFF');
    await client.execute('PRAGMA temp_store = MEMORY');
    await client.executeMultiple(CATALOG_SCHEMA_SQL);

    for (let i = 0; i < foods.length; i += BATCH_SIZE) {
      const statements: InStatement[] = foods.slice(i, i + BATCH_SIZE).map((item) => {
        const r = foodItemToCatalogRow(item);
        return {
          sql: INSERT_FOOD_SQL,
          args: [
            r.id, r.barcode, r.source, r.accuracy_tier, r.region, r.category, r.name, r.brand, r.aliases,
            r.basis, r.serving_size, r.serving_unit, r.serving_weight_grams,
            r.calories, r.protein, r.carbs, r.fat, r.fiber, r.micronutrients_json, r.serving_options_json, r.search_rank,
          ],
        };
      });
      await client.batch(statements, 'write');
    }

    await client.execute(`INSERT INTO foods_fts(foods_fts) VALUES('rebuild')`);

    const aliasEntries = Array.from(legacyAliases.entries());
    for (let i = 0; i < aliasEntries.length; i += BATCH_SIZE) {
      await client.batch(
        aliasEntries.slice(i, i + BATCH_SIZE).map(([legacyId, canonicalId]) => ({
          sql: `INSERT OR REPLACE INTO food_id_aliases (legacy_id, canonical_id) VALUES (?, ?)`,
          args: [legacyId, canonicalId],
        })),
        'write'
      );
    }

    await client.batch(
      [
        ['version', meta.version], ['tier', meta.tier], ['built_at', builtAt],
        ['food_count', String(foods.length)], ['license', 'ODbL-1.0'],
      ].map(([k, v]) => ({ sql: `INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)`, args: [k, v] })),
      'write'
    );

    await client.execute(`INSERT INTO foods_fts(foods_fts) VALUES('optimize')`);
    await client.execute('ANALYZE');
    await client.execute('VACUUM');
  } finally {
    client.close();
  }

  const rawBuffer = fs.readFileSync(outputDbPath);
  const sha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  let gzipBytes = 0;
  if (meta.gzipOutPath) {
    const compressed = zlib.gzipSync(rawBuffer, { level: 9 });
    gzipBytes = compressed.byteLength;
    atomicWrite(meta.gzipOutPath, compressed);
  }

  const manifest: CatalogManifest = {
    version: meta.version, tier: meta.tier, sha256, builtAt,
    foodCount: foods.length, gzipBytes, rawBytes: rawBuffer.byteLength, license: 'ODbL-1.0',
  };
  if (meta.manifestOutPath) atomicWrite(meta.manifestOutPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function parseCliArgs(argv: string[]) {
  let tier: 'core' | 'expanded' = 'core';
  let csvPath: string | undefined;
  let outDir: string | undefined;
  let offlineOnly = false;
  let cacheDir = path.join(os.tmpdir(), 'opencalory-catalog-cache');

  for (const arg of argv) {
    if (arg.startsWith('--tier=')) {
      const val = arg.slice(7).trim().toLowerCase();
      if (val === 'core' || val === 'expanded') tier = val;
    } else if (arg.startsWith('--csv=')) csvPath = arg.slice(6).trim();
    else if (arg.startsWith('--out-dir=')) outDir = arg.slice(10).trim();
    else if (arg.startsWith('--cache-dir=')) cacheDir = arg.slice(12).trim();
    else if (arg === '--offline-only') offlineOnly = true;
  }

  const now = new Date();
  return {
    tier,
    csvPath,
    outDir: outDir ? path.resolve(outDir) : path.resolve(process.cwd(), tier === 'core' ? 'public/data' : 'data/catalog'),
    offlineOnly,
    cacheDir,
    version: `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, '0')}.${String(now.getUTCDate()).padStart(2, '0')}`,
  };
}

export async function runBuildFoodCatalogCli(argv: string[]): Promise<CatalogManifest> {
  const args = parseCliArgs(argv);
  console.log(`[food-db:build] Starting ${args.tier} catalog build (version=${args.version}, offlineOnly=${args.offlineOnly})`);
  console.log(`[food-db:build] Cache dir: ${args.cacheDir}\n[food-db:build] Output dir: ${args.outDir}`);

  const loadOpts: AdapterLoadOptions = {
    tier: args.tier, cacheDir: args.cacheDir, offlineOnly: args.offlineOnly, csvPath: args.csvPath, projectRoot: process.cwd(),
  };

  const allRecords: CatalogFoodInput[] = [];
  for (const adapter of ADAPTERS) {
    try {
      const loaded = await adapter.load(loadOpts);
      console.log(`[food-db:build] Adapter "${adapter.id}" contributed ${loaded.length} raw record(s).`);
      allRecords.push(...loaded);
    } catch (err) {
      console.warn(`[food-db:build] Adapter "${adapter.id}" failed and was skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`[food-db:build] Total raw records collected: ${allRecords.length}`);

  const tempDbPath = path.join(args.cacheDir, `food-catalog-${args.tier}.db`);
  const gzipOutPath = path.join(args.outDir, 'food-catalog.db.gz');
  const manifest = await compileCatalogToSqlite(allRecords, tempDbPath, {
    tier: args.tier, version: args.version, gzipOutPath, manifestOutPath: path.join(args.outDir, 'catalog-manifest.json'),
  });

  if (args.tier === 'expanded') fs.copyFileSync(tempDbPath, path.join(args.outDir, 'food-catalog.db'));

  const rawMb = (manifest.rawBytes / 1024 / 1024).toFixed(2);
  const gzMb = (manifest.gzipBytes / 1024 / 1024).toFixed(2);
  console.log(`[food-db:build] Compiled ${manifest.foodCount} deduplicated foods -> ${gzipOutPath} (${gzMb} MB gz, ${rawMb} MB raw, sha256=${manifest.sha256.slice(0, 12)}...)`);

  if (args.tier === 'core' && manifest.gzipBytes > 42 * 1024 * 1024) {
    console.warn(`[food-db:build] WARNING: Core .db.gz (${gzMb} MB) exceeds the 42 MB hard ceiling!`);
  } else if (args.tier === 'core' && manifest.gzipBytes > 35 * 1024 * 1024) {
    console.warn(`[food-db:build] WARNING: Core .db.gz (${gzMb} MB) exceeds the 35 MB target budget!`);
  }
  return manifest;
}

const isDirectCliRun =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] != null &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectCliRun) {
  runBuildFoodCatalogCli(process.argv.slice(2)).catch((err) => {
    console.error('[food-db:build] Build failed:', err);
    process.exit(1);
  });
}
