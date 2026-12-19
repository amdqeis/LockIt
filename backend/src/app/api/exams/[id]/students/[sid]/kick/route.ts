import { NextRequest } from "next/server";
import { z } from "zod";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";

const kickSchema = z.object({
  reason: z.string().trim().max(200).optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; sid: string }> }
) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id, sid } = await params;

    const exam = await prisma.exam.findUnique({ where: { id }, select: { id: true, status: true, teacherId: true } });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);
    if (exam.status === "ended" || exam.status === "archived") {
      return errorResponse("INVALID_STATE", "Peserta tidak dapat dikeluarkan setelah ujian selesai", 409);
    }

    const student = await prisma.student.findUnique({
      where: { id: sid },
      select: { id: true, examId: true, status: true, name: true, nisn: true },
    });

    if (!student || student.examId !== id) {
      return errorResponse("NOT_FOUND", "Data peserta tidak ditemukan di ujian ini", 404);
    }
    if (student.status === "submitted") {
      return errorResponse("INVALID_STATE", "Peserta yang sudah mengumpulkan ujian tidak dapat dikeluarkan", 409);
    }

    const body = await req.json().catch(() => ({}));
    const parsed = kickSchema.safeParse(body);
    const reason = (parsed.success && parsed.data.reason) ? parsed.data.reason : "Dikeluarkan oleh pengawas ujian";

    const changed = await prisma.student.updateMany({
      where: { id: sid, examId: id, status: { not: "submitted" } },
      data: {
        status: "kicked",
        kickedAt: new Date(),
        kickReason: reason,
        sessionTokenHash: "", // Invalidate student session
      },
    });
    if (!changed.count) {
      return errorResponse("INVALID_STATE", "Status peserta berubah sebelum dikeluarkan", 409);
    }
    const updated = { ...student, status: "kicked" as const };

    const io = (globalThis as any).io;
    if (io) {
      try {
        io.of("/student-session").to(`student:${sid}`).emit("student_kicked", {
          reason,
        });
        io.of("/teacher-dashboard").to(`exam:${id}`).emit("student_status_changed", {
          studentId: sid,
          status: "kicked",
          reason,
          name: updated.name,
          nisn: updated.nisn,
        });
      } catch (socketErr) {
        console.error("Socket emit kick failed:", socketErr);
      }
    }

    return successResponse({
      studentId: updated.id,
      status: updated.status,
      reason,
      message: "Peserta berhasil dikeluarkan",
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengeluarkan peserta"), 500);
  }
}
