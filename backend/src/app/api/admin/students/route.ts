import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/middleware/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, safeErrorMessage, successResponse } from "@/lib/response";

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  gradeLevelId: z.string().trim().min(1).optional(),
  classroomId: z.string().trim().min(1).optional(),
  includeArchived: z.enum(["true", "false"]).default("false"),
});

const studentSchema = z.object({
  classroomId: z.string().trim().min(1),
  nisn: z.string().regex(/^\d{10}$/, "NISN harus terdiri dari 10 angka"),
  name: z.string().trim().min(2, "Nama siswa minimal 2 karakter").max(100),
});
const bulkSchema = z.object({ students: z.array(studentSchema).min(1).max(5000) });

function isUniqueConstraintError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

export async function GET(req: NextRequest) {
  try {
    await requireAdmin(req);
    const parsed = querySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "Parameter query tidak valid", 400, parsed.error.flatten().fieldErrors);
    }

    const { page, limit, search, gradeLevelId, classroomId, includeArchived } = parsed.data;
    const classroomFilter: Prisma.ClassroomWhereInput = {};
    if (includeArchived !== "true") {
      classroomFilter.isArchived = false;
      classroomFilter.gradeLevel = { isArchived: false };
    }
    if (gradeLevelId) classroomFilter.gradeLevelId = gradeLevelId;
    if (classroomId) classroomFilter.id = classroomId;

    const where: Prisma.ClassroomStudentWhereInput = {};
    if (Object.keys(classroomFilter).length) where.classroom = { is: classroomFilter };
    if (search) {
      where.OR = [
        { nisn: { contains: search } },
        { name: { contains: search, mode: "insensitive" } },
      ];
    }

    const activeClassroomWhere: Prisma.ClassroomWhereInput = {
      isArchived: false,
      gradeLevel: { isArchived: false },
    };
    const skip = (page - 1) * limit;
    const [students, total, totalStudents, activeClassrooms, occupiedClassrooms] = await Promise.all([
      prisma.classroomStudent.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { classroom: { gradeLevel: { name: "asc" } } },
          { classroom: { name: "asc" } },
          { name: "asc" },
        ],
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
      }),
      prisma.classroomStudent.count({ where }),
      prisma.classroomStudent.count({ where: { classroom: { is: activeClassroomWhere } } }),
      prisma.classroom.count({ where: activeClassroomWhere }),
      prisma.classroom.count({ where: { ...activeClassroomWhere, students: { some: {} } } }),
    ]);

    return successResponse({
      data: students.map(student => ({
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
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      summary: {
        totalStudents,
        activeClassrooms,
        emptyClassrooms: Math.max(0, activeClassrooms - occupiedClassrooms),
      },
    }, 200, { "Cache-Control": "private, no-store" });
  } catch (error) {
    if (error instanceof AppError) return errorResponse(error.code, error.message, error.statusCode, error.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(error, "Gagal mengambil database siswa"), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireAdmin(req);
    const body = await req.json().catch(() => null);
    if (body && typeof body === "object" && "students" in body) {
      const batch = bulkSchema.safeParse(body);
      if (!batch.success) return errorResponse("VALIDATION_ERROR", "Daftar harus berisi 1–5.000 siswa dengan data yang valid.", 400);

      const students = batch.data.students;
      const classroomIds = [...new Set(students.map(student => student.classroomId))];
      const classrooms = await prisma.classroom.findMany({
        where: { id: { in: classroomIds }, isArchived: false, gradeLevel: { isArchived: false } },
        select: { id: true },
      });
      if (classrooms.length !== classroomIds.length) {
        return errorResponse("CONFLICT", "Ada kelas atau tingkat yang sudah tidak aktif. Muat ulang halaman dan pilih kelas yang aktif.", 409);
      }

      const result = await prisma.classroomStudent.createMany({ data: students, skipDuplicates: true });
      return successResponse({ added: result.count, skipped: students.length - result.count }, 201);
    }
    const parsed = studentSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse("VALIDATION_ERROR", "Data siswa tidak valid", 400, parsed.error.flatten().fieldErrors);
    }

    const classroom = await prisma.classroom.findUnique({
      where: { id: parsed.data.classroomId },
      select: { id: true, name: true, isArchived: true, gradeLevelId: true, gradeLevel: { select: { id: true, name: true } } },
    });
    if (!classroom) return errorResponse("NOT_FOUND", "Kelas tidak ditemukan", 404);
    if (classroom.isArchived) return errorResponse("CONFLICT", "Kelas yang diarsipkan tidak dapat menerima siswa baru.", 409);

    const existing = await prisma.classroomStudent.findUnique({
      where: { classroomId_nisn: { classroomId: classroom.id, nisn: parsed.data.nisn } },
      select: { id: true },
    });
    if (existing) return errorResponse("CONFLICT", "NISN sudah terdaftar di kelas ini.", 409);

    const student = await prisma.classroomStudent.create({
      data: { classroomId: classroom.id, nisn: parsed.data.nisn, name: parsed.data.name },
      select: { id: true, nisn: true, name: true, classroomId: true, createdAt: true, updatedAt: true },
    });
    return successResponse({
      ...student,
      classroomName: classroom.name,
      classroomArchived: classroom.isArchived,
      gradeLevelId: classroom.gradeLevelId,
      gradeLevelName: classroom.gradeLevel.name,
    }, 201);
  } catch (error) {
    if (error instanceof AppError) return errorResponse(error.code, error.message, error.statusCode, error.details);
    if (isUniqueConstraintError(error)) return errorResponse("CONFLICT", "NISN sudah terdaftar di kelas ini.", 409);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(error, "Gagal menambahkan siswa"), 500);
  }
}
