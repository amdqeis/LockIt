import { NextRequest, NextResponse } from "next/server";

/**
 * LOW-02: Request ID middleware — inject X-Request-ID ke semua API request & response.
 *
 * Cara kerja:
 * - Jika client sudah menyertakan X-Request-ID (mis. dari reverse proxy/load balancer), pakai itu.
 * - Jika tidak ada, generate UUID baru.
 * - Forward ke request (agar route handler bisa baca via req.headers.get("x-request-id"))
 * - Set ke response header (agar client/browser bisa trace di DevTools / Sentry)
 *
 * Di route handler, akses dengan:
 *   const log = createRequestLogger(req.headers.get("x-request-id") ?? undefined);
 *   // X-Request-ID di response sudah di-set otomatis oleh middleware ini.
 */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function getAllowedOrigins(): Set<string> {
  const configured = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const origins = new Set(configured);
  if (process.env.NODE_ENV !== "production") {
    origins.add("http://localhost:3000");
    origins.add("http://127.0.0.1:3000");
    origins.add("http://localhost:3001");
    origins.add("http://127.0.0.1:3001");
    origins.add("http://localhost:3002");
    origins.add("http://127.0.0.1:3002");
  }
  return origins;
}

export function middleware(req: NextRequest) {
  if (MUTATING_METHODS.has(req.method)) {
    const origin = req.headers.get("origin");
    if (origin) {
      const allowed = getAllowedOrigins();
      const requestOrigin = req.nextUrl.origin;
      if (origin !== requestOrigin && !allowed.has(origin)) {
        return NextResponse.json(
          { success: false, error: { code: "ORIGIN_NOT_ALLOWED", message: "Origin permintaan tidak diizinkan." } },
          { status: 403 }
        );
      }
    }
  }

  const existingId = req.headers.get("x-request-id");
  const requestId = existingId ?? crypto.randomUUID();

  // Clone request headers dan tambahkan request ID
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-request-id", requestId);

  // Teruskan request dengan header yang sudah ditambahkan
  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  // Set di response header agar client bisa trace
  response.headers.set("X-Request-ID", requestId);
  if (/^\/api\/(auth|join|exam-session|student-history)(?:\/|$)/.test(req.nextUrl.pathname)) {
    response.headers.set("Cache-Control", "private, no-store");
  }

  return response;
}

export const config = {
  // Hanya berlaku untuk API routes — hindari overhead di static assets
  matcher: "/api/:path*",
};
