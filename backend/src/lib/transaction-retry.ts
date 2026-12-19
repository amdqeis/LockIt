function isRetryableDbConflict(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code === "P2034") return true;
  if (code === "P2010" && "meta" in error) {
    const meta = (error as { meta?: { code?: unknown } }).meta;
    const pgCode = String(meta?.code ?? "");
    return pgCode === "40001" || pgCode === "40P01";
  }
  return false;
}

/** Retry PostgreSQL serialization/deadlock conflicts; callers must keep side effects inside the transaction. */
export async function retrySerializable<T>(
  operation: () => Promise<T>,
  options: { maxAttempts?: number; backoffMs?: number } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseBackoffMs = options.backoffMs ?? 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt + 1 >= maxAttempts || !isRetryableDbConflict(error)) throw error;
      if (baseBackoffMs > 0) {
        const ceiling = Math.min(baseBackoffMs * 2 ** attempt, 250);
        await new Promise(resolve => setTimeout(resolve, Math.random() * ceiling));
      }
    }
  }
}
