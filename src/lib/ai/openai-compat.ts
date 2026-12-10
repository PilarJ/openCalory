import { createHash } from 'crypto';
import { logDiagnostic, outcomeFromHttpStatus } from '@/lib/server-diagnostics';
import { AiServiceError } from './ai-service-error';
import { readCompletionStream } from './completion-stream';
import type { AiProgressPhase } from './meal-scan-progress';

export { AiServiceError };

export interface AiCandidate { apiKey: string; model: string; keyIndex: number; modelIndex: number; }
export interface ServerAiConfig {
  isConfigured: boolean; baseUrl: string; apiKey: string; apiKeys: string[];
  model: string; models: string[]; candidates: AiCandidate[]; customHeaders: Record<string, string>;
}
export interface CallVisionOptions {
  timeoutMs?: number; pingTimeoutMs?: number; skipPing?: boolean; responseFormat?: boolean;
  enableCache?: boolean; temperature?: number; maxTokens?: number; signal?: AbortSignal;
  stream?: boolean; stallTimeoutMs?: number; initialTimeoutMs?: number; noRetry?: boolean;
  onPhase?: (phase: AiProgressPhase) => void;
  onChunk?: (info: { chunks: number; bytes: number }) => void;
  onActivity?: () => void;
}
export interface VisionCompletionResult { content: string; model: string; keyIndex: number; }
export interface ServerAiTimeouts { overallTimeoutMs: number; inactivityTimeoutMs: number; }

export const DEFAULT_AI_OVERALL_TIMEOUT_MS = 240_000;
export const DEFAULT_AI_INACTIVITY_TIMEOUT_MS = 55_000;
export const MIN_AI_TIMEOUT_MS = 5_000;

const AI_CACHE_MAX_ENTRIES = 64;
const AI_CACHE_TTL_MS = 5 * 60 * 1000;
const PING_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_PING_TIMEOUT_MS = 4500;
const TRANSIENT_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
const MAX_TRANSIENT_RETRIES = 2;
const INITIAL_RETRY_DELAY_MS = 350;
const MAX_SERVER_RETRY_DELAY_MS = 4000;

const unsupportedJsonFormatModels = new Set<string>();
const unsupportedReasoningEffortModels = new Set<string>();
const unsupportedStreamModels = new Set<string>();
const inFlightRequests = new Map<string, Promise<string>>();
const responseCache = new Map<string, { value: string; expiresAt: number }>();
const candidateHealthCache = new Map<string, { healthy: boolean; expiresAt: number }>();

let cachedCustomHeadersRaw: string | undefined;
let cachedCustomHeadersParsed: Record<string, string> = {};

export function clearAiRuntimeCaches(): void {
  unsupportedJsonFormatModels.clear();
  unsupportedReasoningEffortModels.clear();
  unsupportedStreamModels.clear();
  inFlightRequests.clear();
  responseCache.clear();
  candidateHealthCache.clear();
}

export function sanitizeError(message: string, apiKeyOrKeys?: string | string[], customHeaders?: Record<string, string>): string {
  if (!message) return '';
  let out = message;
  const keys = Array.isArray(apiKeyOrKeys) ? apiKeyOrKeys : apiKeyOrKeys ? [apiKeyOrKeys] : [];
  for (const key of keys) {
    if (typeof key === 'string' && key.trim()) out = out.replaceAll(key.trim(), '[REDACTED]');
  }
  if (customHeaders) {
    for (const val of Object.values(customHeaders)) {
      if (typeof val === 'string' && val.trim().length >= 6) out = out.replaceAll(val.trim(), '[REDACTED]');
    }
  }
  return out;
}

export function normalizeChatEndpoint(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  return clean.endsWith('/chat/completions') ? clean : `${clean}/chat/completions`;
}

const parseCsvEnv = (raw: string | undefined): string[] =>
  raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];

export function getServerAiConfig(): ServerAiConfig {
  const baseUrl = process.env.AI_BASE_URL?.trim() || '';
  const apiKeys = Array.from(new Set([process.env.AI_API_KEY?.trim() || '', ...parseCsvEnv(process.env.AI_FALLBACK_API_KEYS)].filter(Boolean)));
  const models = Array.from(new Set([process.env.AI_MODEL?.trim() || '', ...parseCsvEnv(process.env.AI_FALLBACK_MODELS)].filter(Boolean)));
  const candidates: AiCandidate[] = [];
  apiKeys.forEach((apiKey, keyIndex) => models.forEach((model, modelIndex) => candidates.push({ apiKey, model, keyIndex, modelIndex })));

  const rawHeaders = process.env.AI_CUSTOM_HEADERS;
  if (rawHeaders !== cachedCustomHeadersRaw) {
    cachedCustomHeadersRaw = rawHeaders;
    cachedCustomHeadersParsed = {};
    if (rawHeaders) {
      try {
        const parsed = JSON.parse(rawHeaders);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cachedCustomHeadersParsed = parsed as Record<string, string>;
      } catch { /* ignore malformed JSON */ }
    }
  }
  return {
    isConfigured: Boolean(baseUrl && candidates.length > 0),
    baseUrl, apiKey: apiKeys[0] || '', apiKeys, model: models[0] || '', models, candidates,
    customHeaders: { ...cachedCustomHeadersParsed },
  };
}

function parseTimeoutEnvMs(raw: string | undefined, fallbackMs: number): number {
  const n = raw?.trim() ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.max(MIN_AI_TIMEOUT_MS, Math.round(n)) : fallbackMs;
}

export function getServerAiTimeouts(): ServerAiTimeouts {
  return {
    overallTimeoutMs: parseTimeoutEnvMs(process.env.AI_OVERALL_TIMEOUT_MS, DEFAULT_AI_OVERALL_TIMEOUT_MS),
    inactivityTimeoutMs: parseTimeoutEnvMs(process.env.AI_INACTIVITY_TIMEOUT_MS, DEFAULT_AI_INACTIVITY_TIMEOUT_MS),
  };
}

const isGeminiReasoningCandidate = (baseUrl: string, model: string): boolean =>
  baseUrl.toLowerCase().includes('generativelanguage.googleapis.com') || /gemini/i.test(model);

const formatDiagnosticAttempt = (c: AiCandidate, cfg: ServerAiConfig): string =>
  `k${c.keyIndex + 1}:${sanitizeError(c.model, cfg.apiKeys, cfg.customHeaders).replace(/[^a-zA-Z0-9_.:/-]/g, '_')}`.slice(0, 32);

function extractTransportCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; cause?: { code?: unknown }; name?: unknown };
  const raw = e.cause?.code ?? e.code ?? e.name;
  return typeof raw === 'string' ? raw.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64) || undefined : undefined;
}

interface StreamWatchdog { signal: AbortSignal; switchToStallWatchdog: () => void; resetStallTimer: () => void; dispose: () => void; }

function createStreamWatchdog(params: {
  initialTimeoutMs?: number; stallTimeoutMs: number; hardCapMs: number; externalSignal?: AbortSignal;
}): StreamWatchdog {
  const controller = new AbortController();
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let hardCapTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clear = (t: ReturnType<typeof setTimeout> | null) => { if (t !== null) clearTimeout(t); return null; };
  const clearAll = () => { initialTimer = clear(initialTimer); stallTimer = clear(stallTimer); hardCapTimer = clear(hardCapTimer); };
  const abortWith = (reason: unknown) => { if (!controller.signal.aborted) controller.abort(reason); };
  const onExternalAbort = () => {
    clearAll();
    abortWith(params.externalSignal?.reason ?? new AiServiceError('AI completion request aborted', 499));
  };

  if (params.externalSignal) {
    if (params.externalSignal.aborted) onExternalAbort();
    else params.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (!controller.signal.aborted) {
    hardCapTimer = setTimeout(() => { clearAll(); abortWith(new AiServiceError('AI request exceeded maximum duration', 504)); }, params.hardCapMs);
    if (params.initialTimeoutMs !== undefined) {
      initialTimer = setTimeout(() => { initialTimer = clear(initialTimer); abortWith(new AiServiceError('AI provider timed out before responding', 504)); }, params.initialTimeoutMs);
    }
  }
  const resetStallTimer = () => {
    if (disposed || controller.signal.aborted) return;
    stallTimer = clear(stallTimer);
    stallTimer = setTimeout(() => { stallTimer = null; abortWith(new AiServiceError('AI stream stalled without receiving new data', 504)); }, params.stallTimeoutMs);
  };
  return {
    signal: controller.signal,
    switchToStallWatchdog: () => { initialTimer = clear(initialTimer); resetStallTimer(); },
    resetStallTimer,
    dispose: () => { disposed = true; clearAll(); params.externalSignal?.removeEventListener('abort', onExternalAbort); },
  };
}

function parseRetryAfterMs(headers: Headers | undefined, fallbackMs: number, maxMs: number): number {
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : null;
  if (raw) {
    const sec = Number(raw.trim());
    if (Number.isFinite(sec) && sec > 0) return Math.min(maxMs, Math.max(250, Math.round(sec * 1000)));
    const delta = Date.parse(raw) - Date.now();
    if (Number.isFinite(delta) && delta > 0) return Math.min(maxMs, Math.max(250, delta));
  }
  return Math.min(maxMs, fallbackMs);
}

function isRetryableFetchError(err: unknown, externalSignal?: AbortSignal): boolean {
  if (externalSignal?.aborted) return false;
  if (err instanceof AiServiceError && err.status === 504) return true;
  if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) return true;
  if (err instanceof Error) {
    return err.name === 'TimeoutError' || err.name === 'AbortError' || err.name === 'TypeError' ||
      /timeout|timed out|network|fetch failed|econnreset|etimedout/i.test(err.message);
  }
  return false;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildAbortSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const tSig = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return tSig;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([tSig, externalSignal]);
  const c = new AbortController();
  const fwd = () => c.abort();
  if (externalSignal.aborted || tSig.aborted) { c.abort(); return c.signal; }
  externalSignal.addEventListener('abort', fwd, { once: true });
  tSig.addEventListener('abort', fwd, { once: true });
  return c.signal;
}

const buildCacheKey = (endpoint: string, models: string[], messages: unknown[], responseFormat?: boolean, temperature?: number, maxTokens?: number): string =>
  createHash('sha256').update(JSON.stringify({ endpoint, models, messages, responseFormat: responseFormat !== false, temperature, maxTokens })).digest('hex');

function getCachedCompletion(key: string): string | null {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { responseCache.delete(key); return null; }
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry.value;
}

function setCachedCompletion(key: string, value: string): void {
  if (responseCache.has(key)) responseCache.delete(key);
  else if (responseCache.size >= AI_CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest !== undefined) responseCache.delete(oldest);
  }
  responseCache.set(key, { value, expiresAt: Date.now() + AI_CACHE_TTL_MS });
}

const getCandidateHealthKey = (endpoint: string, c: AiCandidate): string => `${endpoint}|${c.keyIndex}|${c.model}`;
const setCandidateHealth = (endpoint: string, c: AiCandidate, healthy: boolean) =>
  candidateHealthCache.set(getCandidateHealthKey(endpoint, c), { healthy, expiresAt: Date.now() + PING_CACHE_TTL_MS });

function getCachedHealthyCandidates(endpoint: string, candidates: AiCandidate[]): AiCandidate[] | null {
  const now = Date.now();
  const healthy: AiCandidate[] = [];
  for (const c of candidates) {
    const entry = candidateHealthCache.get(getCandidateHealthKey(endpoint, c));
    if (!entry || now > entry.expiresAt) return null;
    if (entry.healthy) healthy.push(c);
  }
  return healthy.length > 0 ? healthy : null;
}

async function pingAndSelectCandidates(
  endpoint: string, config: ServerAiConfig, pingTimeoutMs: number, externalSignal?: AbortSignal
): Promise<AiCandidate[]> {
  const cached = getCachedHealthyCandidates(endpoint, config.candidates);
  if (cached) return cached;
  const { candidates, apiKeys, customHeaders } = config;
  return new Promise<AiCandidate[]>((resolve, reject) => {
    const settled = new Array<boolean>(candidates.length).fill(false);
    const ok = new Array<boolean>(candidates.length).fill(false);
    const errors = new Array<string>(candidates.length).fill('');
    let done = false;
    const tryResolveEarly = () => {
      if (done) return;
      for (let i = 0; i < candidates.length; i++) {
        if (!settled[i]) return;
        if (ok[i]) { done = true; resolve(candidates.filter((_, idx) => ok[idx])); return; }
      }
      if (settled.every(Boolean)) {
        done = true;
        reject(new AiServiceError(`All AI fallback candidates unavailable: ${errors.find(Boolean) || 'All AI candidates failed health ping'}`, 503));
      }
    };
    candidates.forEach((c, idx) => {
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.apiKey}`, ...customHeaders },
        body: JSON.stringify({ model: c.model, messages: [{ role: 'user', content: 'OK' }], max_tokens: 1 }),
        signal: buildAbortSignal(pingTimeoutMs, externalSignal),
      })
        .then(async (res) => {
          if (res.ok) { setCandidateHealth(endpoint, c, true); ok[idx] = true; }
          else { setCandidateHealth(endpoint, c, false); errors[idx] = `(${res.status}) ${sanitizeError(await res.text().catch(() => res.statusText), apiKeys, customHeaders)}`; }
        })
        .catch((err: unknown) => { setCandidateHealth(endpoint, c, false); errors[idx] = sanitizeError(err instanceof Error ? err.message : String(err), apiKeys, customHeaders); })
        .finally(() => { settled[idx] = true; tryResolveEarly(); });
    });
  });
}

async function parseBufferedJsonContent(res: Response): Promise<string> {
  const content = (await res.json())?.choices?.[0]?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
      : null;
  if (text !== null && text.trim().length > 0) return text;
  throw new AiServiceError('AI returned empty message content', 502);
}

interface CandidateRequestFlags { useJsonFormat: boolean; useReasoningEffort: boolean; useStream: boolean; }
type OptionalFlagName = 'stream' | 'reasoning_effort' | 'response_format';

const FLAG_400_PATTERNS: ReadonlyArray<readonly [OptionalFlagName, keyof CandidateRequestFlags, RegExp]> = [
  ['reasoning_effort', 'useReasoningEffort', /(?<![\w-])reasoning(?:_effort)?(?![\w-])/i],
  ['response_format', 'useJsonFormat', /(?<![\w-])(?:response_format|json_object)(?![\w-])/i],
  ['stream', 'useStream', /(?<![\w-])stream(?:ing)?(?![\w-])/i],
];
const FLAG_FALLBACK_ORDER: ReadonlyArray<readonly [OptionalFlagName, keyof CandidateRequestFlags]> = [
  ['reasoning_effort', 'useReasoningEffort'],
  ['stream', 'useStream'],
  ['response_format', 'useJsonFormat'],
];

async function executeCandidateCompletion(
  endpoint: string, candidate: AiCandidate, config: ServerAiConfig, messages: unknown[],
  options?: CallVisionOptions, allowTransientRetry = config.candidates.length === 1, requestDeadlineAt?: number
): Promise<string> {
  const startedAt = Date.now();
  const isStreamMode = options?.stream === true;
  const effectiveAllowRetry = !options?.noRetry && allowTransientRetry;
  const { overallTimeoutMs: envOverallMs, inactivityTimeoutMs: envInactivityMs } = getServerAiTimeouts();
  const overallTimeoutMs = options?.timeoutMs ?? envOverallMs;
  const inactivityTimeoutMs = options?.stallTimeoutMs ?? envInactivityMs;
  const attemptLabel = formatDiagnosticAttempt(candidate, config);
  const effectiveDeadlineAt = requestDeadlineAt ?? startedAt + overallTimeoutMs;
  const remainingMs = () => effectiveDeadlineAt - Date.now();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${candidate.apiKey}`, ...config.customHeaders };
  const modelFormatKey = `${endpoint}|${candidate.model}`;
  let chunkCount = 0;
  let stageLabel = options?.stream ? 'stream' : 'buffered';

  const executeFetch = async (flags: CandidateRequestFlags) => {
    const payload: Record<string, unknown> = {
      model: candidate.model, messages,
      ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options?.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(flags.useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
      ...(flags.useReasoningEffort ? { reasoning_effort: 'low' } : {}),
      ...(flags.useStream ? { stream: true } : {}),
    };
    const rem = remainingMs();
    if (rem <= 0) throw new AiServiceError('AI request exceeded maximum duration', 504);
    const watchdog = createStreamWatchdog({
      ...(isStreamMode && flags.useStream && options?.initialTimeoutMs !== undefined
        ? { initialTimeoutMs: Math.min(options.initialTimeoutMs, rem) } : {}),
      stallTimeoutMs: Math.min(inactivityTimeoutMs, rem),
      hardCapMs: rem,
      externalSignal: options?.signal,
    });
    try {
      return { response: await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: watchdog.signal }), watchdog };
    } catch (err) {
      watchdog.dispose();
      throw err;
    }
  };

  const fetchWithRetry = async (flags: CandidateRequestFlags) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await executeFetch(flags);
        if (effectiveAllowRetry && !result.response.ok && TRANSIENT_RETRY_STATUSES.has(result.response.status) && attempt < MAX_TRANSIENT_RETRIES && !options?.signal?.aborted) {
          const delayMs = parseRetryAfterMs(result.response.headers, INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt), MAX_SERVER_RETRY_DELAY_MS);
          if (remainingMs() <= delayMs) return result;
          result.watchdog.dispose();
          await sleepWithSignal(delayMs, options?.signal);
          continue;
        }
        return result;
      } catch (err) {
        const isHardCap = err instanceof AiServiceError && err.status === 504 && err.message.includes('maximum duration');
        if (!isHardCap && effectiveAllowRetry && attempt < MAX_TRANSIENT_RETRIES && isRetryableFetchError(err, options?.signal)) {
          const delayMs = Math.min(MAX_SERVER_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * Math.pow(2, attempt));
          if (remainingMs() <= delayMs) throw err;
          await sleepWithSignal(delayMs, options?.signal);
          continue;
        }
        throw err;
      }
    }
  };

  let flags: CandidateRequestFlags = {
    useJsonFormat: options?.responseFormat !== false && !unsupportedJsonFormatModels.has(modelFormatKey),
    useReasoningEffort: isGeminiReasoningCandidate(config.baseUrl, candidate.model) && !unsupportedReasoningEffortModels.has(modelFormatKey),
    useStream: options?.stream === true && !unsupportedStreamModels.has(modelFormatKey),
  };
  let activeWatchdog: StreamWatchdog | null = null;

  try {
    options?.onPhase?.('connecting');
    const fetched = await fetchWithRetry(flags);
    let res = fetched.response;
    activeWatchdog = fetched.watchdog;
    let consumedErrorText: string | null = null;

    if (!res.ok && res.status === 400) {
      consumedErrorText = await res.text().catch(() => res.statusText);
      const triedDrops = new Set<OptionalFlagName>();
      const explicitlyRejected = new Set<OptionalFlagName>();
      let currentFlags = { ...flags };
      let last400Text = consumedErrorText;

      while (!res.ok && res.status === 400) {
        let dropFlag: OptionalFlagName | null = null;
        for (const [name, key, re] of FLAG_400_PATTERNS) {
          if (currentFlags[key] && !triedDrops.has(name) && re.test(last400Text)) {
            dropFlag = name; explicitlyRejected.add(name); break;
          }
        }
        if (!dropFlag) {
          for (const [name, key] of FLAG_FALLBACK_ORDER) {
            if (currentFlags[key] && !triedDrops.has(name)) { dropFlag = name; break; }
          }
        }
        if (!dropFlag) break;

        triedDrops.add(dropFlag);
        const nextFlags: CandidateRequestFlags = {
          useStream: dropFlag === 'stream' ? false : currentFlags.useStream,
          useReasoningEffort: dropFlag === 'reasoning_effort' ? false : currentFlags.useReasoningEffort,
          useJsonFormat: dropFlag === 'response_format' ? false : currentFlags.useJsonFormat,
        };
        activeWatchdog?.dispose();
        activeWatchdog = null;

        const retryFetched = await fetchWithRetry(nextFlags);
        if (retryFetched.response.ok) {
          res = retryFetched.response; activeWatchdog = retryFetched.watchdog; flags = nextFlags; consumedErrorText = null;
          const memo = new Set<OptionalFlagName>([dropFlag, ...explicitlyRejected]);
          if (memo.has('reasoning_effort')) {
            unsupportedReasoningEffortModels.add(modelFormatKey);
            logDiagnostic('ai_provider', { phase: 'completion', attempt: attemptLabel, event: 'reasoning_effort_fallback' });
          }
          if (memo.has('stream')) unsupportedStreamModels.add(modelFormatKey);
          if (memo.has('response_format')) unsupportedJsonFormatModels.add(modelFormatKey);
          break;
        }
        currentFlags = nextFlags;
        res = retryFetched.response;
        if (res.status === 400) {
          retryFetched.watchdog.dispose();
          last400Text = await res.text().catch(() => res.statusText);
          consumedErrorText = last400Text;
        } else {
          activeWatchdog = retryFetched.watchdog;
          consumedErrorText = null;
          break;
        }
      }
    }

    if (!res.ok) {
      const errorText = consumedErrorText ?? (await res.text().catch(() => res.statusText));
      const safeMsg = sanitizeError(errorText, config.apiKeys, config.customHeaders);
      const mappedStatus = res.status >= 500 ? 502 : res.status;
      logDiagnostic('ai_provider', {
        phase: 'completion', attempt: attemptLabel, stage: stageLabel, event: 'completion_error',
        outcome: outcomeFromHttpStatus(mappedStatus, options?.signal?.aborted), status: mappedStatus,
        upstreamStatus: res.status, elapsedMs: Math.max(0, Date.now() - startedAt),
      }, true);
      throw new AiServiceError(`Upstream AI service error (${res.status}): ${safeMsg}`, mappedStatus);
    }

    const contentType = typeof res.headers?.get === 'function' ? (res.headers.get('content-type') || '').toLowerCase() : '';
    if (flags.useStream && contentType.includes('text/event-stream')) {
      stageLabel = 'stream';
      options?.onPhase?.('provider_connected');
      activeWatchdog?.switchToStallWatchdog();
      let receivedFirstChunk = false;
      const streamedContent = await readCompletionStream(res, {
        signal: activeWatchdog?.signal ?? options?.signal,
        onActivity: () => { activeWatchdog?.resetStallTimer(); options?.onActivity?.(); },
        onChunk: (info) => {
          activeWatchdog?.resetStallTimer();
          chunkCount = info.chunks;
          if (!receivedFirstChunk) { receivedFirstChunk = true; options?.onPhase?.('receiving_output'); }
          options?.onChunk?.(info);
        },
      });
      if (streamedContent.trim().length === 0) throw new AiServiceError('AI returned empty message content', 502);
      options?.onPhase?.('finalizing');
      logDiagnostic('ai_provider', {
        phase: 'completion', attempt: attemptLabel, stage: stageLabel, event: 'completion_ok',
        outcome: 'ok', status: 200, upstreamStatus: res.status, elapsedMs: Math.max(0, Date.now() - startedAt), chunks: chunkCount,
      });
      return streamedContent;
    }

    if (options?.stream === true) {
      stageLabel = 'buffered_fallback';
      options?.onPhase?.('buffered_response');
      logDiagnostic('ai_provider', { phase: 'completion', attempt: attemptLabel, stage: stageLabel, event: 'stream_fallback_buffered' });
    }
    const bufferedContent = await parseBufferedJsonContent(res);
    if (options?.stream === true) options?.onPhase?.('finalizing');
    logDiagnostic('ai_provider', {
      phase: 'completion', attempt: attemptLabel, stage: stageLabel, event: 'completion_ok',
      outcome: 'ok', status: 200, upstreamStatus: res.status, elapsedMs: Math.max(0, Date.now() - startedAt),
    });
    return bufferedContent;
  } catch (err: unknown) {
    if (!(err instanceof AiServiceError && err.message.startsWith('Upstream AI service error ('))) {
      const status = err instanceof AiServiceError ? err.status : 502;
      const outcome = options?.signal?.aborted ? 'cancelled'
        : err instanceof AiServiceError ? outcomeFromHttpStatus(err.status, false)
        : isRetryableFetchError(err, options?.signal) ? 'timeout' : 'connection';
      logDiagnostic('ai_provider', {
        phase: 'completion', attempt: attemptLabel, stage: stageLabel, event: 'completion_error',
        outcome: outcome === 'ok' ? 'upstream_error' : outcome, status, elapsedMs: Math.max(0, Date.now() - startedAt),
        transportCode: extractTransportCode(err), ...(chunkCount > 0 ? { chunks: chunkCount } : {}),
      }, true);
    }
    throw err;
  } finally {
    activeWatchdog?.dispose();
  }
}

export async function callVisionChatCompletionWithMeta(messages: unknown[], options?: CallVisionOptions): Promise<VisionCompletionResult> {
  const config = getServerAiConfig();
  if (!config.isConfigured) {
    throw new AiServiceError('AI service is not configured. Missing AI_BASE_URL, AI_API_KEY, or AI_MODEL in server environment.', 503);
  }
  const requestDeadlineAt = Date.now() + (options?.timeoutMs ?? getServerAiTimeouts().overallTimeoutMs);
  const endpoint = normalizeChatEndpoint(config.baseUrl);
  const shouldPing = !options?.skipPing && config.candidates.length > 1;
  const selected = shouldPing
    ? await pingAndSelectCandidates(endpoint, config, options?.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS, options?.signal)
    : config.candidates;

  const uniqueOrdered: AiCandidate[] = [];
  const seenKeys = new Set<string>();
  const addCandidate = (c: AiCandidate) => {
    const k = getCandidateHealthKey(endpoint, c);
    if (!seenKeys.has(k)) { seenKeys.add(k); uniqueOrdered.push(c); }
  };
  selected.forEach(addCandidate);
  if (shouldPing) {
    const now = Date.now();
    for (const c of config.candidates) {
      const cached = candidateHealthCache.get(getCandidateHealthKey(endpoint, c));
      if (!cached || cached.healthy || now > cached.expiresAt) addCandidate(c);
    }
  }

  let lastError: AiServiceError | null = null;
  for (let i = 0; i < uniqueOrdered.length; i++) {
    if (Date.now() >= requestDeadlineAt) {
      lastError ??= new AiServiceError('AI request exceeded maximum duration', 504);
      break;
    }
    const candidate = uniqueOrdered[i];
    try {
      const content = await executeCandidateCompletion(endpoint, candidate, config, messages, options, i === uniqueOrdered.length - 1, requestDeadlineAt);
      setCandidateHealth(endpoint, candidate, true);
      return { content, model: candidate.model, keyIndex: candidate.keyIndex };
    } catch (err) {
      if (options?.signal?.aborted) throw err instanceof AiServiceError ? err : new AiServiceError('AI completion request aborted', 499);
      setCandidateHealth(endpoint, candidate, false);
      lastError = err instanceof AiServiceError
        ? err
        : new AiServiceError(`AI completion request failed: ${sanitizeError(err instanceof Error ? err.message : String(err), config.apiKeys, config.customHeaders)}`, 502);
      if (Date.now() >= requestDeadlineAt || (lastError.status === 504 && lastError.message.includes('maximum duration'))) {
        throw lastError;
      }
    }
  }
  throw lastError ?? new AiServiceError('AI completion request failed', 502);
}

export async function callVisionChatCompletion(messages: unknown[], options?: CallVisionOptions): Promise<string> {
  const config = getServerAiConfig();
  if (!config.isConfigured) {
    throw new AiServiceError('AI service is not configured. Missing AI_BASE_URL, AI_API_KEY, or AI_MODEL in server environment.', 503);
  }
  const useCache = options?.enableCache ?? process.env.NODE_ENV !== 'test';
  const cacheKey = useCache
    ? buildCacheKey(normalizeChatEndpoint(config.baseUrl), config.models, messages, options?.responseFormat, options?.temperature, options?.maxTokens)
    : null;
  if (cacheKey) {
    const cached = getCachedCompletion(cacheKey);
    if (cached !== null) return cached;
    const existing = inFlightRequests.get(cacheKey);
    if (existing) return existing;
  }
  const run = async () => {
    const result = await callVisionChatCompletionWithMeta(messages, options);
    if (cacheKey) setCachedCompletion(cacheKey, result.content);
    return result.content;
  };
  if (!cacheKey) return run();
  const promise = run().finally(() => inFlightRequests.delete(cacheKey));
  inFlightRequests.set(cacheKey, promise);
  return promise;
}
