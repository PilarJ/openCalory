import { createHash, timingSafeEqual } from "node:crypto";

// The testing instance on srv (APP_INSTANCE=testing, set in docker-compose.testing.yml) sits behind HTTP Basic Auth
// and is never indexed. Any other value (production, local dev) is untouched. Fail closed: a testing instance
// without credentials answers 503 instead of serving the app.
export type GateEnv = Record<string, string | undefined>;
export type GateDecision = { action: "pass" | "challenge" | "unavailable"; headers: Record<string, string> };

const PRIVATE_HEADERS = { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "private, no-store" };

// Compares through fixed-length digests so neither the length nor the content leaks through timing.
function sameSecret(actual: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function decideTestingGate(env: GateEnv, authorization: string | null): GateDecision {
  if (env.APP_INSTANCE !== "testing") return { action: "pass", headers: {} };
  const { BASIC_AUTH_USER: user, BASIC_AUTH_PASSWORD: password } = env;
  if (!user || !password) return { action: "unavailable", headers: PRIVATE_HEADERS };

  const challenge: GateDecision = {
    action: "challenge",
    headers: { ...PRIVATE_HEADERS, "WWW-Authenticate": 'Basic realm="openCalory testing", charset="UTF-8"' },
  };
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(authorization ?? "");
  if (!match) return challenge;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return challenge;
  // Evaluate both so a wrong user takes as long as a wrong password.
  const userOk = sameSecret(decoded.slice(0, colon), user);
  const passwordOk = sameSecret(decoded.slice(colon + 1), password);
  return userOk && passwordOk ? { action: "pass", headers: PRIVATE_HEADERS } : challenge;
}
