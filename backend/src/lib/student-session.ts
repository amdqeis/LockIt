import type { StudentStatus } from "@prisma/client";

export const RESUMABLE_STUDENT_STATUSES: StudentStatus[] = ["waiting", "accepted", "active", "disconnected"];
export const STUDENT_HEARTBEAT_TIMEOUT_MS = 60_000;
export const STUDENT_TRANSFER_WINDOW_MS = 120_000;
