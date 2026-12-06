import { NextResponse, type NextRequest } from "next/server";
import { decideTestingGate } from "@/lib/testing-gate";

// Basic Auth + noindex for the testing instance on srv only (src/lib/testing-gate.ts); a no-op elsewhere.
export function proxy(request: NextRequest) {
  const decision = decideTestingGate(process.env, request.headers.get("authorization"));
  if (decision.action === "pass") {
    const response = NextResponse.next();
    for (const [name, value] of Object.entries(decision.headers)) response.headers.set(name, value);
    return response;
  }
  const status = decision.action === "challenge" ? 401 : 503;
  return new NextResponse(status === 401 ? "Authentication required" : "Testing instance is not configured", {
    status,
    headers: decision.headers,
  });
}

// Everything, including /api, Server Actions and static assets.
export const config = { matcher: "/:path*" };
