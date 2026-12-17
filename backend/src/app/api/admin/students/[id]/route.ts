import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/middleware/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, safeErrorMessage, successResponse } from "@/lib/response";

type Context = { params: Promise<{ id: string }> };

const updateSchema = z.object({
  classroomId: z.string().trim().min(1).optional(),
  nisn: z.string().regex(/^\d{10}$/, "NISN harus terdiri dari 10 angka").optional(),
  name: z.string().trim().min(2, "Nama siswa minimal 2 karakter").max(100).optional(),
}).refine(value => Object.values(value).some(field => field !== undefined), "Minimal satu data harus diubah");

function isUniqueConstraintError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

async function studentResponse(id: string) {
  return prisma.classroomStudent.findUnique({
    where: { id },
    select: {
      id: true,
      nisn: true,
      name: true,
      classroomId: true,
      createdAt: true,
      updatedAt: true,
      classroom: {
        select: {
          name: true,
          isArchived: true,
          gradeLevelId: true,
          gradeLevel: { select: { id: true, name: true } },
        },
      },
    },
  });
}

function mapStudent(student: NonNullable<Awaited<ReturnType<typeof studentResponse>>>) {
  return {
    id: student.id,
    nisn: student.nisn,
    name: student.name,
    classroomId: student.classroomId,
    classroomName: student.classroom.name,
    classroomArchived: student.classroom.isArchived,
    gradeLevelId: student.classroom.gradeLevelId,
    gradeLevelName: student.classroom.gradeLevel.name,
    createdAt: student.createdAt,
    updatedAt: student.updatedAt,
  };
}

export async function PUT(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    const body = await req.json().catch(() => null);
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "Data siswa tidak valid", 400, parsed.error.flatten().fieldErrors);
    }

    const existing = await prisma.classroomStudent.findUnique({
      where: { id },
      select: { id: true, classroomId: true, nisn: true },
    });
    if (!existing) return errorResponse("NOT_FOUND", "Siswa tidak ditemukan", 404);

    const classroomId = parsed.data.classroomId ?? existing.classroomId;
    const nisn = parsed.data.nisn ?? existing.nisn;
    if (classroomId !== existing.classroomId) {
      const classroom = await prisma.classroom.findUnique({ where: { id: classroomId }, select: { id: true, isArchived: true } });
      if (!classroom) return errorResponse("NOT_FOUND", "Kelas tujuan tidak ditemukan", 404);
      if (classroom.isArchived) return errorResponse("CONFLICT", "Kelas yang diarsipkan tidak dapat menerima siswa.", 409);
    }

    if (classroomId !== existing.classroomId || nisn !== existing.nisn) {
      const duplicate = await prisma.classroomStudent.findFirst({
        where: { id: { not: id }, classroomId, nisn },
        select: { id: true },
      });
      if (duplicate) return errorResponse("CONFLICT", "NISN sudah terdaftar di kelas tujuan.", 409);
    }

    await prisma.classroomStudent.update({
      where: { id },
      data: {
        ...(parsed.data.classroomId ? { classroomId: parsed.data.classroomId } : {}),
        ...(parsed.data.nisn ? { nisn: parsed.data.nisn } : {}),
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      },
    });
    const updated = await studentResponse(id);
    if (!updated) return errorResponse("NOT_FOUND", "Siswa tidak ditemukan", 404);
    return successResponse(mapStudent(updated));
  } catch (error) {
    if (error instanceof AppError) return errorResponse(error.code, error.message, error.statusCode, error.details);
    if (isUniqueConstraintError(error)) return errorResponse("CONFLICT", "NISN sudah terdaftar di kelas tujuan.", 409);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(error, "Gagal mengubah data siswa"), 500);
  }
}

export async function DELETE(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    const existing = await prisma.classroomStudent.findUnique({ where: { id }, select: { id: true } });
    if (!existing) return errorResponse("NOT_FOUND", "Siswa tidak ditemukan", 404);
    await prisma.classroomStudent.delete({ where: { id } });
    return successResponse({ deleted: true });
  } catch (error) {
    if (error instanceof AppError) return errorResponse(error.code, error.message, error.statusCode, error.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(error, "Gagal menghapus siswa"), 500);
  }
}
