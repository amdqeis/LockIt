import { isIP } from "node:net";

interface RateLimitRecord {
  count: number;
  resetTime: number;
}

function createRateLimitStore() {
  const store = new Map<string, RateLimitRecord>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of store) {
      if (now >= record.resetTime) store.delete(key);
    }
  }, 5 * 60 * 1000);
  timer.unref();
  return store;
}

const runtime = globalThis as typeof globalThis & { eduquasRateLimits?: Map<string, RateLimitRecord> };
const rateLimitStore = (runtime.eduquasRateLimits ??= createRateLimitStore());

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix?: string;
}

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  resetTime: number;
  retryAfterSeconds: number;
}

export function checkRateLimit(identifier: string, options: RateLimitOptions): RateLimitResult {
  return readRateLimit(identifier, options, true);
}

export function peekRateLimit(identifier: string, options: RateLimitOptions): RateLimitResult {
  return readRateLimit(identifier, options, false);
}

const MAX_RATE_LIMIT_ENTRIES = 50_000;

function readRateLimit(identifier: string, options: RateLimitOptions, consume: boolean): RateLimitResult {
  const { windowMs, max, keyPrefix = "" } = options;
  const key = `${keyPrefix}:${identifier}`;
  const now = Date.now();
  const stored = rateLimitStore.get(key);
  const record = stored && now < stored.resetTime ? stored : { count: 0, resetTime: now + windowMs };
  const allowed = record.count < max;
  if (allowed && consume) {
    record.count += 1;
    if (!rateLimitStore.has(key) && rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
      for (const [entryKey, entry] of rateLimitStore) {
        if (now >= entry.resetTime) rateLimitStore.delete(entryKey);
      }
      while (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
        const oldestKey = rateLimitStore.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimitStore.delete(oldestKey);
      }
    }
    rateLimitStore.set(key, record);
  }
  return {
    success: allowed,
    limit: max,
    remaining: Math.max(0, max - record.count),
    resetTime: record.resetTime,
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((record.resetTime - now) / 1000)),
  };
}

export function normalizeIp(ip: string): string {
  let cleaned = ip.trim();
  if (cleaned.startsWith("::ffff:")) {
    cleaned = cleaned.substring(7);
  }
  if (cleaned === "::1") {
    return "127.0.0.1";
  }
  return cleaned || "127.0.0.1";
}

export const CLIENT_IP_HEADER = "x-eduquas-client-ip";

function validatedIp(address?: string | null): string | null {
  if (!address?.trim()) return null;
  const normalized = normalizeIp(address);
  if (isIP(normalized) === 4) return normalized;
  if (isIP(normalized) === 6) {
    const [addressWithoutZone] = normalized.split("%", 1);
    return new URL(`http://[${addressWithoutZone}]/`).hostname.slice(1, -1);
  }
  return null;
}

export function resolveClientIp(
  forwarded: string | string[] | undefined,
  remoteAddress: string | undefined,
  trustedHops: number,
): string {
  const chain = typeof forwarded === "string" ? forwarded.split(",") : [];
  const selected = trustedHops > 0 && chain.length >= trustedHops
    ? validatedIp(chain[chain.length - trustedHops])
    : null;
  return selected ?? validatedIp(remoteAddress) ?? "127.0.0.1";
}

export function getClientIp(headers: Headers): string {
  return validatedIp(headers.get(CLIENT_IP_HEADER)) ?? "127.0.0.1";
}

export function getTrustedClientIp(headers: Headers): string {
  return validatedIp(headers.get(CLIENT_IP_HEADER)) ?? "unknown";
}
