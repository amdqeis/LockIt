import { NextRequest } from "next/server";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { getExamResults } from "@/services/grading";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id } = await params;

    const exam = await prisma.exam.findUnique({ where: { id }, select: { teacherId: true } });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);

    let results;
    try {
      results = await getExamResults(id);
    } catch {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }


    return successResponse(results);
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengambil rekap hasil ujian"), 500);
  }
}
