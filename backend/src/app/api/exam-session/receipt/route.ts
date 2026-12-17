import { NextRequest } from "next/server";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { receiptJobSelect, submissionReceipt } from "@/services/exam-submission";

const noStore = { "Cache-Control": "private, no-store" };

export async function GET(req: NextRequest) {
  try {
    const { student } = await authenticateStudent(req, { skipSubmittedCheck: true });
    const requestedId = req.nextUrl.searchParams.get("studentId");
    if ((requestedId && requestedId !== student.id) || student.status !== "submitted") {
      return errorResponse("RECEIPT_NOT_FOUND", "Bukti pengumpulan tidak tersedia.", 404, undefined, noStore);
    }
    const job = await prisma.gradingJob.findUnique({ where: { studentId: student.id }, select: receiptJobSelect });
    if (!job) return errorResponse("LEGACY_RECEIPT", "Hasil ini tersedia melalui riwayat ujian.", 404, undefined, noStore);
    return successResponse(submissionReceipt(student, job), 200, noStore);
  } catch (err: unknown) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details, noStore);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Bukti pengumpulan belum dapat dimuat."), 500, undefined, noStore);
  }
}
