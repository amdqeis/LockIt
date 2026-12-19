import { checkRateLimit, peekRateLimit, type RateLimitResult } from "@/lib/rate-limit";
import { errorResponse } from "@/lib/response";

type AdmissionEndpoint = "check-nisn" | "validate" | "join";

const failedAttempts = { keyPrefix: "admission:failed", max: 20, windowMs: 300_000 };
type BucketState = { tokens: number; updatedAt: number };
const globalAdmission = globalThis as typeof globalThis & {
  __eduquasAdmissionBuckets?: Map<string, BucketState>;
  __eduquasAdmissionCleanupStarted?: boolean;
};
const buckets = (globalAdmission.__eduquasAdmissionBuckets ??= new Map<string, BucketState>());
if (!globalAdmission.__eduquasAdmissionCleanupStarted) {
  globalAdmission.__eduquasAdmissionCleanupStarted = true;
  const bucketCleanup = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [key, bucket] of buckets) if (bucket.updatedAt < cutoff) buckets.delete(key);
  }, 60_000);
  bucketCleanup.unref();
}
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

  const now = Date.now();
  const key = `${endpoint}:${ip}`;
  const bucket = buckets.get(key) ?? { tokens: 160, updatedAt: now };
  bucket.tokens = Math.min(160, bucket.tokens + Math.max(0, now - bucket.updatedAt) * 0.08);
  bucket.updatedAt = now;
  const success = bucket.tokens >= 1;
  if (success) bucket.tokens -= 1;
  buckets.set(key, bucket);
  return success ? null : throttled({ success: false, limit: 160, remaining: 0, resetTime: now + 1000, retryAfterSeconds: 1 }, "network");
}

export function checkAdmissionIdentity(key: string, endpoint: AdmissionEndpoint) {
  const burst = checkRateLimit(key, { keyPrefix: `admission:${endpoint}:identity`, max: 8, windowMs: 60_000 });
  return burst.success ? null : throttled(burst, "identity");
}

export function recordAdmissionFailure(ip: string, response: ReturnType<typeof errorResponse>) {
  const failures = checkRateLimit(ip, failedAttempts);
  return failures.success ? response : throttled(failures, "failed");
}
