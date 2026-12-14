import { NextRequest } from "next/server";
import { authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { autoGradeStudent } from "@/services/grading";
import { calculateQuestionScore, parseOptionsList } from "@/services/score-calculation";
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
      },
    });

    if (!student || student.examId !== id) {
      return errorResponse("NOT_FOUND", "Data peserta tidak ditemukan pada ujian ini", 404);
    }

    const summary = await autoGradeStudent(sid);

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
      summary,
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
    const updated = await prisma.answer.updateMany({ where: { studentId: sid, questionId: question.id, selectedOption: { not: null }, NOT: { selectedOption: "" } }, data: { isCorrect: parsed.data.isCorrect } });
    if (!updated.count) return errorResponse("NOT_FOUND", "Jawaban peserta tidak ditemukan", 404);
    return successResponse({ summary: await autoGradeStudent(sid) });
  } catch (err: unknown) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Penilaian belum dapat disimpan"), 500);
  }
}
