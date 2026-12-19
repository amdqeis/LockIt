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
const eventSchema = z.object({
  eventType: eventTypeEnum,
  incidentId: z.string().uuid().optional(),
  timestamp: z.string().datetime().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  metadata: z.record(z.any()).optional(),
});
const batchEventSchema = z.object({ events: z.array(eventSchema).min(1).max(25) });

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
    const rateLimit = checkRateLimit(student.id, { windowMs: 60_000, max: 10, keyPrefix: "proctoring:batch" });
    if (!rateLimit.success) return errorResponse("TOO_MANY_REQUESTS", "Terlalu sering mengirim batch event", 429);
    const body = await req.json().catch(() => null);
    if (!body) return errorResponse("INVALID_BODY", "Request body harus berupa JSON", 400);
    const parsed = batchEventSchema.safeParse(body);
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "Data batch event tidak valid", 400, parsed.error.flatten());
    if (parsed.data.events.some((event) => !isMetadataWithinLimit(event.metadata))) {
      return errorResponse("VALIDATION_ERROR", "Metadata event melebihi batas ukuran", 400);
    }

    const accepted = parsed.data.events.filter((event) => !shouldIgnoreLegacyProctoringEvent(event.eventType, event.metadata));
    if (!accepted.length) {
      return successResponse({
        insertedCount: 0,
        ignoredCount: parsed.data.events.length,
        violationCount: student.violationCount,
        violationCycleCount: student.violationCycleCount,
        recoveryRequired: student.recoveryRequired,
        isLocked: student.isLocked,
      });
    }
    const withIds = accepted.map((event) => ({ ...event, incidentId: event.incidentId || crypto.randomUUID() }));
    const uniqueById = new Map(withIds.map((event) => [event.incidentId, event]));
    const candidateEvents = [...uniqueById.values()];
    const policy = (exam.violationPolicy && typeof exam.violationPolicy === "object" ? exam.violationPolicy : {}) as Record<string, unknown>;
    const maxViolations = typeof policy.max_violations === "number" && policy.max_violations > 0 ? policy.max_violations : 3;
    const policyAction = typeof policy.action === "string" ? policy.action : "lock";

    const result = await prisma.$transaction(async (tx) => {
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
        return {
          insertedCount: 0,
          current,
          freshEvents: [] as typeof candidateEvents,
          wasLocked: true,
          screenshotLock: false,
          autoEnded: false,
        };
      }
      if (!["active", "disconnected"].includes(current.status)) {
        throw new AppError("EXAM_NOT_ACTIVE", "Sesi proctoring tidak aktif", 403);
      }
      if (current.isLocked) {
        return {
          insertedCount: 0,
          current,
          freshEvents: [] as typeof candidateEvents,
          wasLocked: true,
          screenshotLock: false,
          autoEnded: false,
        };
      }
      const existing = await tx.proctoringEvent.findMany({
        where: { studentId: student.id, incidentId: { in: candidateEvents.map((event) => event.incidentId) } },
        select: { incidentId: true },
      });
      const existingIds = new Set(existing.map((event) => event.incidentId));
      const freshEvents = candidateEvents.filter((event) => !existingIds.has(event.incidentId));
      if (!freshEvents.length) {
        return {
          insertedCount: 0,
          current,
          freshEvents: [] as typeof freshEvents,
          wasLocked: current.isLocked,
          screenshotLock: false,
          autoEnded: false,
        };
      }

      const now = new Date();
      const created = await tx.proctoringEvent.createMany({
        data: freshEvents.map((event) => {
          const normalized = normalizeProctoringEventForStorage(event.eventType, event.metadata, event.timestamp);
          return {
            studentId: student.id,
            examId: exam.id,
            eventType: normalized.storedEventType,
            incidentId: event.incidentId,
            timestamp: now,
            durationMs: event.durationMs || null,
            metadata: normalized.metadata ? (normalized.metadata as any) : undefined,
          };
        }),
        skipDuplicates: true,
      });

      const counts = freshEvents.filter((event) => isViolation(event.eventType, policy)).length;
      const cycleCount = current.violationCycleCount + counts;
      const screenshotIncident = freshEvents.some((event) => event.eventType === "screenshot") && isScreenshotDetectionEnabled(policy);
      const enforcesBlocking = policyAction === "lock" || policyAction === "auto_end";
      const screenshotLock = screenshotIncident && enforcesBlocking;
      const thresholdReached = counts > 0 && cycleCount >= maxViolations;
      const shouldAutoEnd = policyAction === "auto_end" && (screenshotLock || thresholdReached);
      const shouldLock = !shouldAutoEnd && policyAction === "lock" && (screenshotLock || thresholdReached);
      const shouldRequireRecovery = !shouldLock && !shouldAutoEnd && (current.recoveryRequired || (counts > 0 && cycleCount >= 2));
      const submittedAt = shouldAutoEnd ? now : undefined;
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
      return {
        insertedCount: created.count,
        current: updated,
        freshEvents,
        wasLocked: current.isLocked,
        screenshotLock,
        autoEnded: shouldAutoEnd,
      };
    }, { maxWait: 15_000, timeout: 15_000 });

    if (result.insertedCount) {
      logger.info("Proctoring batch recorded", {
        examId: exam.id,
        studentId: student.id,
        insertedCount: result.insertedCount,
        isLocked: result.current.isLocked,
        autoEnded: result.autoEnded,
      });
      const io = (globalThis as any).io;
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_violation_batch", {
        studentId: student.id, name: student.name, nisn: student.nisn,
        violationCount: result.current.violationCount, violationCycleCount: result.current.violationCycleCount,
        recoveryRequired: result.current.recoveryRequired,
        isLocked: result.current.isLocked, eventsCount: result.insertedCount,
      });
      if (!result.wasLocked && result.screenshotLock) {
        for (const event of result.freshEvents) {
          if (event.eventType === "screenshot") {
            io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("screenshot_detected", {
              studentId: student.id, name: student.name, nisn: student.nisn,
              timestamp: new Date().toISOString(), violationCount: result.current.violationCount,
            });
          }
        }
      }
      if (result.autoEnded) {
        io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_submitted", {
          studentId: student.id, studentName: student.name, status: "submitted", submittedAt: result.current.submittedAt?.toISOString() ?? new Date().toISOString(),
        });
        io?.of("/student-session").to(`student:${student.id}`).emit("session_unavailable", {
          message: "Batas pelanggaran tercapai dan ujian otomatis dikumpulkan.",
        });
      } else if (!result.wasLocked && result.current.isLocked) {
        io?.of("/student-session").to(`student:${student.id}`).emit("student_locked", {
          message: result.screenshotLock ? "Shortcut screenshot terdeteksi dan sesi dikunci." : "Batas pelanggaran tercapai dan sesi dikunci.",
          isLocked: true, violationCycleCount: result.current.violationCycleCount,
        });
      }
    }
    return successResponse({
      insertedCount: result.insertedCount,
      ignoredCount: parsed.data.events.length - accepted.length,
      violationCount: result.current.violationCount,
      violationCycleCount: result.current.violationCycleCount,
      recoveryRequired: result.current.recoveryRequired,
      isLocked: result.current.isLocked,
      autoEnded: result.autoEnded,
    });
  } catch (err: any) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mencatat batch proctoring event"), 500);
  }
}
