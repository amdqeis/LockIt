import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Server } from "socket.io";
import { logger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { applyAssignmentToQuestions, parseStudentAssignment } from "@/lib/student-assignment";
import { calculateQuestionScore, type calculateScore, type ScoredQuestion } from "./score-calculation";

export const gradingSummarySelect = {
  status: true, finalScore: true, totalPoints: true, earnedPoints: true, correctCount: true,
  pendingManualCount: true, totalQuestions: true,
} satisfies Prisma.GradingJobSelect;

const questionSelect = {
  id: true, examId: true, type: true, points: true, correctAnswer: true, options: true,
} satisfies Prisma.QuestionSelect;

type Claim = { studentId: string; attempts: number };
type Summary = ReturnType<typeof calculateScore> & { totalQuestions: number };
type SavedGrade = Prisma.GradingJobGetPayload<{ select: typeof gradingSummarySelect }>;

type GradingWorkerMetrics = {
  batchesClaimed: number;
  jobsGraded: number;
  correctionsApplied: number;
  transientRetries: number;
  permanentFailures: number;
  workerErrors: number;
};

type GradingWorkerState = {
  started: boolean;
  io: Server | undefined;
  consecutiveErrors: number;
  metrics: GradingWorkerMetrics;
};

const globalGrading = globalThis as typeof globalThis & { __eduquasGradingWorker?: GradingWorkerState };
const workerState = (globalGrading.__eduquasGradingWorker ??= {
  started: false,
  io: undefined,
  consecutiveErrors: 0,
  metrics: {
    batchesClaimed: 0,
    jobsGraded: 0,
    correctionsApplied: 0,
    transientRetries: 0,
    permanentFailures: 0,
    workerErrors: 0,
  },
});

export function getGradingWorkerMetrics(): GradingWorkerMetrics {
  return { ...workerState.metrics };
}

export function publishedGrade(grade?: SavedGrade | null): Summary | null {
  if (grade?.status !== "completed" || grade.finalScore === null || grade.totalPoints === null ||
    grade.earnedPoints === null || grade.correctCount === null || grade.pendingManualCount === null ||
    grade.totalQuestions === null) return null;
  const { finalScore, totalPoints, earnedPoints, correctCount, pendingManualCount, totalQuestions } = grade;
  return { finalScore, totalPoints, earnedPoints, correctCount, pendingManualCount, totalQuestions };
}

export function isAutoGradingPending(grade?: { status: string } | null) {
  return !!grade && grade.status !== "completed";
}

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 24;
const TRANSIENT_PRISMA_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"]);

function isTransientDbError(error: unknown): string | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError && TRANSIENT_PRISMA_CODES.has(error.code)) {
    return error.code;
  }
  if (error instanceof Prisma.PrismaClientInitializationError || error instanceof Prisma.PrismaClientRustPanicError) {
    return error.name;
  }
  return null;
}

function backoffDelayMs(attempts: number): number {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempts));
  return base + Math.floor(Math.random() * 500);
}

async function finishClaim(token: string, ids: string[]) {
  return prisma.$transaction(async tx => {
    const owned = await tx.$queryRaw<Array<{ studentId: string }>>`
      SELECT student_id AS "studentId" FROM grading_jobs
      WHERE claim_token = ${token} AND student_id IN (${Prisma.join(ids)})
      ORDER BY student_id FOR UPDATE
    `;
    if (!owned.length) return { results: [], correctionsCount: 0 };

    const students = await tx.student.findMany({
      where: { id: { in: owned.map(job => job.studentId) }, status: "submitted" },
      select: {
        id: true, examId: true, assignedQuestions: true,
        answers: { select: { id: true, questionId: true, selectedOption: true, isCorrect: true } },
      },
    });
    const examIds = [...new Set(students.map(student => student.examId))];
    const questions = examIds.length
      ? await tx.question.findMany({
          where: { examId: { in: examIds } },
          select: questionSelect,
        })
      : [];
    const questionsByExam = new Map<string, ScoredQuestion[]>();
    for (const question of questions) {
      const group = questionsByExam.get(question.examId) ?? [];
      group.push(question);
      questionsByExam.set(question.examId, group);
    }

    const corrections: { id: string; is_correct: boolean }[] = [];
    const results = students.map(student => {
      const assigned = applyAssignmentToQuestions(questionsByExam.get(student.examId) ?? [], parseStudentAssignment(student.assignedQuestions));
      const byQuestion = new Map(student.answers.map(answer => [answer.questionId, answer]));
      let totalPoints = 0;
      let earnedPoints = 0;
      let correctCount = 0;
      let pendingManualCount = 0;

      for (const question of assigned) {
        totalPoints += question.points;
        const answer = byQuestion.get(question.id);
        const qScore = calculateQuestionScore(question, answer);

        earnedPoints += qScore.earnedPoints;
        if (qScore.isFullCorrect) correctCount++;
        if (qScore.pendingManual) pendingManualCount++;
        if (answer && question.type !== "short_answer" && answer.isCorrect !== qScore.isFullCorrect) {
          corrections.push({ id: answer.id, is_correct: qScore.isFullCorrect });
        }
      }

      const roundedEarnedPoints = Math.round(earnedPoints * 100) / 100;
      const finalScore = totalPoints ? Math.round((roundedEarnedPoints / totalPoints) * 1000) / 10 : 0;

      return {
        studentId: student.id,
        examId: student.examId,
        totalPoints,
        earnedPoints: roundedEarnedPoints,
        correctCount,
        pendingManualCount,
        finalScore,
        totalQuestions: assigned.length,
      };
    });

    if (corrections.length) {
      await tx.$executeRaw`
        UPDATE answers a SET is_correct = c.is_correct
        FROM jsonb_to_recordset(${JSON.stringify(corrections)}::jsonb) AS c(id text, is_correct boolean)
        WHERE a.id = c.id AND a.is_correct IS DISTINCT FROM c.is_correct
      `;
    }
    if (results.length) {
      await tx.$executeRaw`
        UPDATE grading_jobs j SET status = 'completed', claim_token = NULL, last_error = NULL,
          completed_at = clock_timestamp(), final_score = s."finalScore", total_points = s."totalPoints",
          earned_points = s."earnedPoints", correct_count = s."correctCount",
          pending_manual_count = s."pendingManualCount", total_questions = s."totalQuestions"
        FROM jsonb_to_recordset(${JSON.stringify(results)}::jsonb) AS s(
          "studentId" text, "finalScore" double precision, "totalPoints" double precision, "earnedPoints" double precision,
          "correctCount" integer, "pendingManualCount" integer, "totalQuestions" integer
        )
        WHERE j.student_id = s."studentId" AND j.claim_token = ${token}
      `;
    }
    const nonSubmittedIds = owned
      .map(job => job.studentId)
      .filter(id => !students.some(student => student.id === id));
    if (nonSubmittedIds.length) {
      await tx.gradingJob.updateMany({
        where: { claimToken: token, studentId: { in: nonSubmittedIds } },
        data: { status: "failed", claimToken: null, lastError: "STUDENT_NOT_SUBMITTED" },
      });
    }

    return { results, correctionsCount: corrections.length };
  }, { maxWait: 15_000, timeout: 30_000 });
}

export async function processGradingBatch(io?: Server) {
  const token = randomUUID();
  const claimed = await prisma.$queryRaw<Claim[]>`
    WITH next_jobs AS (
      SELECT student_id FROM grading_jobs
      WHERE status IN ('queued', 'processing') AND available_at <= now()
      ORDER BY available_at, student_id LIMIT ${BATCH_SIZE} FOR UPDATE SKIP LOCKED
    )
    UPDATE grading_jobs j
    SET status = 'processing', attempts = j.attempts + 1, claim_token = ${token},
      available_at = now() + interval '60 seconds'
    FROM next_jobs q WHERE j.student_id = q.student_id
    RETURNING j.student_id AS "studentId", j.attempts
  `;
  if (!claimed.length) return false;
  workerState.metrics.batchesClaimed += 1;

  const expired = claimed.filter(job => job.attempts > MAX_ATTEMPTS);
  if (expired.length) {
    await prisma.gradingJob.updateMany({
      where: { claimToken: token, studentId: { in: expired.map(job => job.studentId) } },
      data: { status: "failed", claimToken: null, lastError: "WORKER_LEASE_EXPIRED" },
    });
    workerState.metrics.permanentFailures += expired.length;
    logger.warn("Grading jobs exceeded max attempts", { count: expired.length });
  }
  const jobs = claimed.filter(job => job.attempts <= MAX_ATTEMPTS);
  if (!jobs.length) return true;

  async function grade(batch: Claim[]): Promise<void> {
    const startedAt = Date.now();
    let outcome;
    try {
      outcome = await finishClaim(token, batch.map(job => job.studentId));
    } catch (error) {
      const transientCode = isTransientDbError(error);
      if (transientCode) {
        const retryable = batch.filter(job => job.attempts < MAX_ATTEMPTS);
        const exhausted = batch.filter(job => job.attempts >= MAX_ATTEMPTS);
        const maxBatchAttempt = retryable.reduce((max, job) => Math.max(max, job.attempts), 1);
        const delayMs = backoffDelayMs(maxBatchAttempt);
        try {
          if (retryable.length) {
            await prisma.gradingJob.updateMany({
              where: { claimToken: token, studentId: { in: retryable.map(job => job.studentId) } },
              data: {
                status: "queued",
                claimToken: null,
                lastError: transientCode,
                availableAt: new Date(Date.now() + delayMs),
              },
            });
            workerState.metrics.transientRetries += retryable.length;
          }
          if (exhausted.length) {
            await prisma.gradingJob.updateMany({
              where: { claimToken: token, studentId: { in: exhausted.map(job => job.studentId) } },
              data: { status: "failed", claimToken: null, lastError: transientCode },
            });
            workerState.metrics.permanentFailures += exhausted.length;
          }
        } catch (requeueError) {
          logger.error("Failed to release grading batch after transient DB error", {
            batchSize: batch.length,
            reason: transientCode,
            err: requeueError instanceof Error ? requeueError.name : "UnknownError",
          });
        }
        logger.warn("Transient DB error in grading batch", {
          reason: transientCode,
          retryableCount: retryable.length,
          exhaustedCount: exhausted.length,
          backoffMs: delayMs,
        });
        return;
      }
      if (batch.length > 1) {
        // Separate a bad record from otherwise valid submissions.
        const middle = Math.ceil(batch.length / 2);
        await grade(batch.slice(0, middle));
        await grade(batch.slice(middle));
        return;
      }
      const [job] = batch;
      const reason = error instanceof Prisma.PrismaClientKnownRequestError ? error.code
        : error instanceof Error ? error.name : "GRADING_ERROR";
      const failed = job.attempts >= MAX_ATTEMPTS;
      await prisma.gradingJob.updateMany({
        where: { studentId: job.studentId, claimToken: token },
        data: {
          status: failed ? "failed" : "queued",
          claimToken: null,
          lastError: reason,
          availableAt: new Date(Date.now() + backoffDelayMs(job.attempts)),
        },
      });
      if (failed) workerState.metrics.permanentFailures += 1;
      else workerState.metrics.transientRetries += 1;
      logger.error("Grading job failed", { studentId: job.studentId, attempts: job.attempts, reason, permanent: failed });
      return;
    }

    workerState.metrics.jobsGraded += outcome.results.length;
    workerState.metrics.correctionsApplied += outcome.correctionsCount;
    if (outcome.results.length) {
      logger.info("Grading batch completed", {
        gradedCount: outcome.results.length,
        correctionsCount: outcome.correctionsCount,
        durationMs: Date.now() - startedAt,
      });
    }
    // Send one notification per exam, so a batch does not trigger one reload per student.
    for (const examId of new Set(outcome.results.map(result => result.examId))) {
      io?.of("/teacher-dashboard").to(`exam:${examId}`).emit("grading_updated");
    }
  }

  await grade(jobs);
  return true;
}

export function startGradingWorker(io: Server) {
  workerState.io = io;
  if (workerState.started) return;
  workerState.started = true;

  async function tick() {
    let worked = false;
    let delayMs = 400;
    try {
      worked = await processGradingBatch(workerState.io);
      workerState.consecutiveErrors = 0;
      delayMs = worked ? 25 : 400;
    } catch (error) {
      workerState.consecutiveErrors += 1;
      workerState.metrics.workerErrors += 1;
      delayMs = Math.min(30_000, 400 * 2 ** Math.min(workerState.consecutiveErrors, 7)) + Math.floor(Math.random() * 300);
      logger.error("Grading worker unavailable", {
        consecutiveErrors: workerState.consecutiveErrors,
        backoffMs: delayMs,
        err: error instanceof Error ? error.name : "UnknownError",
      });
    }
    const timer = setTimeout(tick, delayMs);
    timer.unref();
  }
  void tick();
}
