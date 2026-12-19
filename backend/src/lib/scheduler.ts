import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";

type SchedulerState = {
  activeTimers: Map<string, NodeJS.Timeout>;
  sweepStarted: boolean;
  cleanupStarted: boolean;
  metrics: {
    sweepRuns: number;
    examsAutoEnded: number;
    sweepErrors: number;
  };
};

const globalScheduler = globalThis as typeof globalThis & { __eduquasSchedulerState?: SchedulerState };
const state = (globalScheduler.__eduquasSchedulerState ??= {
  activeTimers: new Map<string, NodeJS.Timeout>(),
  sweepStarted: false,
  cleanupStarted: false,
  metrics: {
    sweepRuns: 0,
    examsAutoEnded: 0,
    sweepErrors: 0,
  },
});

export function getSchedulerMetrics() {
  return {
    activeTimers: state.activeTimers.size,
    sweepStarted: state.sweepStarted,
    cleanupStarted: state.cleanupStarted,
    ...state.metrics,
  };
}

export function scheduleExamAutoEnd(examId: string, endTime: Date, ioInstance?: any) {
  if (state.activeTimers.has(examId)) {
    clearTimeout(state.activeTimers.get(examId)!);
    state.activeTimers.delete(examId);
  }

  const delayMs = Math.max(0, endTime.getTime() - Date.now());

  const timer = setTimeout(async () => {
    try {
      logger.info("Auto-ending exam", { examId });
      await executeExamEnd(examId, ioInstance, true);
    } catch (err) {
      logger.error("Error auto-ending exam, retrying once in 10s", { examId, err: String(err) });
      setTimeout(() => {
        void executeExamEnd(examId, ioInstance, true).catch((retryErr) => {
          logger.error("Retry auto-ending exam failed", { examId, err: String(retryErr) });
        });
      }, 10_000).unref();
    } finally {
      if (state.activeTimers.get(examId) === timer) state.activeTimers.delete(examId);
    }
  }, delayMs);
  timer.unref();

  state.activeTimers.set(examId, timer);
  logger.info("Scheduled auto-end for exam", { examId, delaySeconds: Math.round(delayMs / 1000) });
}

export function cancelExamAutoEnd(examId: string) {
  if (state.activeTimers.has(examId)) {
    clearTimeout(state.activeTimers.get(examId)!);
    state.activeTimers.delete(examId);
    logger.info("Cancelled auto-end timer", { examId });
  }
}

export async function executeExamEnd(examId: string, ioInstance?: any, onlyIfExpired = false) {
  const now = new Date();
  const ended = await prisma.$transaction(async tx => {
    const changed = await tx.exam.updateMany({
      where: { id: examId, status: "active", ...(onlyIfExpired ? { endTime: { lte: now } } : {}) },
      data: { status: "ended", accessCode: null },
    });
    if (!changed.count) return false;
    await tx.$executeRaw`
      WITH collected AS (
        UPDATE students SET status = 'submitted', submitted_at = clock_timestamp()
        WHERE exam_id = ${examId} AND status IN ('active', 'disconnected')
        RETURNING id
      )
      INSERT INTO grading_jobs (student_id) SELECT id FROM collected
      ON CONFLICT (student_id) DO NOTHING
    `;
    return true;
  }, { timeout: 30_000 });

  if (ended) {
    state.metrics.examsAutoEnded += 1;
    logger.info("Exam ended and active participants collected", { examId, onlyIfExpired });
  }

  if (ended && ioInstance) {
    try {
      ioInstance.of("/teacher-dashboard").to(`exam:${examId}`).emit("exam_ended", {
        examId,
        endedAt: now.toISOString(),
      });
      ioInstance.of("/student-session").to(`exam:${examId}`).emit("exam_ended", {
        examId,
        message: "Waktu ujian telah berakhir. Jawaban Anda otomatis dikumpulkan.",
      });
    } catch (socketErr) {
      logger.error("Socket broadcast error on exam end", { examId, err: String(socketErr) });
    }
  }
}

// Reschedule all active exams on server boot
let sweepIntervalStarted = false;

export async function sweepExpiredExams(ioInstance?: any) {
  try {
    const expired = await prisma.exam.findMany({
      where: { status: "active", endTime: { lte: new Date() } },
      select: { id: true },
      take: 25,
    });
    for (const exam of expired) {
      await executeExamEnd(exam.id, ioInstance);
    }
  } catch (err) {
    logger.error(`Error sweeping expired exams`, { err: String(err) });
  }
}

export async function rescheduleActiveExamsOnBoot(ioInstance?: any) {
  if (!state.sweepStarted) {
    state.sweepStarted = true;
    let sweeping = false;
    const timer = setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      state.metrics.sweepRuns += 1;
      try {
        const expired = await prisma.exam.findMany({
          where: { status: "active", endTime: { lte: new Date() } },
          select: { id: true },
          take: 25,
        });
        for (const exam of expired) await executeExamEnd(exam.id, ioInstance, true);
      } catch (err) {
        state.metrics.sweepErrors += 1;
        logger.error("Error sweeping expired exams", { err: String(err) });
      } finally {
        sweeping = false;
      }
    }, 45_000);
    timer.unref();
  }
  try {
    if (!sweepIntervalStarted && typeof setInterval !== "undefined") {
      sweepIntervalStarted = true;
      const sweepTimer = setInterval(() => {
        void sweepExpiredExams(ioInstance);
      }, 45_000);
      sweepTimer.unref();
    }
    const activeExams = await prisma.exam.findMany({
      where: { status: "active" },
      select: { id: true, endTime: true },
    });

    const now = Date.now();
    for (const exam of activeExams) {
      if (exam.endTime) {
        if (exam.endTime.getTime() <= now) {
          logger.warn("Exam end time passed during downtime, ending now", { examId: exam.id });
          await executeExamEnd(exam.id, ioInstance, true);
        } else {
          scheduleExamAutoEnd(exam.id, exam.endTime, ioInstance);
        }
      }
    }
  } catch (err) {
    logger.error("Error rescheduling exams on boot", { err: String(err) });
  }
}

// ─── MED-05: Cleanup expired/revoked refresh tokens ────────────────────────────
export async function cleanupExpiredTokens(): Promise<void> {
  try {
    const result = await prisma.refreshToken.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: new Date() } },
          { isRevoked: true },
        ],
      },
    });
    if (result.count > 0) {
      logger.info("Cleaned up expired/revoked refresh tokens", { count: result.count });
    }
  } catch (err) {
    logger.error("Error cleaning up refresh tokens", { err: String(err) });
  }
}

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
if (typeof setInterval !== "undefined" && !state.cleanupStarted) {
  state.cleanupStarted = true;
  const cleanupTimer = setInterval(cleanupExpiredTokens, SIX_HOURS_MS);
  cleanupTimer.unref();
}
