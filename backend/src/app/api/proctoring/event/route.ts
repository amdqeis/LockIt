import { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { checkRateLimit } from "@/lib/rate-limit";
import { AppError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { lockExamStudent } from "@/services/exam-submission";
import {
  CLIENT_PROCTORING_EVENT_TYPES,
  isMetadataWithinLimit,
  isScreenshotDetectionEnabled,
  isViolation,
  normalizeProctoringEventForStorage,
  shouldIgnoreLegacyProctoringEvent,
} from "@/lib/proctoring-events";

const eventTypeEnum = z.enum(CLIENT_PROCTORING_EVENT_TYPES);
const proctoringEventSchema = z.object({
  eventType: eventTypeEnum,
  incidentId: z.string().uuid().optional(),
  timestamp: z.string().datetime().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  metadata: z.record(z.any()).optional(),
});

export async function POST(req: NextRequest) {
  try {
    const { student } = await authenticateStudent(req);
    const exam = student.exam;
    if (!["active", "disconnected"].includes(student.status)) {
      return errorResponse("EXAM_NOT_ACTIVE", "Sesi proctoring tidak aktif", 403);
    }
    if (exam.status !== "active" || (exam.endTime && new Date() > exam.endTime)) {
      return errorResponse("EXAM_NOT_ACTIVE", "Ujian tidak sedang berlangsung", 403);
    }
    const rateLimit = checkRateLimit(student.id, { windowMs: 60_000, max: 60, keyPrefix: "proctoring:single" });
    if (!rateLimit.success) return errorResponse("TOO_MANY_REQUESTS", "Terlalu banyak pengiriman event", 429);
    const body = await req.json().catch(() => null);
    if (!body) return errorResponse("INVALID_BODY", "Request body harus berupa JSON", 400);
    const parsed = proctoringEventSchema.safeParse(body);
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "Data event tidak valid", 400, parsed.error.flatten());
    const { eventType, incidentId, timestamp, durationMs, metadata } = parsed.data;
    if (!isMetadataWithinLimit(metadata)) {
      return errorResponse("VALIDATION_ERROR", "Metadata event melebihi batas ukuran", 400);
    }
    if (shouldIgnoreLegacyProctoringEvent(eventType, metadata)) {
      return successResponse({
        eventId: null,
        ignored: true,
        violationCount: student.violationCount,
        violationCycleCount: student.violationCycleCount,
        recoveryRequired: student.recoveryRequired,
        isLocked: student.isLocked,
      });
    }

    const idempotencyKey = incidentId || crypto.randomUUID();
    const policy = (exam.violationPolicy && typeof exam.violationPolicy === "object" ? exam.violationPolicy : {}) as Record<string, unknown>;
    const maxViolations = typeof policy.max_violations === "number" && policy.max_violations > 0 ? policy.max_violations : 3;
    const policyAction = typeof policy.action === "string" ? policy.action : "lock";
    const { storedEventType, metadata: normalizedMetadata } = normalizeProctoringEventForStorage(eventType, metadata, timestamp);
    let result;
    try {
      result = await prisma.$transaction(async (tx) => {
        await lockExamStudent(tx, student.id);
        const current = await tx.student.findUniqueOrThrow({ where: { id: student.id } });
        if (current.sessionTokenHash !== student.sessionTokenHash || current.browserIdentityId !== student.browserIdentityId) {
          throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ini telah dipindahkan ke browser lain.", 409);
        }
        if (student.browserIdentityId) {
          const lease = await tx.studentBrowserLease.findUnique({ where: { nisn: student.nisn }, select: { ownerBrowserId: true } });
          if (!lease || lease.ownerBrowserId !== student.browserIdentityId) {
            throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ini telah dipindahkan ke browser lain.", 409);
          }
        }
        if (!["active", "disconnected"].includes(current.status)) {
          throw new AppError("EXAM_NOT_ACTIVE", "Sesi proctoring tidak aktif", 403);
        }
        if (current.isLocked) {
          return { event: null, updated: current, screenshotLock: false, autoEnded: false, alreadyLocked: true };
        }
        const event = await tx.proctoringEvent.create({
          data: {
            studentId: student.id,
            examId: exam.id,
            eventType: storedEventType,
            incidentId: idempotencyKey,
            timestamp: new Date(),
            durationMs: durationMs || null,
            metadata: normalizedMetadata ? (normalizedMetadata as any) : undefined,
          },
        });
        const counts = isViolation(eventType, policy) ? 1 : 0;
        const cycleCount = current.violationCycleCount + counts;
        const screenshotIncident = eventType === "screenshot" && isScreenshotDetectionEnabled(policy);
        const enforcesBlocking = policyAction === "lock" || policyAction === "auto_end";
        const screenshotLock = screenshotIncident && enforcesBlocking;
        const thresholdReached = counts > 0 && cycleCount >= maxViolations;
        const shouldAutoEnd = policyAction === "auto_end" && (screenshotLock || thresholdReached);
        const shouldLock = !shouldAutoEnd && policyAction === "lock" && (screenshotLock || thresholdReached);
        const shouldRequireRecovery = !shouldLock && !shouldAutoEnd && (current.recoveryRequired || (counts > 0 && cycleCount >= 2));
        const submittedAt = shouldAutoEnd ? new Date() : undefined;
        const updated = counts || shouldLock || shouldAutoEnd || (shouldRequireRecovery !== current.recoveryRequired)
          ? await tx.student.update({
              where: { id: student.id },
              data: {
                violationCount: { increment: counts },
                violationCycleCount: { increment: counts },
                ...(shouldLock ? { isLocked: true } : {}),
                ...(shouldRequireRecovery ? { recoveryRequired: true } : {}),
                ...(shouldAutoEnd ? { status: "submitted", submittedAt } : {}),
              },
            })
          : current;
        if (shouldAutoEnd) {
          await tx.gradingJob.upsert({
            where: { studentId: student.id },
            create: { studentId: student.id },
            update: {},
          });
        }
        return { event, updated, screenshotLock, autoEnded: shouldAutoEnd, alreadyLocked: false };
      }, { maxWait: 15_000, timeout: 15_000 });
    } catch (err: any) {
      if (incidentId && err?.code === "P2002") {
        const [existing, current] = await Promise.all([
          prisma.proctoringEvent.findFirst({ where: { studentId: student.id, incidentId } }),
          prisma.student.findUniqueOrThrow({ where: { id: student.id } }),
        ]);
        return successResponse({
          eventId: existing?.id ?? null,
          duplicate: true,
          violationCount: current.violationCount,
          violationCycleCount: current.violationCycleCount,
          recoveryRequired: current.recoveryRequired,
          isLocked: current.isLocked,
          screenshotEnforced: false,
        });
      }
      throw err;
    }

    if (result.alreadyLocked) {
      return successResponse({
        eventId: null,
        ignored: true,
        alreadyLocked: true,
        violationCount: result.updated.violationCount,
        violationCycleCount: result.updated.violationCycleCount,
        recoveryRequired: result.updated.recoveryRequired,
        isLocked: result.updated.isLocked,
        screenshotEnforced: false,
      });
    }

    if (result.updated.isLocked || result.autoEnded) {
      logger.info("Proctoring enforcement applied", {
        examId: exam.id,
        studentId: student.id,
        eventType: storedEventType,
        isLocked: result.updated.isLocked,
        autoEnded: result.autoEnded,
      });
    }
    const io = (globalThis as any).io;
    if (result.event && (eventType !== "screenshot" || result.screenshotLock || policyAction !== "lock")) {
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_violation", {
        studentId: student.id, name: student.name, nisn: student.nisn,
        violationCount: result.updated.violationCount, violationCycleCount: result.updated.violationCycleCount,
        recoveryRequired: result.updated.recoveryRequired,
        isLocked: result.updated.isLocked,
        event: { id: result.event.id, incidentId: result.event.incidentId, eventType: result.event.eventType, timestamp: result.event.timestamp.toISOString(), durationMs: result.event.durationMs, metadata: result.event.metadata },
      });
    }
    if (result.screenshotLock && result.event) {
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("screenshot_detected", {
        studentId: student.id, name: student.name, nisn: student.nisn, timestamp: result.event.timestamp.toISOString(), violationCount: result.updated.violationCount,
      });
    }
    if (result.autoEnded) {
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_submitted", {
        studentId: student.id, studentName: student.name, status: "submitted", submittedAt: result.updated.submittedAt?.toISOString() ?? new Date().toISOString(),
      });
      io?.of("/student-session").to(`student:${student.id}`).emit("session_unavailable", {
        message: "Batas pelanggaran tercapai dan ujian otomatis dikumpulkan.",
      });
    } else if (result.updated.isLocked && !student.isLocked) {
      io?.of("/student-session").to(`student:${student.id}`).emit("student_locked", {
        message: result.screenshotLock ? "Shortcut screenshot terdeteksi dan sesi dikunci." : "Batas pelanggaran tercapai dan sesi dikunci.",
        isLocked: true, violationCycleCount: result.updated.violationCycleCount,
      });
    }
    return successResponse({
      eventId: result.event?.id ?? null,
      incidentId: idempotencyKey,
      violationCount: result.updated.violationCount,
      violationCycleCount: result.updated.violationCycleCount,
      recoveryRequired: result.updated.recoveryRequired,
      isLocked: result.updated.isLocked,
      autoEnded: result.autoEnded,
      screenshotEnforced: result.screenshotLock,
    });
  } catch (err: any) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mencatat event proctoring"), 500);
  }
}
