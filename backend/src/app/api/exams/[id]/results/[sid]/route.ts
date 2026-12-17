import { NextRequest } from "next/server";
import { authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { readAttemptGrade } from "@/services/grading";
import { gradingSummarySelect, isAutoGradingPending } from "@/services/grading-queue";
import { calculateScore, calculateQuestionScore, parseOptionsList } from "@/services/score-calculation";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { parseStudentAssignment, applyAssignmentToQuestions } from "@/lib/student-assignment";
import { toChoiceLabels } from "@/lib/student-answer";
import { z } from "zod";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; sid: string }> }
) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id, sid } = await params;

    const exam = await prisma.exam.findUnique({ where: { id } });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }

    const student = await prisma.student.findUnique({
      where: { id: sid },
      include: {
        answers: true,
        gradingJob: { select: gradingSummarySelect },
      },
    });

    if (!student || student.examId !== id) {
      return errorResponse("NOT_FOUND", "Data peserta tidak ditemukan pada ujian ini", 404);
    }

    const questions = await prisma.question.findMany({
      where: { examId: id },
      orderBy: { orderIndex: "asc" },
    });

    const assignment = parseStudentAssignment(student.assignedQuestions);
    const assignedQuestions = applyAssignmentToQuestions(questions, assignment);

    const answerMap = new Map(student.answers.map((a) => [a.questionId, a]));

    const detailedAnswers = assignedQuestions.map((q, idx) => {
      const ans = answerMap.get(q.id);
      const qScore = calculateQuestionScore(q, ans);
      const isShortAnswer = q.type === "short_answer";
      const options = parseOptionsList(q.options);
      const selected = ans?.selectedOption ?? null;
      return {
        questionId: q.id,
        orderIndex: idx + 1,
        questionText: q.questionText,
        content: q.content,
        imageUrl: q.imageUrl,
        imageAlt: q.imageAlt,
        type: q.type,
        options: q.options,
        correctAnswer: isShortAnswer ? q.correctAnswer : toChoiceLabels(options, q.correctAnswer, "id"),
        points: q.points,
        earnedPoints: qScore.earnedPoints,
        isPartiallyCorrect: qScore.isPartiallyCorrect,
        selectedOption: isShortAnswer || selected === null ? selected : toChoiceLabels(options, selected, "label"),
        isCorrect: isShortAnswer ? (ans?.isCorrect ?? null) : qScore.isFullCorrect,
        answeredAt: ans?.answeredAt ?? null,
      };
    });

    return successResponse({
      summary: { ...readAttemptGrade(student, questions), studentId: student.id, name: student.name, nisn: student.nisn, status: student.status, violationCount: student.violationCount, submittedAt: student.submittedAt },
      answers: detailedAnswers,
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengambil rincian jawaban peserta"), 500);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string; sid: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id, sid } = await params;
    const exam = await prisma.exam.findUnique({ where: { id }, select: { teacherId: true } });
    if (!exam) return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    const parsed = z.object({ questionId: z.string().uuid(), isCorrect: z.boolean().nullable() }).safeParse(await req.json().catch(() => null));
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "Penilaian tidak valid", 400);
    const student = await prisma.student.findFirst({ where: { id: sid, examId: id, status: "submitted" }, select: { id: true, assignedQuestions: true } });
    if (!student) return errorResponse("INVALID_STATE", "Penilaian tersedia setelah peserta mengumpulkan ujian", 409);
    const assignment = parseStudentAssignment(student.assignedQuestions);
    if (assignment && !assignment.questionIds.includes(parsed.data.questionId)) {
      return errorResponse("NOT_FOUND", "Soal tidak termasuk dalam penugasan peserta", 404);
    }
    const question = await prisma.question.findFirst({ where: { id: parsed.data.questionId, examId: id, type: "short_answer" }, select: { id: true } });
    if (!question) return errorResponse("NOT_FOUND", "Soal jawaban singkat tidak ditemukan", 404);
    const summary = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT student_id FROM grading_jobs WHERE student_id = ${sid} FOR UPDATE`;
      const job = await tx.gradingJob.findUnique({ where: { studentId: sid }, select: { status: true } });
      if (isAutoGradingPending(job)) throw new AppError("GRADING_PENDING", "Tunggu penilaian otomatis sebelum menyimpan koreksi.", 409);
      const updated = await tx.answer.updateMany({ where: { studentId: sid, questionId: question.id, selectedOption: { not: null }, NOT: { selectedOption: "" } }, data: { isCorrect: parsed.data.isCorrect } });
      if (!updated.count) throw new AppError("NOT_FOUND", "Jawaban peserta tidak ditemukan", 404);
      const [questions, answers] = await Promise.all([
        tx.question.findMany({ where: { examId: id }, select: { id: true, type: true, points: true, correctAnswer: true, options: true } }),
        tx.answer.findMany({ where: { studentId: sid }, select: { questionId: true, selectedOption: true, isCorrect: true } }),
      ]);
      const assigned = applyAssignmentToQuestions(questions, assignment);
      const score = { ...calculateScore(assigned, answers), totalQuestions: assigned.length };
      if (job) await tx.gradingJob.update({ where: { studentId: sid }, data: score });
      return { ...score, gradingStatus: "completed" };
    });
    return successResponse({ summary });
  } catch (err: unknown) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Penilaian belum dapat disimpan"), 500);
  }
}
