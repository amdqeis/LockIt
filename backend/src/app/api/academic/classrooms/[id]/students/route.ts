import ExcelJS from "exceljs";
import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/middleware/auth";
import { errorResponse, safeErrorMessage, successResponse } from "@/lib/response";
import { AppError } from "@/lib/errors";

type Context = { params: Promise<{ id: string }> };
const rowSchema = z.object({ nisn: z.string().regex(/^\d{10}$/, "NISN harus terdiri dari 10 angka"), name: z.string().trim().min(2).max(100) });

async function classroomOr404(id: string) {
  const classroom = await prisma.classroom.findUnique({ where: { id }, select: { id: true, name: true, isArchived: true } });
  return classroom;
}

export async function GET(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    if (!(await classroomOr404(id))) return errorResponse("NOT_FOUND", "Kelas tidak ditemukan", 404);
    const students = await prisma.classroomStudent.findMany({ where: { classroomId: id }, orderBy: { name: "asc" } });
    return successResponse(students, 200, { "Cache-Control": "private, no-store" });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengambil daftar siswa"), 500);
  }
}

export async function POST(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    if (!(await classroomOr404(id))) return errorResponse("NOT_FOUND", "Kelas tidak ditemukan", 404);
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".xlsx")) return errorResponse("INVALID_FILE", "Pilih file template .xlsx", 400);
    if (file.size > 5 * 1024 * 1024) return errorResponse("FILE_TOO_LARGE", "Ukuran file maksimal 5 MB", 413);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await file.arrayBuffer()) as never);
    const sheet = workbook.worksheets[0];
    if (!sheet) return errorResponse("INVALID_FILE", "Sheet daftar siswa tidak ditemukan", 400);
    const rows: Array<{ nisn: string; name: string }> = [];
    const issues: Array<{ row: number; message: string }> = [];
    const seen = new Set<string>();
    let rowLimitExceeded = false;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const nisnCell = row.getCell(1).value;
      const nameCell = row.getCell(2).value;
      const nisn = String(typeof nisnCell === "object" && nisnCell && "text" in nisnCell ? nisnCell.text : nisnCell ?? "").trim();
      const name = String(typeof nameCell === "object" && nameCell && "text" in nameCell ? nameCell.text : nameCell ?? "").trim();
      if (!nisn && !name) return;
      const parsed = rowSchema.safeParse({ nisn, name });
      if (!parsed.success) { issues.push({ row: rowNumber, message: parsed.error.issues.map(issue => issue.message).join("; ") }); return; }
      if (seen.has(nisn)) { issues.push({ row: rowNumber, message: "NISN muncul lebih dari sekali di file" }); return; }
      if (rows.length >= 5000) { rowLimitExceeded = true; return; }
      seen.add(nisn);
      rows.push(parsed.data);
    });
    if (rowLimitExceeded) return errorResponse("ROW_LIMIT_EXCEEDED", "File hanya boleh berisi maksimal 5.000 baris siswa valid", 400);
    return successResponse({ rows, issues, validCount: rows.length }, 200, { "Cache-Control": "private, no-store" });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal membaca template siswa"), 500);
  }
}

export async function PUT(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    const classroom = await classroomOr404(id);
    if (!classroom) return errorResponse("NOT_FOUND", "Kelas tidak ditemukan", 404);
    if (classroom.isArchived) return errorResponse("CONFLICT", "Kelas arsip tidak dapat diubah", 409);
    const body = await req.json().catch(() => null);
    const parsed = z.object({ students: z.array(rowSchema).min(1).max(5000) }).safeParse(body);
    if (!parsed.success) return errorResponse("VALIDATION_ERROR", "Daftar siswa tidak valid", 400, parsed.error.flatten());
    const seen = new Set<string>();
    for (const row of parsed.data.students) {
      if (seen.has(row.nisn)) return errorResponse("DUPLICATE_NISN", `NISN ${row.nisn} tercantum lebih dari sekali`, 400);
      seen.add(row.nisn);
    }
    const before = await prisma.classroomStudent.findMany({ where: { classroomId: id, nisn: { in: [...seen] } }, select: { nisn: true } });
    await prisma.$transaction(parsed.data.students.map(row => prisma.classroomStudent.upsert({
      where: { classroomId_nisn: { classroomId: id, nisn: row.nisn } },
      create: { classroomId: id, ...row },
      update: { name: row.name },
    })));
    return successResponse({ saved: parsed.data.students.length, added: parsed.data.students.length - before.length, updated: before.length });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal menyimpan daftar siswa"), 500);
  }
}

export async function DELETE(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    const body = await req.json().catch(() => null);
    const nisn = typeof body?.nisn === "string" ? body.nisn : "";
    if (!/^\d{10}$/.test(nisn)) return errorResponse("VALIDATION_ERROR", "NISN tidak valid", 400);
    await prisma.classroomStudent.deleteMany({ where: { classroomId: id, nisn } });
    return successResponse({ deleted: true });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal menghapus siswa"), 500);
  }
}
