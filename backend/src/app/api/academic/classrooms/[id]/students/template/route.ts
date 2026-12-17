import ExcelJS from "exceljs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/middleware/auth";
import { errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";

type Context = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Context) {
  try {
    await requireAdmin(req);
    const { id } = await params;
    const classroom = await prisma.classroom.findUnique({ where: { id }, select: { name: true } });
    if (!classroom) return errorResponse("NOT_FOUND", "Kelas tidak ditemukan", 404);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Daftar Siswa");
    sheet.columns = [{ header: "NISN", key: "nisn", width: 18 }, { header: "Nama", key: "name", width: 36 }];
    sheet.getColumn(1).numFmt = "@";
    sheet.getRow(1).font = { bold: true };
    const bytes = await workbook.xlsx.writeBuffer();
    const safeClassName = classroom.name.replace(/[^\p{L}\p{N}_-]+/gu, "_");
    return new NextResponse(Buffer.from(bytes), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="template_siswa_${safeClassName}.xlsx"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal membuat template siswa"), 500);
  }
}
