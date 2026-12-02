/**
 * Small in-memory fixed-window limiter for login/registration brute-force
 * protection. State is per process, which matches the single-container
 * deployment; a restart resets the counters.
 */
interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export const LOGIN_FAILURE_RULE: RateLimitRule = { limit: 5, windowMs: 15 * 60_000 };
export const REGISTER_RULE: RateLimitRule = { limit: 10, windowMs: 60 * 60_000 };

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

function activeBucket(key: string, now: number): Bucket | null {
  const bucket = buckets.get(key);
  if (!bucket) return null;
  if (bucket.resetAt <= now) {
    buckets.delete(key);
    return null;
  }
  return bucket;
}

/** Seconds until `key` may try again, or 0 when it is not limited. */
export function retryAfterSeconds(key: string, rule: RateLimitRule, now = Date.now()): number {
  const bucket = activeBucket(key, now);
  if (!bucket || bucket.count < rule.limit) return 0;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
}

export function recordAttempt(key: string, rule: RateLimitRule, now = Date.now()): void {
  const bucket = activeBucket(key, now);
  if (bucket) {
    bucket.count += 1;
    return;
  }
  if (buckets.size >= MAX_BUCKETS) {
    for (const [k, b] of buckets) {
      if (b.resetAt <= now) buckets.delete(k);
    }
    if (buckets.size >= MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
  }
  buckets.set(key, { count: 1, resetAt: now + rule.windowMs });
}

export function clearAttempts(key: string): void {
  buckets.delete(key);
}

export function resetRateLimitsForTests(): void {
  buckets.clear();
}

/** Best-effort client address (first X-Forwarded-For hop behind the proxy). */
export function clientAddress(request: Request): string {
  const forwarded =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0] ??
    request.headers.get('x-real-ip');
  return forwarded?.trim() || 'unknown';
}
