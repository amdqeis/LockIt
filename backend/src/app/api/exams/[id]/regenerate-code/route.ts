import { NextRequest } from "next/server";
import { authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { generateUniqueAccessCode } from "@/lib/code-generator";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id } = await params;

    const exam = await prisma.exam.findUnique({
      where: { id },
    });

    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }

    if (exam.status === "ended" || exam.status === "archived") {
      return errorResponse("INVALID_STATE", "Tidak dapat membuat kode baru untuk ujian yang sudah berakhir/diarsipkan", 400);
    }

    const newCode = await generateUniqueAccessCode(6);

    const updated = await prisma.exam.update({
      where: { id },
      data: { accessCode: newCode },
    });

    return successResponse({
      accessCode: updated.accessCode,
      message: "Kode akses berhasil diperbarui",
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengubah kode akses"), 500);
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await authenticateTeacher(req);
    const { id } = await params;
    const body = await req.json().catch(() => null);
    const accessCode = typeof body?.accessCode === "string" ? body.accessCode.trim() : "";
    if (!/^\d{6}$/.test(accessCode)) return errorResponse("VALIDATION_ERROR", "Kode ujian harus terdiri dari 6 angka.", 400);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { status: true } });
    if (!exam) return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    if (!["draft", "active"].includes(exam.status)) return errorResponse("INVALID_STATE", "Kode ujian selesai tidak dapat diubah", 409);
    const collision = await prisma.exam.findUnique({ where: { accessCode }, select: { id: true } });
    if (collision && collision.id !== id) return errorResponse("CODE_IN_USE", "Kode sudah digunakan ujian lain. Pilih angka lain.", 409);
    const updated = await prisma.exam.update({ where: { id }, data: { accessCode } });
    return successResponse({ accessCode: updated.accessCode, message: "Kode ujian berhasil diperbarui" });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengubah kode ujian"), 500);
  }
}
