import { NextRequest, NextResponse } from "next/server";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { collectBoundExamStudent, lockExamStudent, receiptJobSelect, submissionReceipt } from "@/services/exam-submission";

function notifySubmission(examId: string, studentId: string, studentName: string, submittedAt: string | null) {
  try {
    (globalThis as any).io?.of("/teacher-dashboard").to(`exam:${examId}`).emit("student_submitted", {
      studentId, studentName, status: "submitted", submittedAt,
    });
  } catch {
    // A failed notification does not invalidate a committed submission.
  }
}

function finalizeSubmissionResponse(response: NextResponse) {
  response.cookies.set("studentSession", "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function POST(req: NextRequest) {
  try {
    const collected = await collectBoundExamStudent(req);
    if (collected) {
      const receipt = submissionReceipt({ ...collected, exam: { title: collected.title, settings: collected.settings, status: collected.examStatus, endTime: collected.examEndTime } }, {
        status: "queued", finalScore: null, pendingManualCount: null,
      });
      notifySubmission(collected.examId, collected.id, collected.name, receipt.submittedAt);
      return finalizeSubmissionResponse(successResponse(receipt, 200, { "Cache-Control": "private, no-store" }));
    }
    const { student } = await authenticateStudent(req, { skipSubmittedCheck: true });
    const { receipt, changed } = await prisma.$transaction(async tx => {
      await lockExamStudent(tx, student.id);
      const current = await tx.student.findUnique({
        where: { id: student.id },
        include: { exam: { select: { id: true, title: true, settings: true, status: true, endTime: true } }, gradingJob: { select: receiptJobSelect } },
      });
      if (!current || current.sessionTokenHash !== student.sessionTokenHash || current.browserIdentityId !== student.browserIdentityId) {
        throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah berpindah.", 409);
      }
      if (current.status === "submitted") return { receipt: submissionReceipt(current, current.gradingJob), changed: false };
      if (!["active", "disconnected"].includes(current.status) || current.exam.status !== "active") {
        throw new AppError("EXAM_NOT_STARTED", "Peserta tidak dapat mengumpulkan pada status ujian ini.", 403);
      }
      if (current.isLocked) throw new AppError("STUDENT_LOCKED", "Sesi Anda terkunci. Hubungi pengawas.", 403);
      if (current.recoveryRequired) throw new AppError("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan sebelum mengumpulkan ujian.", 403);
      if (current.browserIdentityId) {
        const lease = await tx.studentBrowserLease.findUnique({ where: { nisn: current.nisn }, select: { ownerBrowserId: true, studentId: true } });
        if (lease?.ownerBrowserId !== current.browserIdentityId || lease.studentId !== current.id) {
          throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah berpindah.", 409);
        }
      }
      const [{ submittedAt }] = await tx.$queryRaw<{ submittedAt: Date }[]>`SELECT clock_timestamp() AS "submittedAt"`;
      await tx.student.update({ where: { id: current.id }, data: { status: "submitted", submittedAt } });
      const job = await tx.gradingJob.upsert({ where: { studentId: current.id }, create: { studentId: current.id }, update: {}, select: receiptJobSelect });
      return { receipt: submissionReceipt({ ...current, submittedAt }, job), changed: true };
    }, { maxWait: 15_000, timeout: 10_000 });

    if (changed) notifySubmission(student.examId, student.id, student.name, receipt.submittedAt);
    return finalizeSubmissionResponse(successResponse(receipt, 200, { "Cache-Control": "private, no-store" }));
  } catch (err: unknown) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengumpulkan ujian"), 500);
  }
}
