import { NextRequest } from "next/server";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { sanitizeQuestionOptions } from "@/lib/student-answer";
import { ensureStudentAssignment, applyAssignmentToQuestions } from "@/lib/student-assignment";

async function queryExamQuestions(examId: string) {
  const rows = await prisma.question.findMany({
    where: { examId },
    orderBy: { orderIndex: "asc" },
    select: {
      id: true, orderIndex: true, type: true, questionText: true, content: true,
      imageUrl: true, imageAlt: true, hint: true, hintContent: true, options: true, points: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    options: sanitizeQuestionOptions(row.options),
  }));
}

type ExamQuestions = Awaited<ReturnType<typeof queryExamQuestions>>;
type QuestionSnapshot = { expiresAt: number; data: Promise<ExamQuestions> };
// An internal snapshot of the shared exam content only. Student answers, assignments
// and identifiers always come from the authenticated request and are never cached here.
const questionSnapshots = new Map<string, QuestionSnapshot>();
function readExamQuestions(examId: string, revision: number) {
  const key = `${examId}:${revision}`;
  const existing = questionSnapshots.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.data;
  questionSnapshots.delete(key);
  if (questionSnapshots.size >= 16) {
    const oldest = questionSnapshots.keys().next().value;
    if (oldest !== undefined) questionSnapshots.delete(oldest);
  }
  const snapshot: QuestionSnapshot = {
    expiresAt: Date.now() + 30_000,
    data: queryExamQuestions(examId).then(rows => {
      if (JSON.stringify(rows).length > 512_000 && questionSnapshots.get(key) === snapshot) {
        questionSnapshots.delete(key);
      }
      return rows;
    }).catch(error => {
      if (questionSnapshots.get(key) === snapshot) questionSnapshots.delete(key);
      throw error;
    }),
  };
  questionSnapshots.set(key, snapshot);
  return snapshot.data;
}

export async function GET(req: NextRequest) {
  try {
    const { student } = await authenticateStudent(req);
    const exam = student.exam;

    if (exam.status !== "active") {
      return errorResponse("EXAM_NOT_ACTIVE", "Ujian tidak dalam status aktif", 400);
    }

    const now = new Date();
    if (exam.endTime && now > exam.endTime) {
      return errorResponse("EXAM_TIME_EXPIRED", "Waktu pengerjaan ujian telah berakhir", 400);
    }

    if (student.status === "submitted") {
      return errorResponse("ALREADY_SUBMITTED", "Ujian telah selesai dikumpulkan", 403);
    }

    if (student.status === "waiting" || student.status === "accepted" || student.status === "rejected") {
      return errorResponse("EXAM_NOT_STARTED", "Ujian belum dimulai oleh pengawas", 403);
    }

    if (student.status === "kicked") {
      return errorResponse("STUDENT_KICKED", `Kamu telah dikeluarkan dari ujian ini: ${student.kickReason || "oleh pengawas"}`, 403);
    }
    if (student.isLocked) return errorResponse("STUDENT_LOCKED", "Sesi Anda terkunci. Hubungi pengawas.", 403);
    if (student.recoveryRequired) return errorResponse("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan setelah pelanggaran sebelum melanjutkan ujian.", 403);

    const [fetchedQuestions, answers] = await Promise.all([
      readExamQuestions(exam.id, exam.revision),
      prisma.answer.findMany({
        where: { studentId: student.id },
        select: {
          questionId: true,
          selectedOption: true,
          editId: true,
          updatedAt: true,
        },
      }),
    ]);

    const assignment = await ensureStudentAssignment(student, fetchedQuestions);
    const questions = applyAssignmentToQuestions(fetchedQuestions, assignment);

    const totalQuestions = questions.length;
    let selectedQuestions = questions;
    let currentChunk = 1;
    let totalChunks = 1;
    let hasMore = false;

    const chunkParam = req.nextUrl.searchParams.get("chunk");
    const limitParam = req.nextUrl.searchParams.get("limit");
    const offsetParam = req.nextUrl.searchParams.get("offset");

    if (chunkParam === "1") {
      const half = Math.ceil(totalQuestions / 2);
      selectedQuestions = questions.slice(0, half);
      currentChunk = 1;
      totalChunks = totalQuestions > half ? 2 : 1;
      hasMore = totalChunks > 1;
    } else if (chunkParam === "2") {
      const half = Math.ceil(totalQuestions / 2);
      selectedQuestions = questions.slice(half);
      currentChunk = 2;
      totalChunks = 2;
      hasMore = false;
    } else if (limitParam) {
      const limit = Math.max(1, parseInt(limitParam, 10) || 10);
      const offset = Math.max(0, parseInt(offsetParam || "0", 10) || 0);
      selectedQuestions = questions.slice(offset, offset + limit);
      currentChunk = Math.floor(offset / limit) + 1;
      totalChunks = Math.ceil(totalQuestions / limit);
      hasMore = offset + limit < totalQuestions;
    }

    return successResponse({
      student: {
        id: student.id,
        name: student.name,
        nisn: student.nisn,
        isLocked: student.isLocked,
        violationCount: student.violationCount,
        violationCycleCount: student.violationCycleCount,
        recoveryRequired: student.recoveryRequired,
      },
      exam: {
        id: exam.id,
        title: exam.title,
        description: exam.description,
        durationMinutes: exam.durationMinutes,
        startTime: exam.startTime,
        endTime: exam.endTime,
        settings: exam.settings,
        violationPolicy: exam.violationPolicy,
      },
      questions: selectedQuestions,
      totalQuestions,
      chunk: currentChunk,
      totalChunks,
      hasMore,
      answers,
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal memuat sesi ujian"), 500);
  }
}
