import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type DiagnosticOperation =
  | 'ai_health' | 'ai_meal_scan' | 'ai_refine' | 'ai_label_ocr' | 'ai_meal_ideas'
  | 'sync_read' | 'sync_write' | 'auth_session' | 'food_lookup' | 'weight_export' | 'weight_import';

export type DiagnosticFailure =
  | 'timeout' | 'cancelled' | 'connection' | 'credentials'
  | 'rate_limit' | 'upstream_error' | 'invalid_response' | 'unexpected';

export type DiagnosticComponent = 'server' | 'api' | 'ai_provider';

export interface DiagnosticFields {
  operation?: DiagnosticOperation;
  requestId?: string;
  attempt?: string;
  stage?: string;
  phase?: 'ping' | 'completion' | 'model_output';
  event?: string;
  outcome?: 'ok' | DiagnosticFailure;
  elapsedMs?: number;
  status?: number;
  upstreamStatus?: number;
  transportCode?: string;
  chunks?: number;
  dropped?: number;
}

interface DiagnosticScopeContext { operation: DiagnosticOperation; requestId: string; }

const MAX_BUFFER_BYTES = 65536;
const NON_IMPORTANT_LIMIT_BYTES = MAX_BUFFER_BYTES - 16384;
const FLUSH_INTERVAL_MS = 30_000;
const MAX_FILE_BYTES = 1048576;
const MAX_ROTATED_FILES = 3;
const FILE_MODE = 0o600;

const VALID_COMPONENTS = new Set<DiagnosticComponent>(['server', 'api', 'ai_provider']);
const VALID_OPERATIONS = new Set<DiagnosticOperation>([
  'ai_health', 'ai_meal_scan', 'ai_refine', 'ai_label_ocr', 'ai_meal_ideas',
  'sync_read', 'sync_write', 'auth_session', 'food_lookup', 'weight_export', 'weight_import',
]);
const VALID_PHASES = new Set<'ping' | 'completion' | 'model_output'>(['ping', 'completion', 'model_output']);
const VALID_OUTCOMES = new Set<'ok' | DiagnosticFailure>([
  'ok', 'timeout', 'cancelled', 'connection', 'credentials', 'rate_limit', 'upstream_error', 'invalid_response', 'unexpected',
]);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_TOKEN_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const SAFE_ATTEMPT_RE = /^[a-zA-Z0-9_.:/-]{1,32}$/;

const diagnosticStorage = new AsyncLocalStorage<DiagnosticScopeContext>();
let bufferedLines: string[] = [];
let bufferedBytes = 0;
let droppedCount = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let exitHookRegistered = false;

const getLogFilePath = (): string | null => {
  const raw = process.env.OPENCALORY_LOG_FILE;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
};

const sanitizeToken = (v: unknown, re: RegExp) => (typeof v === 'string' && !v.includes('://') && re.test(v) ? v : undefined);
const sanitizeHttpStatus = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599 ? v : undefined);
const sanitizeNonNegInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined);
const sanitizeElapsedMs = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

function serializeEntry(
  component: DiagnosticComponent,
  fields: DiagnosticFields,
  scope?: DiagnosticScopeContext
): string | null {
  if (!VALID_COMPONENTS.has(component)) return null;
  const entry: Record<string, string | number> = { ts: new Date().toISOString(), component };
  const set = (k: string, v: string | number | undefined) => { if (v !== undefined) entry[k] = v; };

  const operation = fields.operation ?? scope?.operation;
  if (operation && VALID_OPERATIONS.has(operation)) entry.operation = operation;
  set('requestId', sanitizeToken(fields.requestId ?? scope?.requestId, SAFE_ID_RE));
  set('attempt', sanitizeToken(fields.attempt, SAFE_ATTEMPT_RE));
  set('stage', sanitizeToken(fields.stage, SAFE_TOKEN_RE));
  if (fields.phase && VALID_PHASES.has(fields.phase)) entry.phase = fields.phase;
  set('event', sanitizeToken(fields.event, SAFE_TOKEN_RE));
  if (fields.outcome && VALID_OUTCOMES.has(fields.outcome)) entry.outcome = fields.outcome;
  set('elapsedMs', sanitizeElapsedMs(fields.elapsedMs));
  set('status', sanitizeHttpStatus(fields.status));
  set('upstreamStatus', sanitizeHttpStatus(fields.upstreamStatus));
  set('transportCode', sanitizeToken(fields.transportCode, SAFE_TOKEN_RE));
  set('chunks', sanitizeNonNegInt(fields.chunks));
  set('dropped', sanitizeNonNegInt(fields.dropped));

  return `${JSON.stringify(entry)}\n`;
}

function scheduleFlushTimer(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => { flushTimer = null; flushDiagnostics(); }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function clearFlushTimer(): void {
  if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
}

function safeLstat(targetPath: string): fs.Stats | null | 'error' {
  try { return fs.lstatSync(targetPath); } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? null : 'error';
  }
}

const isRegularFile = (stat: fs.Stats) => !stat.isSymbolicLink() && stat.isFile();

function rotateLogFiles(logFile: string): boolean {
  for (let i = 1; i <= MAX_ROTATED_FILES; i++) {
    const s = safeLstat(`${logFile}.${i}`);
    if (s === 'error' || (s !== null && !isRegularFile(s))) return false;
  }
  const oldest = `${logFile}.${MAX_ROTATED_FILES}`;
  const oldestStat = safeLstat(oldest);
  if (oldestStat && oldestStat !== 'error') fs.unlinkSync(oldest);
  for (let i = MAX_ROTATED_FILES - 1; i >= 1; i--) {
    const src = `${logFile}.${i}`;
    const srcStat = safeLstat(src);
    if (srcStat && srcStat !== 'error') fs.renameSync(src, `${logFile}.${i + 1}`);
  }
  fs.renameSync(logFile, `${logFile}.1`);
  return true;
}

function writePayloadToFile(logFile: string, payload: string): void {
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  if (payloadBytes === 0) return;

  const existingStat = safeLstat(logFile);
  if (existingStat === 'error') return;
  if (existingStat !== null) {
    if (!isRegularFile(existingStat)) return;
    if (existingStat.size > 0 && existingStat.size + payloadBytes > MAX_FILE_BYTES && !rotateLogFiles(logFile)) return;
  } else {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
  }

  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(logFile, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow, FILE_MODE);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) return;
    if (process.platform !== 'win32' && (fdStat.mode & 0o777) !== FILE_MODE) {
      try { fs.fchmodSync(fd, FILE_MODE); } catch { /* ignore unsupported chmod */ }
    }
    fs.writeSync(fd, payload, null, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function withDiagnosticScope<T>(operation: DiagnosticOperation, fn: () => Promise<T>): Promise<T>;
export function withDiagnosticScope<T>(operation: DiagnosticOperation, fn: () => T): T;
export function withDiagnosticScope<T>(operation: DiagnosticOperation, fn: () => Promise<T> | T): Promise<T> | T;
export function withDiagnosticScope<T>(operation: DiagnosticOperation, fn: () => Promise<T> | T): Promise<T> | T {
  return diagnosticStorage.run({ operation, requestId: crypto.randomBytes(6).toString('hex') }, fn);
}

export function logDiagnostic(component: DiagnosticComponent, fields: DiagnosticFields, important = false): void {
  if (!getLogFilePath()) return;
  const line = serializeEntry(component, fields, diagnosticStorage.getStore());
  if (!line) return;

  const lineBytes = Buffer.byteLength(line, 'utf8');
  if (!exitHookRegistered) { exitHookRegistered = true; process.once('exit', flushDiagnostics); }
  scheduleFlushTimer();

  if (bufferedBytes + lineBytes > (important ? MAX_BUFFER_BYTES : NON_IMPORTANT_LIMIT_BYTES)) {
    droppedCount += 1;
    return;
  }
  bufferedLines.push(line);
  bufferedBytes += lineBytes;
}

export function flushDiagnostics(): void {
  clearFlushTimer();
  const logFile = getLogFilePath();
  if (!logFile) { bufferedLines = []; bufferedBytes = 0; droppedCount = 0; return; }
  if (bufferedLines.length === 0 && droppedCount === 0) return;

  const linesToWrite = bufferedLines;
  const overflowDropped = droppedCount;
  bufferedLines = [];
  bufferedBytes = 0;
  droppedCount = 0;

  if (overflowDropped > 0) {
    const overflowLine = serializeEntry('server', { event: 'buffer_overflow', dropped: overflowDropped });
    if (overflowLine) linesToWrite.push(overflowLine);
  }
  try { writePayloadToFile(logFile, linesToWrite.join('')); } catch { /* never crash */ }
}

export function outcomeFromHttpStatus(status: number, aborted = false): 'ok' | DiagnosticFailure {
  if (status >= 200 && status < 400) return 'ok';
  if (aborted || status === 499) return 'cancelled';
  if (status === 401 || status === 403) return 'credentials';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status === 400 || status === 422) return 'invalid_response';
  if (status === 502 || status === 503) return 'upstream_error';
  return 'unexpected';
}

export async function runDiagnosedRoute<T extends Response>(
  operation: DiagnosticOperation,
  handler: () => Promise<T> | T,
  options?: { signal?: AbortSignal; classifyOutcome?: (response: T) => 'ok' | DiagnosticFailure }
): Promise<T> {
  return withDiagnosticScope(operation, async () => {
    const startedAt = Date.now();
    try {
      const response = await handler();
      const outcome = options?.classifyOutcome
        ? options.classifyOutcome(response)
        : outcomeFromHttpStatus(response.status, options?.signal?.aborted ?? false);
      logDiagnostic('api', { event: 'request_complete', outcome, status: response.status, elapsedMs: Math.max(0, Date.now() - startedAt) }, response.status >= 500);
      return response;
    } catch (err) {
      logDiagnostic('api', { event: 'request_complete', outcome: options?.signal?.aborted ? 'cancelled' : 'unexpected', status: 500, elapsedMs: Math.max(0, Date.now() - startedAt) }, true);
      throw err;
    }
  });
}

export function resetDiagnosticsForTests(): void {
  clearFlushTimer();
  bufferedLines = [];
  bufferedBytes = 0;
  droppedCount = 0;
}
