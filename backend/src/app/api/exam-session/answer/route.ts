import { NextRequest } from "next/server";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { checkRateLimit } from "@/lib/rate-limit";
import { AppError } from "@/lib/errors";
import {
  batchAnswerSchema,
  legacyAnswerSchema,
  normalizeAnswerSelection,
} from "@/lib/student-answer";
import {
  applyBatchAnswerEditsInTx,
  assertAssignedQuestions,
  assertBoundLeaseInTx,
  assertStudentLeaseInTx,
  boundExamSession,
  lockExamStudent,
  prepareBatchAnswerEdits,
} from "@/services/exam-submission";

let inFlightProgressEmits = 0;

function triggerAnswerProgressEmit(examId: string, studentId: string) {
  const io = (globalThis as any).io;
  if (!io) return;
  const room = io.of("/teacher-dashboard")?.adapter?.rooms?.get(`exam:${examId}`);
  if (room && room.size === 0) return;
  if (inFlightProgressEmits >= 2) return;
  inFlightProgressEmits += 1;
  void prisma.answer.count({
    where: {
      studentId,
      selectedOption: { not: null },
      NOT: { selectedOption: "" },
    },
  }).then((answeredCount) => {
    io.of("/teacher-dashboard").to(`exam:${examId}`).emit("student_answer_progress", {
      studentId,
      answeredCount,
    });
  }).catch((socketErr) => {
    console.error("Socket emit failed on student answer:", socketErr);
  }).finally(() => {
    inFlightProgressEmits = Math.max(0, inFlightProgressEmits - 1);
  });
}

function assertWritableSessionInTx(current: {
  status: string;
  isLocked: boolean;
  recoveryRequired: boolean;
  exam: { status: string };
}) {
  if (current.status === "submitted") {
    throw new AppError("ALREADY_SUBMITTED", "Ujian telah selesai dikumpulkan, jawaban tidak dapat diubah", 403);
  }
  if (current.exam.status !== "active") {
    throw new AppError("EXAM_NOT_ACTIVE", "Ujian tidak sedang dalam status aktif", 403);
  }
  if (current.isLocked) {
    throw new AppError("STUDENT_LOCKED", "Sesi Anda sedang terkunci karena pelanggaran. Hubungi pengawas.", 403);
  }
  if (current.recoveryRequired) {
    throw new AppError("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan terlebih dahulu sebelum menyimpan jawaban.", 403);
  }
  if (!["active", "disconnected"].includes(current.status)) {
    throw new AppError("INVALID_STATE", "Sesi tidak lagi menerima jawaban.", 409);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("INVALID_BODY", "Request body harus berupa JSON", 400);
    }

    const bound = "edits" in body ? boundExamSession(req) : null;
    if (bound && "edits" in body) {
      const rateLimit = checkRateLimit(bound.studentId, {
        windowMs: 60 * 1000,
        max: 60,
        keyPrefix: "exam:answer",
      });
      if (!rateLimit.success) {
        return errorResponse("TOO_MANY_REQUESTS", "Terlalu sering menyimpan jawaban. Coba beberapa saat lagi.", 429);
      }

      const parsed = batchAnswerSchema.safeParse(body);
      if (!parsed.success) {
        return errorResponse("VALIDATION_ERROR", "Data batch jawaban tidak valid", 400, parsed.error.flatten());
      }

      const result = await prisma.$transaction(async (tx) => {
        await lockExamStudent(tx, bound.studentId);
        const [current, browser, lease, [{ savedAt }]] = await Promise.all([
          tx.student.findUnique({
            where: { id: bound.studentId },
            select: {
              id: true,
              examId: true,
              nisn: true,
              status: true,
              isLocked: true,
              recoveryRequired: true,
              sessionTokenHash: true,
              browserIdentityId: true,
              assignedQuestions: true,
              exam: { select: { status: true, endTime: true, revision: true } },
            },
          }),
          tx.browserIdentity.findUnique({
            where: { tokenHash: bound.browserHash },
            select: { id: true, expiresAt: true },
          }),
          tx.studentBrowserLease.findUnique({
            where: { nisn: bound.nisn },
            select: { ownerBrowserId: true, studentId: true },
          }),
          tx.$queryRaw<{ savedAt: Date }[]>`SELECT clock_timestamp() AS "savedAt"`,
        ]);
        assertBoundLeaseInTx({ bound, current, browser, lease });
        if (current!.exam.status !== "active") {
          throw new AppError("EXAM_NOT_ACTIVE", "Ujian tidak sedang dalam status aktif", 403);
        }
        if (current!.exam.endTime && savedAt >= current!.exam.endTime) {
          throw new AppError("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir", 403);
        }
        assertWritableSessionInTx(current!);

        const { preparedEdits, uniqueQuestionIds } = await prepareBatchAnswerEdits(
          bound.examId,
          parsed.data.edits,
          current!.exam.revision,
          tx,
        );
        assertAssignedQuestions(current!.assignedQuestions, uniqueQuestionIds);

        return applyBatchAnswerEditsInTx(tx, {
          studentId: current!.id,
          edits: preparedEdits,
          savedAt,
        });
      }, { maxWait: 15_000, timeout: 10_000 });

      if (result.wroteCount > 0) {
        triggerAnswerProgressEmit(bound.examId, bound.studentId);
      }

      return successResponse({ answers: result.answers });
    }

    const { student } = await authenticateStudent(req);
    const exam = student.exam;

    // Rate limiting: 60 requests per minute per student
    const rateLimit = checkRateLimit(student.id, {
      windowMs: 60 * 1000,
      max: 60,
      keyPrefix: "exam:answer",
    });

    if (!rateLimit.success) {
      return errorResponse("TOO_MANY_REQUESTS", "Terlalu sering menyimpan jawaban. Coba beberapa saat lagi.", 429);
    }

    // STRICT VALIDATION (SEC-06)
    if (exam.status !== "active") {
      return errorResponse("EXAM_NOT_ACTIVE", "Ujian tidak sedang dalam status aktif", 403);
    }

    const now = new Date();
    if (exam.endTime && now > exam.endTime) {
      return errorResponse("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir", 403);
    }

    if (student.status === "submitted") {
      return errorResponse("ALREADY_SUBMITTED", "Ujian telah selesai dikumpulkan, jawaban tidak dapat diubah", 403);
    }

    if (student.isLocked) {
      return errorResponse("STUDENT_LOCKED", "Sesi Anda sedang terkunci karena pelanggaran. Hubungi pengawas.", 403);
    }
    if (student.recoveryRequired) {
      return errorResponse("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan terlebih dahulu sebelum menyimpan jawaban.", 403);
    }
    if (!["active", "disconnected"].includes(student.status)) {
      return errorResponse("EXAM_NOT_STARTED", "Peserta belum memulai ujian atau tidak lagi diizinkan mengerjakan.", 403);
    }

    if ("edits" in body) {
      const parsed = batchAnswerSchema.safeParse(body);
      if (!parsed.success) {
        return errorResponse("VALIDATION_ERROR", "Data batch jawaban tidak valid", 400, parsed.error.flatten());
      }

      const { preparedEdits, uniqueQuestionIds } = await prepareBatchAnswerEdits(exam.id, parsed.data.edits, exam.revision);

      const result = await prisma.$transaction(async (tx) => {
        await lockExamStudent(tx, student.id);
        const current = await tx.student.findUnique({
          where: { id: student.id },
          select: {
            id: true,
            nisn: true,
            status: true,
            isLocked: true,
            recoveryRequired: true,
            sessionTokenHash: true,
            browserIdentityId: true,
            assignedQuestions: true,
            exam: { select: { status: true, endTime: true } },
          },
        });
        await assertStudentLeaseInTx(tx, student, current);
        assertWritableSessionInTx(current!);
        assertAssignedQuestions(current!.assignedQuestions, uniqueQuestionIds);

        const [{ savedAt }] = await tx.$queryRaw<{ savedAt: Date }[]>`SELECT clock_timestamp() AS "savedAt"`;
        if (current!.exam.endTime && savedAt >= current!.exam.endTime) {
          throw new AppError("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir", 403);
        }

        return applyBatchAnswerEditsInTx(tx, {
          studentId: current!.id,
          edits: preparedEdits,
          savedAt,
        });
      }, { maxWait: 15_000, timeout: 10_000 });

      if (result.wroteCount > 0) {
        triggerAnswerProgressEmit(exam.id, student.id);
      }

      return successResponse({ answers: result.answers });
    }

    const parsed = legacyAnswerSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "Data jawaban tidak valid", 400, parsed.error.flatten());
    }

    const { questionId, selectedOption } = parsed.data;

    // Verify question belongs to this exam and check question type
    const question = await prisma.question.findUnique({
      where: { id: questionId },
      select: { examId: true, type: true, options: true },
    });

    if (!question || question.examId !== exam.id) {
      return errorResponse("QUESTION_NOT_FOUND", "Soal tidak ditemukan pada ujian ini", 404);
    }

    const selection = normalizeAnswerSelection(question, selectedOption);
    if (!selection.ok) {
      return errorResponse("VALIDATION_ERROR", selection.message, 400);
    }
    const cleanOption = selection.value;

    const answer = await prisma.$transaction(async (tx) => {
      await lockExamStudent(tx, student.id);
      const current = await tx.student.findUnique({
        where: { id: student.id },
        select: {
          id: true,
          nisn: true,
          status: true,
          isLocked: true,
          recoveryRequired: true,
          sessionTokenHash: true,
          browserIdentityId: true,
          assignedQuestions: true,
          exam: { select: { status: true, endTime: true } },
        },
      });
      await assertStudentLeaseInTx(tx, student, current);
      assertWritableSessionInTx(current!);
      assertAssignedQuestions(current!.assignedQuestions, [questionId]);

      const [{ savedAt }] = await tx.$queryRaw<{ savedAt: Date }[]>`SELECT clock_timestamp() AS "savedAt"`;
      if (current!.exam.endTime && savedAt >= current!.exam.endTime) {
        throw new AppError("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir", 403);
      }

      const [existing, anyVersioned] = await Promise.all([
        tx.answer.findUnique({
          where: { studentId_questionId: { studentId: current!.id, questionId } },
          select: { selectedOption: true, editId: true, updatedAt: true },
        }),
        tx.answer.findFirst({
          where: { studentId: current!.id, editId: { not: null } },
          select: { id: true },
        }),
      ]);
      if (existing?.editId != null || anyVersioned != null) {
        throw new AppError(
          "ANSWER_VERSION_CONFLICT",
          "Versi jawaban sudah diperbarui. Muat ulang halaman ujian.",
          409,
          {
            reload: true,
            ...(existing ? {
              answers: [{
                questionId,
                selectedOption: existing.selectedOption,
                editId: existing.editId,
                savedAt: existing.updatedAt.toISOString(),
              }],
            } : {}),
          },
        );
      }

      return tx.answer.upsert({
        where: { studentId_questionId: { studentId: current!.id, questionId } },
        update: { selectedOption: cleanOption, updatedAt: savedAt },
        create: { studentId: current!.id, questionId, selectedOption: cleanOption, answeredAt: savedAt },
      });
    }, { maxWait: 15_000, timeout: 10_000 });

    triggerAnswerProgressEmit(exam.id, student.id);

    return successResponse({
      questionId: answer.questionId,
      selectedOption: answer.selectedOption,
      savedAt: answer.updatedAt.toISOString(),
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal menyimpan jawaban"), 500);
  }
}
