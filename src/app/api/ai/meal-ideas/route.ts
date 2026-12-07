import { NextResponse } from 'next/server';
import {
  getServerAiConfig,
  getServerAiTimeouts,
  callVisionChatCompletion,
  AiServiceError,
} from '@/lib/ai/openai-compat';
import {
  parseAiJsonResponse,
  AiMealIdeasResponseSchema,
  type AiMealIdea,
} from '@/lib/ai/schemas';
import { createProgressStreamResponse } from '@/lib/ai/progress-response';
import { wantsProgressStream, type AiProgressPhase } from '@/lib/ai/meal-scan-progress';
import { enrichMealItemsWithStaples } from '@/lib/foods/staples-search';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { requireRequestAuth } from '@/lib/auth/session';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import { runDiagnosedRoute } from '@/lib/server-diagnostics';

export const maxDuration = 240;

const CHUNK_EMIT_INTERVAL_MS = 120;
const CHUNK_EMIT_STEP = 4;
const KEEPALIVE_EMIT_INTERVAL_MS = 15_000;

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function sanitizeConstraintList(val: unknown, maxItems = 20, maxLen = 60): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= maxItems) break;
  }
  return result;
}

export async function POST(request: Request) {
  return runDiagnosedRoute('ai_meal_ideas', () => handlePost(request), {
    signal: request.signal,
  });
}

async function handlePost(request: Request) {
  const localOnlyError = requireNotServerLocalOnly();
  if (localOnlyError) return localOnlyError;

  const authError = await requireRequestAuth(request);
  if (authError) return authError;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { error: 'Request body must be a JSON object' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const {
    remaining,
    preferencePrompt,
    preference,
    dietaryPreferences,
    allergies,
    dietaryNote,
  } = body as {
    remaining?: unknown;
    preferencePrompt?: unknown;
    preference?: unknown;
    dietaryPreferences?: unknown;
    allergies?: unknown;
    dietaryNote?: unknown;
  };

  if (!remaining || typeof remaining !== 'object' || Array.isArray(remaining)) {
    return NextResponse.json(
      { error: 'Missing or invalid remaining macros object' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const rem = remaining as Record<string, unknown>;
  if (
    !isFiniteNumber(rem.calories) ||
    !isFiniteNumber(rem.protein) ||
    !isFiniteNumber(rem.carbs) ||
    !isFiniteNumber(rem.fat) ||
    (rem.fiber !== undefined && rem.fiber !== null && !isFiniteNumber(rem.fiber))
  ) {
    return NextResponse.json(
      {
        error:
          'Invalid remaining macros: calories, protein, carbs, fat (and optional fiber) must be finite numbers',
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const safeRemaining = {
    calories: Math.max(0, Math.round(rem.calories)),
    protein: Math.max(0, Math.round(rem.protein * 10) / 10),
    carbs: Math.max(0, Math.round(rem.carbs * 10) / 10),
    fat: Math.max(0, Math.round(rem.fat * 10) / 10),
    fiber: isFiniteNumber(rem.fiber) ? Math.max(0, Math.round(rem.fiber * 10) / 10) : 0,
  };

  const rawPref =
    typeof preferencePrompt === 'string'
      ? preferencePrompt
      : typeof preference === 'string'
        ? preference
        : '';
  const trimmedPreference = rawPref.trim();
  const safeDietaryPreferences = sanitizeConstraintList(dietaryPreferences);
  const safeAllergies = sanitizeConstraintList(allergies);
  const safeDietaryNote =
    typeof dietaryNote === 'string' ? dietaryNote.trim().slice(0, 300) : '';

  const config = getServerAiConfig();
  if (!config.isConfigured) {
    return NextResponse.json(
      { error: 'AI service is not configured. Please set server environment variables.' },
      { status: 503, headers: NO_STORE_HEADERS }
    );
  }

  const promptText = [
    'Output JSON immediately without extended thinking.',
    `Generate 3 to 4 practical, delicious whole-food and Filipino-friendly meal ideas tailored to fit this remaining daily macro budget: ${safeRemaining.calories} kcal, ${safeRemaining.protein}g protein, ${safeRemaining.carbs}g carbs, ${safeRemaining.fat}g fat, ${safeRemaining.fiber}g fiber.`,
    safeDietaryPreferences.length > 0
      ? `STRICT DIETARY PREFERENCES (MUST follow for EVERY meal idea and ingredient — NEVER violate): ${safeDietaryPreferences.join(', ')}.`
      : '',
    safeAllergies.length > 0
      ? `STRICT ALLERGIES & EXCLUSIONS (CRITICAL SAFETY CONSTRAINT — NEVER include these ingredients, derivatives, sauces, or garnishes in ANY meal idea): ${safeAllergies.join(', ')}.`
      : '',
    safeDietaryNote
      ? `STRICT DIETARY NOTE (MUST honor in EVERY meal idea): "${safeDietaryNote}".`
      : '',
    trimmedPreference
      ? `USER PREFERENCE / PANTRY NOTES (honor closely): "${trimmedPreference}".`
      : 'Include a practical mix of high-protein lutong bahay / Filipino-friendly staples and quick whole-food meals.',
    'Decompose each meal idea into non-overlapping whole-food/ingredient components with realistic gram weights so the summed items closely fit the remaining macro budget.',
    'For each idea provide: title (non-empty string), prepMinutes (number >= 0), summary (short 1-sentence description), and items[] where each item MUST have name, grams (>0), per100g (calories, protein, carbs, fat, fiber in g), and microsPer100g (sodiumMg, potassiumMg, calciumMg, ironMg, magnesiumMg, zincMg, vitaminAMcg, vitaminCMg, vitaminDMcg, vitaminB6Mg, vitaminB12Mcg, folateMcg, sugarG, addedSugarG, saturatedFatG, cholesterolMg, caffeineMg, alcoholG per 100g).',
    'Always estimate non-zero vitamins, minerals, and extended nutrients (sugarG, addedSugarG, saturatedFatG, cholesterolMg, caffeineMg, alcoholG) in microsPer100g; only omit keys equal to 0.',
    'Return ONLY compact JSON matching this schema:',
    '{"ideas":[{"title":"Chicken Adobo & Garlic Rice Bowl","prepMinutes":15,"summary":"Savory high-protein chicken breast adobo with steamed rice.","items":[{"name":"Chicken Breast, Cooked","grams":180,"per100g":{"calories":165,"protein":31,"carbs":0,"fat":3.6,"fiber":0},"microsPer100g":{"sodiumMg":74,"potassiumMg":256,"ironMg":1,"vitaminB6Mg":0.6,"saturatedFatG":1,"cholesterolMg":85}}]}]}',
  ]
    .filter(Boolean)
    .join('\n');

  const runMealIdeas = async (
    emit?: (phase: AiProgressPhase, chunks?: number, message?: string) => void
  ) => {
    let lastChunkEmitAt = 0;
    let lastEmittedChunks = 0;
    let latestChunks = 0;
    let lastKeepaliveAt = 0;

    const rawAiOutput = await callVisionChatCompletion(
      [
        {
          role: 'user',
          content: promptText,
        },
      ],
      {
        temperature: 0.3,
        maxTokens: 3000,
        signal: request.signal,
        ...(emit
          ? {
              stream: true,
              onPhase: (phase: AiProgressPhase) => {
                if (phase === 'receiving_output') {
                  return;
                }
                if (phase === 'provider_connected') {
                  lastKeepaliveAt = Date.now();
                }
                if (phase === 'finalizing' && latestChunks > lastEmittedChunks) {
                  lastEmittedChunks = latestChunks;
                  emit('receiving_output', latestChunks);
                }
                emit(phase);
              },
              onActivity: () => {
                if (latestChunks > 0) return;
                const now = Date.now();
                if (now - lastKeepaliveAt >= KEEPALIVE_EMIT_INTERVAL_MS) {
                  lastKeepaliveAt = now;
                  emit('provider_connected');
                }
              },
              onChunk: ({ chunks }: { chunks: number; bytes: number }) => {
                latestChunks = chunks;
                const now = Date.now();
                if (
                  chunks === 1 ||
                  chunks - lastEmittedChunks >= CHUNK_EMIT_STEP ||
                  now - lastChunkEmitAt >= CHUNK_EMIT_INTERVAL_MS
                ) {
                  lastEmittedChunks = chunks;
                  lastChunkEmitAt = now;
                  emit('receiving_output', chunks);
                }
              },
            }
          : {}),
      }
    );

    try {
      const parsed = parseAiJsonResponse(rawAiOutput, AiMealIdeasResponseSchema);
      const enrichedIdeas: AiMealIdea[] = await Promise.all(
        parsed.ideas.map(async (idea) => ({
          ...idea,
          items: await enrichMealItemsWithStaples(idea.items),
        }))
      );
      return { ideas: enrichedIdeas };
    } catch (err: unknown) {
      if (err instanceof AiServiceError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : 'Failed to generate meal ideas';
      throw new AiServiceError(message, 422);
    }
  };

  if (wantsProgressStream(request)) {
    return createProgressStreamResponse((emit) => runMealIdeas(emit), {
      timeoutMs: getServerAiTimeouts().overallTimeoutMs,
    });
  }

  try {
    const result = await runMealIdeas();
    return NextResponse.json(result, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err: unknown) {
    if (err instanceof AiServiceError) {
      return NextResponse.json(
        { error: err.message },
        { status: err.status, headers: NO_STORE_HEADERS }
      );
    }
    const message = err instanceof Error ? err.message : 'Failed to generate meal ideas';
    return NextResponse.json(
      { error: message },
      { status: 422, headers: NO_STORE_HEADERS }
    );
  }
}
