import { NextResponse } from 'next/server';
import {
  getServerAiConfig,
  callVisionChatCompletionWithMeta,
  sanitizeError,
  AiServiceError,
} from '@/lib/ai/openai-compat';
import { NO_STORE_HEADERS } from '@/lib/auth/sync-auth';
import { requireRequestAuth } from '@/lib/auth/session';
import { requireNotServerLocalOnly } from '@/lib/config/server-local-only';
import {
  outcomeFromHttpStatus,
  runDiagnosedRoute,
  type DiagnosticFailure,
} from '@/lib/server-diagnostics';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request?: Request) {
  let probeFailure: DiagnosticFailure | undefined;

  return runDiagnosedRoute(
    'ai_health',
    async () => {
      const localOnlyError = requireNotServerLocalOnly();
      if (localOnlyError) return localOnlyError;

      const authError = await requireRequestAuth(request);
      if (authError) return authError;

      const config = getServerAiConfig();

      const headers = NO_STORE_HEADERS;

      if (!config.isConfigured) {
        return NextResponse.json(
          {
            configured: false,
            model: '',
            reachable: false,
          },
          { status: 200, headers }
        );
      }

      try {
        // Perform a lightweight probe (with parallel ping across fallback candidates if configured)
        const result = await callVisionChatCompletionWithMeta(
          [{ role: 'user', content: 'Respond with OK' }],
          { timeoutMs: 20_000, responseFormat: false, noRetry: true }
        );

        return NextResponse.json(
          {
            configured: true,
            model: result.model,
            reachable: true,
          },
          { status: 200, headers }
        );
      } catch (err: unknown) {
        const mapped =
          err instanceof AiServiceError
            ? outcomeFromHttpStatus(err.status, request?.signal?.aborted)
            : request?.signal?.aborted
              ? 'cancelled'
              : 'upstream_error';
        probeFailure = mapped === 'ok' ? 'upstream_error' : mapped;
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeError = sanitizeError(rawMsg, config.apiKeys, config.customHeaders);

        return NextResponse.json(
          {
            configured: true,
            model: config.model,
            reachable: false,
            error: safeError,
          },
          { status: 200, headers }
        );
      }
    },
    {
      signal: request?.signal,
      classifyOutcome: (res) =>
        probeFailure ?? outcomeFromHttpStatus(res.status, request?.signal?.aborted),
    }
  );
}
