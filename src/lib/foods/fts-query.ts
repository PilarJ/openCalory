import type { CatalogFoodRow } from '@/lib/foods/catalog-schema';
import { rankCandidatesWasm } from '@/lib/foods/fts-ranker-wasm';

export const FTS_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

export const PREP_MODIFIERS = new Set([
  'grilled', 'steamed', 'boiled', 'baked', 'roasted', 'fried', 'pan', 'seared', 'sauteed',
  'poached', 'scrambled', 'mashed', 'cooked', 'raw', 'fresh', 'organic', 'boneless', 'skinless',
  'fillet', 'sliced', 'chopped', 'diced', 'minced', 'shredded', 'grated', 'plain', 'extra',
  'virgin', 'light', 'lean', 'trimmed', 'peeled', 'dry', 'uncooked',
]);

const SUBPART_PENALTY_TOKENS = new Set([
  'yolk', 'white', 'whites', 'dried', 'powder', 'powdered', 'dehydrated', 'shell', 'substitute',
  'frozen', 'pasteurized', 'peel', 'skin', 'leaves', 'leaf', 'bran', 'germ', 'flour', 'starch',
  'juice', 'syrup', 'baby', 'infant', 'formula',
]);

export interface CandidateRow { row: CatalogFoodRow; bm25: number; }

export function tokenizeQuery(raw: string): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const cleaned = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/(?<=[\p{L}\p{N}])['’]s\b/giu, ' ');
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const token of cleaned.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (FTS_OPERATORS.has(token.toUpperCase())) continue;
    const lower = token.toLowerCase();
    if (!lower || seen.has(lower)) continue;
    seen.add(lower);
    tokens.push(lower);
    if (tokens.length >= 12) break;
  }
  return tokens;
}

export function sanitizeFtsQuery(raw: string): string {
  const tokens = tokenizeQuery(raw);
  return tokens.length === 0 ? '' : tokens.map((t) => `"${t}"*`).join(' ');
}

export function rowRecordToCatalogFoodRow(row: Record<string, unknown>): CatalogFoodRow {
  return {
    rowid: Number(row.rowid ?? 0),
    id: String(row.id ?? ''),
    barcode: row.barcode == null ? null : String(row.barcode),
    source: String(row.source ?? 'catalog'),
    accuracy_tier: Number(row.accuracy_tier ?? 4),
    region: String(row.region ?? 'GLOBAL'),
    category: String(row.category ?? ''),
    name: String(row.name ?? ''),
    brand: String(row.brand ?? ''),
    aliases: String(row.aliases ?? ''),
    basis: String(row.basis ?? 'per100g'),
    serving_size: Number(row.serving_size ?? 100),
    serving_unit: String(row.serving_unit ?? 'g'),
    serving_weight_grams: row.serving_weight_grams == null ? null : Number(row.serving_weight_grams),
    calories: Number(row.calories ?? 0),
    protein: Number(row.protein ?? 0),
    carbs: Number(row.carbs ?? 0),
    fat: Number(row.fat ?? 0),
    fiber: Number(row.fiber ?? 0),
    micronutrients_json: String(row.micronutrients_json ?? '{}'),
    serving_options_json: String(row.serving_options_json ?? '[]'),
    search_rank: Number(row.search_rank ?? 0),
  };
}

export const FTS_CANDIDATE_QUERY_SQL = `WITH top_ids AS (
  SELECT rowid, bm25(foods_fts, 10.0, 5.0, 4.0, 1.0) AS fts_bm25
  FROM foods_fts
  WHERE foods_fts MATCH ?
  ORDER BY fts_bm25 ASC
  LIMIT ?
)
SELECT f.rowid, f.*, t.fts_bm25
FROM top_ids t
JOIN foods f ON f.rowid = t.rowid
ORDER BY (t.fts_bm25 - (f.search_rank * 0.05) + (f.accuracy_tier * 1.2)) ASC
LIMIT ?`;

export const ftsInnerCandidateLimit = (fetchLimit: number): number => Math.max(fetchLimit * 2, 200);

export function buildFtsMatchPlan(tokens: readonly string[]): string[] {
  const plan: string[] = [tokens.map((t) => `"${t}"*`).join(' ')];
  if (tokens.length < 2 && !tokens.some((t) => t.length >= 4)) return plan;

  const coreTokens = tokens.filter((t) => !PREP_MODIFIERS.has(t));
  if (coreTokens.length > 0 && coreTokens.length < tokens.length) plan.push(coreTokens.map((t) => `"${t}"*`).join(' '));

  const uniquePrefixes = Array.from(new Set(tokens.map((t) => (t.length >= 3 ? t.slice(0, 3) : t))));
  plan.push(uniquePrefixes.map((t) => `"${t}"*`).join(' '));

  if (tokens.length >= 2) {
    plan.push(tokens.map((t) => `"${t}"*`).join(' OR '));
    if (uniquePrefixes.length >= 2) plan.push(uniquePrefixes.map((t) => `"${t}"*`).join(' OR '));
  }
  return plan;
}

// Reusable 3-row rolling scratch buffers for zero-allocation Damerau-Levenshtein
let dlRowCap = 64;
let dlPrev2 = new Int32Array(dlRowCap);
let dlPrev1 = new Int32Array(dlRowCap);
let dlCurr = new Int32Array(dlRowCap);

function damerauLevenshteinCore(a: string, b: string, bounded2: boolean): number {
  const la = a.length, lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  if (bounded2 && Math.abs(la - lb) > 2) return 3;

  if (lb + 1 > dlRowCap) {
    dlRowCap = Math.max(lb + 1, dlRowCap * 2);
    dlPrev2 = new Int32Array(dlRowCap);
    dlPrev1 = new Int32Array(dlRowCap);
    dlCurr = new Int32Array(dlRowCap);
  }
  let prev2 = dlPrev2, prev1 = dlPrev1, curr = dlCurr;
  for (let j = 0; j <= lb; j++) prev1[j] = j;
  let prev1Min = 0;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let currMin = i;
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= lb; j++) {
      const bj = b.charCodeAt(j - 1);
      let val = prev1[j] + 1;
      const ins = curr[j - 1] + 1;
      if (ins < val) val = ins;
      const sub = prev1[j - 1] + (ai === bj ? 0 : 1);
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
        const trans = prev2[j - 2] + 1;
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < currMin) currMin = val;
    }
    if (bounded2 && prev1Min > 2 && currMin > 2) return 3;
    prev1Min = currMin;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[lb];
}

export const damerauLevenshtein = (a: string, b: string): number => damerauLevenshteinCore(a, b, false);

export function normalizeForScoring(text: string): string {
  const len = text.length;
  if (len === 0) return '';
  let pureAscii = true;
  for (let i = 0; i < len; i++) { if (text.charCodeAt(i) >= 0x80) { pureAscii = false; break; } }
  if (pureAscii) {
    const lower = text.toLowerCase();
    let out = '', i = 0;
    while (i < len) {
      let c = lower.charCodeAt(i);
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
        const start = i++;
        while (i < len) {
          c = lower.charCodeAt(i);
          if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) i++;
          else break;
        }
        out = out.length > 0 ? `${out} ${lower.slice(start, i)}` : lower.slice(start, i);
      } else i++;
    }
    return out;
  }
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function bestTokenMatchScore(queryToken: string, fieldTokens: string[]): number {
  let best = 0;
  const qLen = queryToken.length;
  for (let i = 0; i < fieldTokens.length; i++) {
    const ft = fieldTokens[i];
    if (ft === queryToken) return 1.0;
    const fLen = ft.length;
    if (
      (fLen === qLen + 1 && ft.charCodeAt(qLen) === 115 && ft.startsWith(queryToken)) ||
      (qLen === fLen + 1 && queryToken.charCodeAt(fLen) === 115 && queryToken.startsWith(ft))
    ) {
      if (0.96 > best) best = 0.96;
      continue;
    }
    if (ft.startsWith(queryToken)) {
      const s = 0.45 + 0.4 * (qLen / fLen);
      if (s > best) best = s;
      continue;
    }
    if (qLen >= 4 && Math.abs(fLen - qLen) <= 2) {
      const dist = damerauLevenshteinCore(queryToken, ft, true);
      if (dist === 1 && 0.82 > best) best = 0.82;
      else if (dist === 2 && qLen >= 5 && 0.58 > best) best = 0.58;
    }
  }
  return best;
}

function hasExactWholeWordInTokens(qt: string, tokens: string[]): boolean {
  const qLen = qt.length;
  const trimS = qLen > 3 && qt.charCodeAt(qLen - 1) === 115;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === qt) return true;
    if (t.length === qLen + 1 && t.charCodeAt(qLen) === 115 && t.startsWith(qt)) return true;
    if (trimS && t.length === qLen - 1 && qt.startsWith(t)) return true;
  }
  return false;
}

function scoreCandidatePrecomp(
  candidate: CandidateRow,
  queryTokens: string[],
  queryTokenSet: Set<string>,
  queryNorm: string,
  regionUpper: string | undefined
): number {
  const { row, bm25 } = candidate;
  const nameNorm = normalizeForScoring(row.name);
  const nameTokens = nameNorm ? nameNorm.split(' ') : [];
  const brandNorm = row.brand ? normalizeForScoring(row.brand) : '';
  const brandTokens = brandNorm ? brandNorm.split(' ') : [];

  const aliasParts: string[] = [];
  const aliasTokens: string[] = [];
  if (row.aliases) {
    for (const part of row.aliases.split('|')) {
      const norm = normalizeForScoring(part);
      if (norm) {
        aliasParts.push(norm);
        for (const tok of norm.split(' ')) aliasTokens.push(tok);
      }
    }
  }

  let score = Math.min(Math.max(-bm25, 0), 40);
  const qtLen = queryTokens.length;

  let allQueryTokensExactInName = qtLen > 0;
  for (let i = 0; i < qtLen && allQueryTokensExactInName; i++) {
    if (!hasExactWholeWordInTokens(queryTokens[i], nameTokens)) allQueryTokensExactInName = false;
  }

  let bestAliasPrecision = 0;
  let exactAliasMatch = false;
  for (let i = 0; i < aliasParts.length; i++) {
    const aliasPart = aliasParts[i];
    if (aliasPart === queryNorm) exactAliasMatch = true;
    if (qtLen > 0) {
      const aTokens = aliasPart.split(' ');
      let allInAlias = true;
      for (let j = 0; j < qtLen; j++) {
        if (!hasExactWholeWordInTokens(queryTokens[j], aTokens)) { allInAlias = false; break; }
      }
      if (allInAlias) {
        const precision = Math.min(1, qtLen / Math.max(aTokens.length, 1));
        if (precision > bestAliasPrecision) bestAliasPrecision = precision;
      }
    }
  }

  if (nameNorm === queryNorm) {
    score += 140;
  } else if (exactAliasMatch) {
    score += 105;
  } else if (bestAliasPrecision > 0 && !allQueryTokensExactInName) {
    score += 25 + 65 * bestAliasPrecision;
  } else if (allQueryTokensExactInName) {
    const namePrecision = Math.min(1, qtLen / Math.max(nameTokens.length, 1));
    score += Math.max(25 + 50 * namePrecision, bestAliasPrecision > 0 ? 25 + 65 * bestAliasPrecision : 0);
    if (
      nameNorm.startsWith(`${queryNorm} `) ||
      row.name.toLowerCase().startsWith(`${queryNorm},`) ||
      (nameTokens.length > 0 && qtLen === 1 && (nameTokens[0] === queryTokens[0] || nameTokens[0] === `${queryTokens[0]}s`))
    ) score += 20;
    if (qtLen === 1 && nameTokens.includes('whole')) score += 35;
  } else if (nameNorm.startsWith(queryNorm)) {
    score += 18;
  }

  for (let i = 0; i < nameTokens.length; i++) {
    if (SUBPART_PENALTY_TOKENS.has(nameTokens[i]) && !queryTokenSet.has(nameTokens[i])) score -= 32;
  }

  let matchedCount = 0;
  let tokenScoreSum = 0;
  for (let i = 0; i < qtLen; i++) {
    const qt = queryTokens[i];
    const best = Math.max(
      bestTokenMatchScore(qt, nameTokens),
      aliasTokens.length > 0 ? bestTokenMatchScore(qt, aliasTokens) * 0.9 : 0,
      brandTokens.length > 0 ? bestTokenMatchScore(qt, brandTokens) * 0.75 : 0
    );
    tokenScoreSum += best;
    if (best >= 0.55) matchedCount++;
  }

  score += tokenScoreSum * 28 + (qtLen > 0 ? (matchedCount / qtLen) * 30 : 0);
  if (matchedCount === qtLen && qtLen > 0) score += 25;
  score += row.accuracy_tier === 1 ? 24 : row.accuracy_tier === 2 ? 14 : row.accuracy_tier === 3 ? 6 : 0;
  score += Math.min(Math.max(row.search_rank, 0), 100) * 0.35;
  if (regionUpper && row.region.toUpperCase() === regionUpper) score += 14;
  return score - Math.min(row.name.length, 90) * 0.08;
}

export function scoreCandidate(candidate: CandidateRow, queryTokens: string[], queryNorm: string, region?: string): number {
  return scoreCandidatePrecomp(candidate, queryTokens, new Set(queryTokens), queryNorm, region ? region.trim().toUpperCase() : undefined);
}

export function rankCandidatesJs(
  candidates: Iterable<CandidateRow>,
  queryTokens: string[],
  options?: { limit?: number; region?: string }
): CatalogFoodRow[] {
  const limit = Math.max(1, Math.min(100, Math.round(options?.limit ?? 20)));
  if (Number.isNaN(limit)) return [];
  const list = Array.isArray(candidates) ? candidates : Array.from(candidates);
  const n = list.length;
  if (n === 0) return [];

  const queryNorm = queryTokens.join(' ');
  const queryTokenSet = new Set(queryTokens);
  const regionUpper = options?.region ? options.region.trim().toUpperCase() : undefined;
  const scored = new Array<{ candidate: CandidateRow; score: number }>(n);
  for (let i = 0; i < n; i++) {
    scored[i] = { candidate: list[i], score: scoreCandidatePrecomp(list[i], queryTokens, queryTokenSet, queryNorm, regionUpper) };
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.candidate.row.accuracy_tier !== b.candidate.row.accuracy_tier) {
      return a.candidate.row.accuracy_tier - b.candidate.row.accuracy_tier;
    }
    if (b.candidate.row.search_rank !== a.candidate.row.search_rank) {
      return b.candidate.row.search_rank - a.candidate.row.search_rank;
    }
    return a.candidate.row.name.length - b.candidate.row.name.length;
  });
  const take = Math.min(n, limit);
  const out = new Array<CatalogFoodRow>(take);
  for (let i = 0; i < take; i++) out[i] = scored[i].candidate.row;
  return out;
}

export function rankCandidates(
  candidates: Iterable<CandidateRow>,
  queryTokens: string[],
  options?: { limit?: number; region?: string }
): CatalogFoodRow[] {
  const limit = Math.max(1, Math.min(100, Math.round(options?.limit ?? 20)));
  if (Number.isNaN(limit)) return [];
  const list = Array.isArray(candidates) ? candidates : Array.from(candidates);
  if (list.length === 0) return [];
  return rankCandidatesWasm(list, queryTokens, limit, options?.region) ?? rankCandidatesJs(list, queryTokens, options);
}
