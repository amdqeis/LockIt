import type { Prisma, StudentStatus } from "@prisma/client";

export const RESUMABLE_STUDENT_STATUSES: StudentStatus[] = ["waiting", "accepted", "active", "disconnected"];
export const STUDENT_PRESENCE_TIMEOUT_MS = 45_000;
export const STUDENT_HEARTBEAT_TIMEOUT_MS = 60_000;
export const STUDENT_TRANSFER_WINDOW_MS = 120_000;
export const STUDENT_HEARTBEAT_WRITE_INTERVAL_MS = 10_000;

/**
 * Serialize lease and takeover mutations per NISN using a transaction-scoped
 * PostgreSQL advisory lock so concurrent joins or heartbeats for distinct
 * identities never trigger SSI index-page serialization conflicts.
 */
export async function acquireStudentLeaseLock(tx: Prisma.TransactionClient, nisn: string): Promise<void> {
  const lockKey = `eduquas:student-lease:${nisn}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(('x' || substr(md5(${lockKey}), 1, 16))::bit(64)::bigint)`;
}
