import type { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { hashStudentToken, verifyStudentSessionToken } from "@/lib/auth";
import { hashBrowserToken } from "@/lib/browser-identity";
import { prisma } from "@/lib/prisma";
import { isExamEnded } from "@/lib/proctoring-events";

// Autosave, manual submit and automatic collection serialize on the participant row.
export async function lockExamStudent(tx: Prisma.TransactionClient, studentId: string) {
  await tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId} FOR UPDATE`;
}

export const receiptJobSelect = {
  status: true, finalScore: true, pendingManualCount: true,
} satisfies Prisma.GradingJobSelect;

type Collected = {
  id: string;
  name: string;
  examId: string;
  title: string;
  settings: unknown;
  examStatus: string;
  examEndTime: Date | null;
  submittedAt: Date;
};

// The normal browser path verifies the binding and records the submission in one round trip.
// UPDATE locks the same student row as autosave. PostgreSQL rechecks its predicates after concurrent updates.
export function boundExamSession(req: NextRequest) {
  const token = req.cookies.get("studentSession")?.value;
  const browserToken = req.cookies.get("studentBrowser")?.value;
  if (!token || !browserToken) return null;
  const payload = verifyStudentSessionToken(token);
  if (!payload) return null;
  return { ...payload, tokenHash: hashStudentToken(token), browserHash: hashBrowserToken(browserToken) };
}

export async function collectBoundExamStudent(req: NextRequest) {
  const session = boundExamSession(req);
  if (!session) return null;
  const [collected] = await prisma.$queryRaw<Collected[]>`
    WITH collected AS (
      UPDATE students s SET status = 'submitted', submitted_at = clock_timestamp()
      FROM exams e, browser_identities b, student_browser_leases l
      WHERE s.id = ${session.studentId} AND s.exam_id = ${session.examId} AND s.nisn = ${session.nisn}
        AND s.session_token_hash = ${session.tokenHash} AND s.status IN ('active', 'disconnected') AND NOT s.is_locked AND NOT s.recovery_required
        AND e.id = s.exam_id AND e.status = 'active'
        AND b.id = s.browser_identity_id AND b.token_hash = ${session.browserHash} AND b.expires_at > clock_timestamp()
        AND l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = b.id
      RETURNING s.id, s.name, s.exam_id AS "examId", e.title, e.settings, e.status AS "examStatus", e.end_time AS "examEndTime", s.submitted_at AS "submittedAt"
    ), queued AS (
      INSERT INTO grading_jobs (student_id) SELECT id FROM collected ON CONFLICT (student_id) DO NOTHING
    )
    SELECT * FROM collected
  `;
  return collected ?? null;
}

export function submissionReceipt(
  student: { id: string; name: string; submittedAt: Date | null; exam: { title: string; settings: unknown; status?: string; endTime?: Date | string | null } },
  job: Prisma.GradingJobGetPayload<{ select: typeof receiptJobSelect }> | null,
) {
  const settings = student.exam.settings && typeof student.exam.settings === "object"
    ? student.exam.settings as Record<string, unknown> : {};
  const showScoreToStudent = settings.show_score_to_student !== false;
  const examEnded = student.exam.status !== undefined
    ? isExamEnded({ status: student.exam.status, endTime: student.exam.endTime ?? null })
    : false;
  return {
    message: "Ujian berhasil dikumpulkan. Terima kasih telah mengerjakan!",
    studentId: student.id,
    studentName: student.name,
    status: "submitted" as const,
    exam: { title: student.exam.title },
    submittedAt: student.submittedAt?.toISOString() ?? null,
    showScoreToStudent,
    allowAnswerReview: settings.allow_answer_review === true,
    canReview: settings.allow_answer_review === true && examEnded && (!job || job.status === "completed"),
    gradingStatus: job?.status ?? "completed",
    score: showScoreToStudent && job?.status === "completed" ? job.finalScore : null,
    ...(showScoreToStudent && job?.status === "completed" ? { pendingManualCount: job.pendingManualCount ?? 0 } : {}),
  };
}
