import type { Server } from "socket.io";
import { logger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { STUDENT_HEARTBEAT_WRITE_INTERVAL_MS, STUDENT_PRESENCE_TIMEOUT_MS } from "@/lib/student-session";
import { boundExamSession } from "./exam-submission";

type HeartbeatRow = {
  studentId: string;
  examId: string;
  name: string;
  nisn: string;
  status: string;
  isLocked: boolean;
  violationCount: number;
  violationCycleCount: number;
  recoveryRequired: boolean;
  serverTime: Date;
  wroteDb: boolean;
  warningId: string | null;
  warningMessage: string | null;
  warningSentAt: Date | null;
};

type SocketHeartbeatRow = {
  studentId: string;
  examId: string;
  name: string;
  nisn: string;
  status: string;
  isLocked: boolean;
  serverTime: Date;
  wroteDb: boolean;
};

type SweptRow = {
  id: string;
  examId: string;
  name: string;
  nisn: string;
  lastSeen: Date;
};

type HeartbeatMetrics = {
  httpWrites: number;
  httpSkippedFresh: number;
  socketWrites: number;
  socketSkippedFresh: number;
  sweepRuns: number;
  sweepDisconnected: number;
  sweepStaleMapSynced: number;
  sweepErrors: number;
};

const globalHeartbeat = globalThis as typeof globalThis & {
  __eduquasHeartbeatMetrics?: HeartbeatMetrics;
  __eduquasPresenceSweepActive?: boolean;
};

const metrics = (globalHeartbeat.__eduquasHeartbeatMetrics ??= {
  httpWrites: 0,
  httpSkippedFresh: 0,
  socketWrites: 0,
  socketSkippedFresh: 0,
  sweepRuns: 0,
  sweepDisconnected: 0,
  sweepStaleMapSynced: 0,
  sweepErrors: 0,
});

export function getHeartbeatMetrics(): HeartbeatMetrics {
  return { ...metrics };
}

const WRITE_INTERVAL_SECS = Math.floor(STUDENT_HEARTBEAT_WRITE_INTERVAL_MS / 1000);
const PRESENCE_TIMEOUT_SECS = Math.floor(STUDENT_PRESENCE_TIMEOUT_MS / 1000);

export async function recordBoundHeartbeat(session: NonNullable<ReturnType<typeof boundExamSession>>, clientIp: string) {
  const [row] = await prisma.$queryRaw<HeartbeatRow[]>`
    WITH verified AS MATERIALIZED (
      SELECT s.id, s.exam_id, s.name, s.nisn, s.status, s.is_locked, s.violation_count,
        s.violation_cycle_count, s.recovery_required, s.browser_heartbeat_at, s.browser_identity_id,
        (
          s.status = 'disconnected'
          OR s.takeover_browser_id IS NOT NULL
          OR s.takeover_requested_at IS NOT NULL
          OR s.takeover_approved_until IS NOT NULL
          OR (s.ip_address IS NULL AND NULLIF(${clientIp}, 'unknown') IS NOT NULL)
          OR s.browser_heartbeat_at IS NULL
          OR s.browser_heartbeat_at <= clock_timestamp() - make_interval(secs => ${WRITE_INTERVAL_SECS})
          OR l.transfer_browser_id IS NOT NULL
          OR l.transfer_requested_at IS NOT NULL
          OR l.transfer_approved_until IS NOT NULL
          OR l.last_heartbeat_at <= clock_timestamp() - make_interval(secs => ${WRITE_INTERVAL_SECS})
        ) AS needs_write
      FROM students s
      JOIN exams e ON e.id = s.exam_id
      JOIN browser_identities b ON b.id = s.browser_identity_id
      JOIN student_browser_leases l ON l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = b.id
      WHERE s.id = ${session.studentId} AND s.exam_id = ${session.examId} AND s.nisn = ${session.nisn}
        AND s.session_token_hash = ${session.tokenHash} AND s.status IN ('active', 'disconnected')
        AND (s.ip_address IS NULL OR s.ip_address = ${clientIp} OR ${clientIp} = 'unknown')
        AND e.status = 'active' AND (e.end_time IS NULL OR e.end_time > clock_timestamp())
        AND b.token_hash = ${session.browserHash} AND b.expires_at > clock_timestamp()
    ), updated_student AS (
      UPDATE students s SET browser_heartbeat_at = clock_timestamp(),
        takeover_browser_id = NULL, takeover_requested_at = NULL, takeover_approved_until = NULL,
        status = 'active', ip_address = COALESCE(s.ip_address, NULLIF(${clientIp}, 'unknown'))
      FROM verified v
      WHERE s.id = v.id AND v.needs_write
        AND s.session_token_hash = ${session.tokenHash}
        AND s.status IN ('active', 'disconnected')
      RETURNING s.id, s.status, s.browser_heartbeat_at
    ), updated_lease AS (
      UPDATE student_browser_leases l SET last_heartbeat_at = us.browser_heartbeat_at,
        updated_at = us.browser_heartbeat_at, transfer_browser_id = NULL, transfer_requested_at = NULL, transfer_approved_until = NULL
      FROM verified v
      JOIN updated_student us ON us.id = v.id
      WHERE l.student_id = v.id AND l.nisn = v.nisn AND l.owner_browser_id = v.browser_identity_id
      RETURNING l.student_id
    )
    SELECT v.id AS "studentId", v.exam_id AS "examId", v.name, v.nisn,
      COALESCE(us.status, v.status) AS status, v.is_locked AS "isLocked",
      v.violation_count AS "violationCount", v.violation_cycle_count AS "violationCycleCount",
      v.recovery_required AS "recoveryRequired",
      COALESCE(us.browser_heartbeat_at, clock_timestamp()) AS "serverTime",
      v.needs_write AS "wroteDb",
      w.id AS "warningId", w.message AS "warningMessage", w.sent_at AS "warningSentAt"
    FROM verified v
    LEFT JOIN updated_student us ON us.id = v.id
    LEFT JOIN LATERAL (
      SELECT id, message, sent_at FROM warnings WHERE student_id = v.id AND NOT is_read
      ORDER BY sent_at DESC LIMIT 1
    ) w ON true
    WHERE NOT v.needs_write OR EXISTS (SELECT 1 FROM updated_lease ul WHERE ul.student_id = v.id)
  `;
  if (row) {
    if (row.wroteDb) metrics.httpWrites += 1;
    else metrics.httpSkippedFresh += 1;
  }
  return row ?? null;
}

export async function recordSocketHeartbeat(studentId: string, tokenHash: string) {
  const [row] = await prisma.$queryRaw<SocketHeartbeatRow[]>`
    WITH verified AS MATERIALIZED (
      SELECT s.id, s.exam_id, s.name, s.nisn, s.status, s.is_locked, s.browser_identity_id,
        (
          s.status = 'disconnected'
          OR s.takeover_browser_id IS NOT NULL
          OR s.takeover_requested_at IS NOT NULL
          OR s.takeover_approved_until IS NOT NULL
          OR s.browser_heartbeat_at IS NULL
          OR s.browser_heartbeat_at <= clock_timestamp() - make_interval(secs => ${WRITE_INTERVAL_SECS})
          OR (l.nisn IS NOT NULL AND (
            l.transfer_browser_id IS NOT NULL
            OR l.transfer_requested_at IS NOT NULL
            OR l.transfer_approved_until IS NOT NULL
            OR l.last_heartbeat_at <= clock_timestamp() - make_interval(secs => ${WRITE_INTERVAL_SECS})
          ))
        ) AS needs_write
      FROM students s
      JOIN exams e ON e.id = s.exam_id
      LEFT JOIN browser_identities b ON b.id = s.browser_identity_id
      LEFT JOIN student_browser_leases l ON l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = s.browser_identity_id
      WHERE s.id = ${studentId}
        AND s.session_token_hash = ${tokenHash}
        AND s.status IN ('active', 'disconnected')
        AND e.status = 'active'
        AND (e.end_time IS NULL OR e.end_time > clock_timestamp())
        AND (
          s.browser_identity_id IS NULL
          OR (b.id IS NOT NULL AND b.expires_at > clock_timestamp() AND l.nisn IS NOT NULL)
        )
    ), updated_student AS (
      UPDATE students s SET browser_heartbeat_at = clock_timestamp(),
        takeover_browser_id = NULL, takeover_requested_at = NULL, takeover_approved_until = NULL,
        status = 'active'
      FROM verified v
      WHERE s.id = v.id AND v.needs_write
        AND s.session_token_hash = ${tokenHash}
        AND s.status IN ('active', 'disconnected')
      RETURNING s.id, s.status, s.browser_heartbeat_at
    ), updated_lease AS (
      UPDATE student_browser_leases l SET last_heartbeat_at = us.browser_heartbeat_at,
        updated_at = us.browser_heartbeat_at, transfer_browser_id = NULL, transfer_requested_at = NULL, transfer_approved_until = NULL
      FROM verified v
      JOIN updated_student us ON us.id = v.id
      WHERE v.browser_identity_id IS NOT NULL
        AND l.student_id = v.id AND l.nisn = v.nisn AND l.owner_browser_id = v.browser_identity_id
      RETURNING l.student_id
    )
    SELECT v.id AS "studentId", v.exam_id AS "examId", v.name, v.nisn,
      COALESCE(us.status, v.status) AS status, v.is_locked AS "isLocked",
      COALESCE(us.browser_heartbeat_at, clock_timestamp()) AS "serverTime",
      v.needs_write AS "wroteDb"
    FROM verified v
    LEFT JOIN updated_student us ON us.id = v.id
    WHERE NOT v.needs_write
      OR (
        EXISTS (SELECT 1 FROM updated_student us2 WHERE us2.id = v.id)
        AND (v.browser_identity_id IS NULL OR EXISTS (SELECT 1 FROM updated_lease ul WHERE ul.student_id = v.id))
      )
  `;
  if (row) {
    if (row.wroteDb) metrics.socketWrites += 1;
    else metrics.socketSkippedFresh += 1;
  }
  return row ?? null;
}

export function publishStudentHeartbeat(examId: string, student: Pick<HeartbeatRow, "studentId" | "name" | "nisn" | "status" | "isLocked" | "serverTime">) {
  const runtime = globalThis as { studentLastHeartbeat?: Map<string, number>; io?: Server };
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

export async function sweepStaleStudentPresence(io?: Server) {
  if (globalHeartbeat.__eduquasPresenceSweepActive) return 0;
  globalHeartbeat.__eduquasPresenceSweepActive = true;
  metrics.sweepRuns += 1;
  const startedAt = Date.now();
  let totalDisconnected = 0;

  try {
    const runtime = globalThis as { studentLastHeartbeat?: Map<string, number> };
    const heartbeatMap = runtime.studentLastHeartbeat;

    for (let batch = 0; batch < 10; batch++) {
      const disconnected = await prisma.$transaction(async tx => {
        const rows = await tx.$queryRaw<SweptRow[]>`
          WITH candidates AS (
            SELECT s.id,
              GREATEST(
                s.joined_at,
                COALESCE(s.accepted_at, s.joined_at),
                COALESCE(s.browser_heartbeat_at, s.joined_at),
                COALESCE(e.start_time, s.joined_at)
              ) AS last_seen
            FROM students s
            JOIN exams e ON e.id = s.exam_id
            WHERE s.status = 'active'
              AND e.status = 'active'
              AND (e.end_time IS NULL OR e.end_time > clock_timestamp())
              AND GREATEST(
                s.joined_at,
                COALESCE(s.accepted_at, s.joined_at),
                COALESCE(s.browser_heartbeat_at, s.joined_at),
                COALESCE(e.start_time, s.joined_at)
              ) <= clock_timestamp() - make_interval(secs => ${PRESENCE_TIMEOUT_SECS})
            ORDER BY last_seen ASC, s.id ASC
            LIMIT 100
            FOR UPDATE OF s SKIP LOCKED
          ), updated AS (
            UPDATE students s
            SET status = 'disconnected'
            FROM candidates c
            WHERE s.id = c.id AND s.status = 'active'
            RETURNING s.id, s.exam_id AS "examId", s.name, s.nisn
          )
          SELECT u.id, u."examId", u.name, u.nisn, c.last_seen AS "lastSeen"
          FROM updated u
          JOIN candidates c ON c.id = u.id
        `;

        if (rows.length > 0) {
          await tx.proctoringEvent.createMany({
            data: rows.map(row => ({
              studentId: row.id,
              examId: row.examId,
              eventType: "heartbeat_lost",
              metadata: { lastSeen: row.lastSeen.toISOString() },
            })),
          });
        }
        return rows;
      }, { maxWait: 15_000, timeout: 25_000 });

      if (!disconnected.length) break;

      totalDisconnected += disconnected.length;
      for (const student of disconnected) {
        heartbeatMap?.delete(student.id);
        try {
          io?.of("/teacher-dashboard").to(`exam:${student.examId}`).emit("student_presence", {
            studentId: student.id,
            name: student.name,
            nisn: student.nisn,
            status: "disconnected",
            lastSeen: student.lastSeen.toISOString(),
          });
        } catch {
          // Presence updates are recovered on the next monitoring refresh.
        }
      }

      if (disconnected.length < 100) break;
    }

    if (heartbeatMap && heartbeatMap.size > 0) {
      const cutoffMs = Date.now() - STUDENT_PRESENCE_TIMEOUT_MS;
      const staleMapIds: string[] = [];
      for (const [studentId, lastSeen] of heartbeatMap.entries()) {
        if (lastSeen <= cutoffMs) staleMapIds.push(studentId);
      }
      if (staleMapIds.length > 0) {
        const freshRows = await prisma.student.findMany({
          where: {
            id: { in: staleMapIds },
            status: "active",
            browserHeartbeatAt: { gt: new Date(cutoffMs) },
          },
          select: { id: true, browserHeartbeatAt: true },
        });
        const freshMap = new Map(freshRows.map(row => [row.id, row.browserHeartbeatAt]));
        for (const studentId of staleMapIds) {
          const dbHeartbeat = freshMap.get(studentId);
          if (dbHeartbeat && dbHeartbeat.getTime() > cutoffMs) {
            heartbeatMap.set(studentId, dbHeartbeat.getTime());
            metrics.sweepStaleMapSynced += 1;
          } else {
            heartbeatMap.delete(studentId);
          }
        }
      }
    }

    if (totalDisconnected > 0) {
      metrics.sweepDisconnected += totalDisconnected;
      logger.info("Presence sweep marked stale participants disconnected", {
        disconnectedCount: totalDisconnected,
        durationMs: Date.now() - startedAt,
      });
    }

    return totalDisconnected;
  } catch (err) {
    metrics.sweepErrors += 1;
    logger.error("Presence sweep error", { err: err instanceof Error ? err.name : "Unknown error" });
    return totalDisconnected;
  } finally {
    globalHeartbeat.__eduquasPresenceSweepActive = false;
  }
}
