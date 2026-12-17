import { prisma } from "@/lib/prisma";
import { boundExamSession } from "./exam-submission";

type HeartbeatRow = {
  studentId: string;
  name: string;
  nisn: string;
  status: string;
  isLocked: boolean;
  violationCount: number;
  violationCycleCount: number;
  recoveryRequired: boolean;
  serverTime: Date;
  warningId: string | null;
  warningMessage: string | null;
  warningSentAt: Date | null;
};

export async function recordBoundHeartbeat(session: NonNullable<ReturnType<typeof boundExamSession>>, clientIp: string) {
  const [row] = await prisma.$queryRaw<HeartbeatRow[]>`
    WITH target AS MATERIALIZED (
      SELECT s.id FROM students s
      JOIN exams e ON e.id = s.exam_id
      JOIN browser_identities b ON b.id = s.browser_identity_id
      JOIN student_browser_leases l ON l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = b.id
      WHERE s.id = ${session.studentId} AND s.exam_id = ${session.examId} AND s.nisn = ${session.nisn}
        AND s.session_token_hash = ${session.tokenHash} AND s.status IN ('active', 'disconnected')
        AND (s.ip_address IS NULL OR s.ip_address = ${clientIp} OR ${clientIp} = 'unknown')
        AND e.status = 'active' AND (e.end_time IS NULL OR e.end_time > clock_timestamp())
        AND b.token_hash = ${session.browserHash} AND b.expires_at > clock_timestamp()
      FOR UPDATE OF s, l
    ), updated AS (
      UPDATE students s SET browser_heartbeat_at = clock_timestamp(),
        takeover_browser_id = NULL, takeover_requested_at = NULL, takeover_approved_until = NULL,
        status = 'active', ip_address = COALESCE(s.ip_address, NULLIF(${clientIp}, 'unknown'))
      FROM target t WHERE s.id = t.id
      RETURNING s.id, s.name, s.nisn, s.status, s.is_locked, s.violation_count, s.violation_cycle_count,
        s.recovery_required, s.browser_heartbeat_at
    ), lease AS (
      UPDATE student_browser_leases l SET last_heartbeat_at = u.browser_heartbeat_at,
        updated_at = u.browser_heartbeat_at, transfer_browser_id = NULL, transfer_requested_at = NULL, transfer_approved_until = NULL
      FROM updated u WHERE l.student_id = u.id AND l.nisn = u.nisn RETURNING l.student_id
    )
    SELECT u.id AS "studentId", u.name, u.nisn, u.status, u.is_locked AS "isLocked",
      u.violation_count AS "violationCount", u.violation_cycle_count AS "violationCycleCount",
      u.recovery_required AS "recoveryRequired", u.browser_heartbeat_at AS "serverTime",
      w.id AS "warningId", w.message AS "warningMessage", w.sent_at AS "warningSentAt"
    FROM updated u JOIN lease ON lease.student_id = u.id
    LEFT JOIN LATERAL (
      SELECT id, message, sent_at FROM warnings WHERE student_id = u.id AND NOT is_read
      ORDER BY sent_at DESC LIMIT 1
    ) w ON true
  `;
  return row ?? null;
}

export function publishStudentHeartbeat(examId: string, student: Pick<HeartbeatRow, "studentId" | "name" | "nisn" | "status" | "isLocked" | "serverTime">) {
  const runtime = globalThis as any;
  const time = student.serverTime.getTime();
  const lastSeen = runtime.studentLastHeartbeat?.get(student.studentId) ?? 0;
  if (time <= lastSeen) return;
  runtime.studentLastHeartbeat?.set(student.studentId, time);
  try {
    runtime.io?.of("/teacher-dashboard").to(`exam:${examId}`).emit("student_presence", {
      studentId: student.studentId, name: student.name, nisn: student.nisn,
      status: student.status, isLocked: student.isLocked, lastSeen: student.serverTime.toISOString(),
    });
  } catch {
    // Presence notification can be recovered by polling the monitoring view.
  }
}
