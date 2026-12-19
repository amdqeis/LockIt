import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { boundExamSession } from "@/services/exam-submission";
import { publishStudentHeartbeat, recordBoundHeartbeat } from "@/services/student-heartbeat";
import { acquireStudentLeaseLock, STUDENT_HEARTBEAT_WRITE_INTERVAL_MS } from "@/lib/student-session";
import { retrySerializable } from "@/lib/transaction-retry";

function limitHeartbeat(studentId: string) {
  return checkRateLimit(studentId, { windowMs: 60_000, max: 60, keyPrefix: "heartbeat" });
}

export async function POST(req: NextRequest) {
  try {
    const clientIp = getClientIp(req.headers);
    const bound = boundExamSession(req);
    const browserLimit = bound ? limitHeartbeat(bound.studentId) : null;
    if (bound && browserLimit?.success) {
      const row = await recordBoundHeartbeat(bound, clientIp);
      if (row) {
        publishStudentHeartbeat(bound.examId, row);
        return successResponse({
          studentId: row.studentId, status: row.status, isLocked: row.isLocked,
          violationCount: row.violationCount, violationCycleCount: row.violationCycleCount,
          recoveryRequired: row.recoveryRequired, isExamActive: true, serverTime: row.serverTime.toISOString(),
          warning: row.warningId ? { id: row.warningId, message: row.warningMessage, sentAt: row.warningSentAt?.toISOString() } : null,
        });
      }
    }

    const { student } = await authenticateStudent(req);
    const exam = student.exam;
    const rateLimit = browserLimit ?? limitHeartbeat(student.id);

    if (!rateLimit.success) {
      return successResponse({
        studentId: student.id,
        status: student.status,
        isLocked: student.isLocked,
        violationCount: student.violationCount,
        violationCycleCount: student.violationCycleCount,
        recoveryRequired: student.recoveryRequired,
        isExamActive: exam.status === "active",
        serverTime: new Date().toISOString(),
      });
    }

    const now = new Date();
    const staleBefore = new Date(now.getTime() - STUDENT_HEARTBEAT_WRITE_INTERVAL_MS);
    const heartbeatAccepted = await prisma.$transaction(async tx => {
      await acquireStudentLeaseLock(tx, student.nisn);
      const current = await tx.student.findUnique({
        where: { id: student.id },
        select: {
          sessionTokenHash: true,
          browserIdentityId: true,
          browserHeartbeatAt: true,
          takeoverBrowserId: true,
          takeoverRequestedAt: true,
          takeoverApprovedUntil: true,
        },
      });
      if (!current || current.sessionTokenHash !== student.sessionTokenHash || current.browserIdentityId !== student.browserIdentityId) {
        return false;
      }
      const lease = await tx.studentBrowserLease.findUnique({
        where: { nisn: student.nisn },
        select: {
          ownerBrowserId: true,
          studentId: true,
          lastHeartbeatAt: true,
          transferBrowserId: true,
          transferRequestedAt: true,
          transferApprovedUntil: true,
        },
      });
      if (!lease || lease.ownerBrowserId !== (student.browserIdentityId ?? "") || lease.studentId !== student.id) {
        throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah dipindahkan atau berubah.", 409);
      }

      const needsStudentWrite =
        !current.browserHeartbeatAt ||
        current.browserHeartbeatAt <= staleBefore ||
        current.takeoverBrowserId !== null ||
        current.takeoverRequestedAt !== null ||
        current.takeoverApprovedUntil !== null;
      const needsLeaseWrite =
        lease.lastHeartbeatAt <= staleBefore ||
        lease.transferBrowserId !== null ||
        lease.transferRequestedAt !== null ||
        lease.transferApprovedUntil !== null;

      if (needsStudentWrite) {
        const changed = await tx.student.updateMany({
          where: { id: student.id, sessionTokenHash: student.sessionTokenHash, browserIdentityId: student.browserIdentityId },
          data: { browserHeartbeatAt: now, takeoverBrowserId: null, takeoverRequestedAt: null, takeoverApprovedUntil: null },
        });
        if (!changed.count) return false;
      }
      if (needsLeaseWrite) {
        const leaseChanged = await tx.studentBrowserLease.updateMany({
          where: { nisn: student.nisn, ownerBrowserId: student.browserIdentityId ?? "", studentId: student.id },
          data: { lastHeartbeatAt: now, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
        });
        if (leaseChanged.count !== 1) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah dipindahkan atau berubah.", 409);
      }
      return true;
    });
    if (!heartbeatAccepted) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah dipindahkan atau berubah. Muat ulang halaman.", 409);
    const [currentStudent, currentExam] = await Promise.all([
      prisma.student.findUniqueOrThrow({
        where: { id: student.id },
        select: {
          status: true,
          isLocked: true,
          violationCount: true,
          violationCycleCount: true,
          recoveryRequired: true,
        },
      }),
      prisma.exam.findUnique({ where: { id: exam.id }, select: { status: true, endTime: true } }),
    ]);
    const isExamActive = currentExam?.status === "active" && (!currentExam.endTime || now <= currentExam.endTime);
    let currentIsLocked = currentStudent.isLocked;
    let currentStatus = currentStudent.status;
    let currentViolationCount = currentStudent.violationCount;
    let currentViolationCycleCount = currentStudent.violationCycleCount;
    let currentRecoveryRequired = currentStudent.recoveryRequired;

    // Catat perubahan IP sekali, dan gunakan siklus yang sama dengan event proctoring lain.
    if (clientIp && clientIp !== "unknown" && student.ipAddress !== clientIp && isExamActive && ["active", "disconnected"].includes(student.status)) {
      const policy = (exam.violationPolicy && typeof exam.violationPolicy === "object" ? exam.violationPolicy : {}) as Record<string, unknown>;
      const maxViolations = typeof policy.max_violations === "number" && policy.max_violations > 0 ? policy.max_violations : 3;
      const policyAction = typeof policy.action === "string" ? policy.action : "lock";
      const ipChange = await retrySerializable(() => prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const current = await tx.student.findUniqueOrThrow({ where: { id: student.id } });
        if (current.ipAddress === clientIp) return null;
        const counts = Boolean(current.ipAddress) && policy.detect_ip_change !== false && !current.isLocked;
        const nextCycle = current.violationCycleCount + (counts ? 1 : 0);
        const shouldLock = counts && nextCycle >= maxViolations && policyAction === "lock";
        const shouldRequireRecovery = !current.isLocked && !shouldLock && (current.recoveryRequired || nextCycle >= 2);
        const changed = await tx.student.updateMany({
          where: { id: student.id, ipAddress: current.ipAddress },
          data: {
            ipAddress: clientIp,
            ...(counts ? { violationCount: { increment: 1 }, violationCycleCount: { increment: 1 } } : {}),
            ...(shouldLock ? { isLocked: true } : {}),
            ...(shouldRequireRecovery ? { recoveryRequired: true } : {}),
          },
        });
        if (!changed.count) return null;
        const event = current.ipAddress ? await tx.proctoringEvent.create({
          data: {
            studentId: student.id, examId: exam.id, eventType: "ip_change",
            metadata: { oldIp: current.ipAddress, newIp: clientIp, detectedVia: "heartbeat" },
          },
        }) : null;
        const updated = await tx.student.findUniqueOrThrow({ where: { id: student.id } });
        return { event, student: updated, shouldLock };
      }, { isolationLevel: "Serializable" }), { backoffMs: 25 });
      if (ipChange) {
        currentIsLocked = ipChange.student.isLocked;
        currentViolationCount = ipChange.student.violationCount;
        currentViolationCycleCount = ipChange.student.violationCycleCount;
        currentRecoveryRequired = ipChange.student.recoveryRequired;
        if (ipChange.event) {
          const io = (globalThis as any).io;
          io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_violation", {
            studentId: student.id, name: student.name, nisn: student.nisn,
            violationCount: ipChange.student.violationCount,
            violationCycleCount: ipChange.student.violationCycleCount,
            recoveryRequired: ipChange.student.recoveryRequired,
            isLocked: ipChange.student.isLocked,
            event: { id: ipChange.event.id, eventType: "ip_change", timestamp: ipChange.event.timestamp.toISOString(), metadata: ipChange.event.metadata },
          });
        }
        if (ipChange.shouldLock) {
          const io = (globalThis as any).io;
          io?.of("/student-session").to(`student:${student.id}`).emit("student_locked", {
            message: "Batas pelanggaran tercapai dan sesi dikunci.", isLocked: true,
            violationCycleCount: ipChange.student.violationCycleCount,
          });
        }
      }
    }

    if (currentStudent.status === "disconnected" && isExamActive) {
      const restored = await prisma.student.updateMany({
        where: { id: student.id, examId: exam.id, status: "disconnected" },
        data: { status: "active" },
      });
      if (restored.count) currentStatus = "active";

      // Notify Teacher dashboard that student reconnected via HTTP heartbeat
      const io = (globalThis as any).io;
      if (io && restored.count) {
        try {
          io.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_presence", {
            studentId: student.id,
            name: student.name,
            nisn: student.nisn,
            status: "active",
            lastSeen: now.toISOString(),
          });
        } catch (socketErr) {
          console.error("Socket emit failed on heartbeat:", socketErr);
        }
      }
    }

    if (isExamActive && currentStatus === "active") publishStudentHeartbeat(exam.id, { studentId: student.id, name: student.name, nisn: student.nisn, status: currentStatus, isLocked: currentIsLocked, serverTime: now });

    // Cek pesan peringatan belum dibaca dari guru (Item 9b)
    const latestWarning = await prisma.warning.findFirst({
      where: { studentId: student.id, isRead: false },
      orderBy: { sentAt: "desc" },
    });

    return successResponse({
      studentId: student.id,
      status: currentStatus,
      isLocked: currentIsLocked,
      violationCount: currentViolationCount,
      violationCycleCount: currentViolationCycleCount,
      recoveryRequired: currentRecoveryRequired,
      isExamActive,
      serverTime: now.toISOString(),
      warning: latestWarning
        ? {
            id: latestWarning.id,
            message: latestWarning.message,
            sentAt: latestWarning.sentAt.toISOString(),
          }
        : null,
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === "P2034" || (err.code === "P2010" && ["40001", "40P01"].includes(String(err.meta?.code))))) {
      return errorResponse("HEARTBEAT_RETRY", "Sesi sedang disinkronkan. Coba lagi.", 409);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal memperbarui sinyal kehadiran"), 500);
  }
}
