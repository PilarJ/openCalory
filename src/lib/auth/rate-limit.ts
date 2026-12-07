/**
 * Small in-memory fixed-window limiter for login/registration brute-force
 * protection. State is per process, which matches the single-container
 * deployment; a restart resets the counters.
 */
interface Bucket {
  count: number;
  limit: number;
  resetAt: number;
}

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export const LOGIN_FAILURE_RULE: RateLimitRule = { limit: 5, windowMs: 15 * 60_000 };
export const REGISTER_RULE: RateLimitRule = { limit: 10, windowMs: 60 * 60_000 };
/** Backstop across all clients, for when the client address cannot be trusted. */
export const LOGIN_GLOBAL_FAILURE_RULE: RateLimitRule = { limit: 30, windowMs: 15 * 60_000 };
/** Guesses at SYNC_ACCESS_KEY while claiming the legacy data, across all clients. */
export const FIRST_ACCOUNT_KEY_RULE: RateLimitRule = { limit: 5, windowMs: 15 * 60_000 };

const buckets = new Map<string, Bucket>();
export const MAX_BUCKETS = 10_000;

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
    // Evict the oldest bucket that is not locked. Locked buckets are never
    // evicted, otherwise flooding new keys would lift a lockout; they expire
    // with their window, so the map can only outgrow the cap by locked keys.
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of buckets) {
        if (b.count < b.limit) {
          buckets.delete(k);
          break;
        }
      }
    }
  }
  buckets.set(key, { count: 1, limit: rule.limit, resetAt: now + rule.windowMs });
}

export interface LimitedKey {
  key: string;
  rule: RateLimitRule;
}

/**
 * Checks every key and, when none is limited, counts the attempt on all of
 * them in the same synchronous step. Counting before the (async) credential
 * check means concurrent requests cannot all pass the check first.
 * Returns the Retry-After seconds, or 0 when the attempt may proceed.
 */
export function reserveAttempts(keys: LimitedKey[], now = Date.now()): number {
  const retryAfter = Math.max(0, ...keys.map(({ key, rule }) => retryAfterSeconds(key, rule, now)));
  if (retryAfter > 0) return retryAfter;
  for (const { key, rule } of keys) recordAttempt(key, rule, now);
  return 0;
}

/** Gives back one reserved attempt, e.g. after the credentials turned out valid. */
export function releaseAttempt(key: string): void {
  const bucket = buckets.get(key);
  if (!bucket) return;
  bucket.count -= 1;
  if (bucket.count <= 0) buckets.delete(key);
}

export function clearAttempts(key: string): void {
  buckets.delete(key);
}

export function resetRateLimitsForTests(): void {
  buckets.clear();
}

const TRUSTABLE_PROXY_HEADERS = ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for'];

function trustedProxyHeader(): string | null {
  const configured = process.env.TRUSTED_PROXY_IP_HEADER?.trim().toLowerCase() ?? '';
  return TRUSTABLE_PROXY_HEADERS.includes(configured) ? configured : null;
}

/** True when a proxy in front of the app sets the client address header. */
export function isClientAddressTrusted(): boolean {
  return trustedProxyHeader() !== null;
}

/**
 * Client address for rate limiting.
 *
 * Proxy headers are client-controlled unless a proxy in front of the app
 * overwrites them, so only the header named in TRUSTED_PROXY_IP_HEADER is used
 * (e.g. `cf-connecting-ip` behind Cloudflare). Without it the address is the
 * last X-Forwarded-For hop, which Next.js fills from the socket when the
 * client sent none. A client talking to Next.js directly can still forge that
 * header; the per-account and global limits are the backstop for that case.
 */
export function clientAddress(request: Request): string {
  const header = trustedProxyHeader() ?? 'x-forwarded-for';
  // The nearest proxy appends the address it saw; earlier hops are client-controlled.
  const lastHop = request.headers.get(header)?.split(',').pop()?.trim();
  return lastHop || 'unknown';
}
