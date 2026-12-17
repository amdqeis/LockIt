import { checkRateLimit, peekRateLimit, type RateLimitResult } from "@/lib/rate-limit";
import { errorResponse } from "@/lib/response";

type AdmissionEndpoint = "check-nisn" | "validate" | "join";

const failedAttempts = { keyPrefix: "admission:failed", max: 20, windowMs: 300_000 };
const messages = {
  failed: "Terlalu banyak percobaan dengan kode atau identitas yang tidak valid.",
  network: "Terlalu banyak permintaan masuk dari jaringan ini.",
  identity: "Terlalu banyak permintaan masuk dari perangkat atau identitas ini.",
};

function throttled(limit: RateLimitResult, reason: keyof typeof messages) {
  const retryAfter = limit.retryAfterSeconds;
  return errorResponse("TOO_MANY_REQUESTS", `${messages[reason]} Coba lagi dalam ${retryAfter} detik.`, 429,
    { retryAfter, reason },
    {
      "Retry-After": String(retryAfter),
      "RateLimit-Limit": String(limit.limit),
      "RateLimit-Remaining": String(limit.remaining),
      "RateLimit-Reset": String(retryAfter),
    });
}

export function checkAdmissionNetwork(ip: string, endpoint: AdmissionEndpoint) {
  const failures = peekRateLimit(ip, failedAttempts);
  if (!failures.success) return throttled(failures, "failed");

  // Separate endpoint budgets let up to 300 pupils validate and join behind one NAT.
  const burst = checkRateLimit(ip, { keyPrefix: `admission:${endpoint}:network`, max: 450, windowMs: 60_000 });
  return burst.success ? null : throttled(burst, "network");
}

export function checkAdmissionIdentity(key: string, endpoint: AdmissionEndpoint) {
  const burst = checkRateLimit(key, { keyPrefix: `admission:${endpoint}:identity`, max: 8, windowMs: 60_000 });
  return burst.success ? null : throttled(burst, "identity");
}

export function recordAdmissionFailure(ip: string, response: ReturnType<typeof errorResponse>) {
  const failures = checkRateLimit(ip, failedAttempts);
  return failures.success ? response : throttled(failures, "failed");
}
