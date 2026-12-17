import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Server } from "socket.io";
import { prisma } from "@/lib/prisma";
import { applyAssignmentToQuestions, parseStudentAssignment } from "@/lib/student-assignment";
import { calculateQuestionScore, calculateScore, type ScoredQuestion } from "./score-calculation";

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

async function finishClaim(token: string, ids: string[]) {
  return prisma.$transaction(async tx => {
    const owned = await tx.$queryRaw<Array<{ studentId: string }>>`
      SELECT student_id AS "studentId" FROM grading_jobs
      WHERE claim_token = ${token} AND student_id IN (${Prisma.join(ids)})
      ORDER BY student_id FOR UPDATE
    `;
    if (!owned.length) return [];

    const students = await tx.student.findMany({
      where: { id: { in: owned.map(job => job.studentId) }, status: "submitted" },
      select: {
        id: true, examId: true, assignedQuestions: true,
        answers: { select: { id: true, questionId: true, selectedOption: true, isCorrect: true } },
      },
    });
    const questions = await tx.question.findMany({
      where: { examId: { in: [...new Set(students.map(student => student.examId))] } },
      select: questionSelect,
    });
    const questionsByExam = new Map<string, ScoredQuestion[]>();
    for (const question of questions) {
      const group = questionsByExam.get(question.examId) ?? [];
      group.push(question);
      questionsByExam.set(question.examId, group);
    }

    const corrections: { id: string; is_correct: boolean }[] = [];
    const results = students.map(student => {
      const assigned = applyAssignmentToQuestions(questionsByExam.get(student.examId) ?? [], parseStudentAssignment(student.assignedQuestions));
      const byId = new Map(assigned.map(question => [question.id, question]));
      for (const answer of student.answers) {
        const question = byId.get(answer.questionId);
        if (!question || question.type === "short_answer") continue;
        const correct = calculateQuestionScore(question, answer).isFullCorrect;
        if (answer.isCorrect !== correct) corrections.push({ id: answer.id, is_correct: correct });
      }
      return { studentId: student.id, examId: student.examId, ...calculateScore(assigned, student.answers), totalQuestions: assigned.length };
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
    await tx.gradingJob.updateMany({
      where: { claimToken: token, studentId: { in: owned.map(job => job.studentId).filter(id => !students.some(student => student.id === id)) } },
      data: { status: "failed", claimToken: null, lastError: "STUDENT_NOT_SUBMITTED" },
    });

    return results;
  }, { timeout: 15_000 });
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

  const expired = claimed.filter(job => job.attempts > MAX_ATTEMPTS);
  if (expired.length) {
    await prisma.gradingJob.updateMany({
      where: { claimToken: token, studentId: { in: expired.map(job => job.studentId) } },
      data: { status: "failed", claimToken: null, lastError: "WORKER_LEASE_EXPIRED" },
    });
  }
  const jobs = claimed.filter(job => job.attempts <= MAX_ATTEMPTS);
  if (!jobs.length) return true;

  async function grade(batch: Claim[]): Promise<void> {
    let results;
    try {
      results = await finishClaim(token, batch.map(job => job.studentId));
    } catch (error) {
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
      await prisma.gradingJob.updateMany({
        where: { studentId: job.studentId, claimToken: token },
        data: {
          status: job.attempts >= MAX_ATTEMPTS ? "failed" : "queued",
          claimToken: null,
          lastError: reason,
          availableAt: new Date(Date.now() + 1000 * 2 ** job.attempts),
        },
      });
      console.error("Grading job failed", { studentId: job.studentId, attempts: job.attempts, reason });
      return;
    }
    // Send one notification per exam, so a batch does not trigger one reload per student.
    for (const examId of new Set(results.map(result => result.examId))) {
      io?.of("/teacher-dashboard").to(`exam:${examId}`).emit("grading_updated");
    }
  }

  await grade(jobs);
  return true;
}

export function startGradingWorker(io: Server) {
  async function tick() {
    let worked = false;
    try {
      worked = await processGradingBatch(io);
    } catch (error) {
      console.error("Grading worker unavailable", error instanceof Error ? error.name : "Unknown error");
    }
    setTimeout(tick, worked ? 25 : 400).unref();
  }
  void tick();
}
