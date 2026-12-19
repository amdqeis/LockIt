import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { errorResponse, safeErrorMessage, successResponse } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { acquireStudentLeaseLock, RESUMABLE_STUDENT_STATUSES, STUDENT_HEARTBEAT_TIMEOUT_MS, STUDENT_TRANSFER_WINDOW_MS } from "@/lib/student-session";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; sid: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id, sid } = await params;
    const body = await req.json().catch(() => null);
    const requestedAt = typeof body?.requestedAt === "string" ? Date.parse(body.requestedAt) : NaN;
    if (!Number.isFinite(requestedAt)) return errorResponse("INVALID_TRANSFER_REQUEST", "Muat ulang monitoring dan pilih permintaan pindah yang masih aktif.", 400);
    const exam = await prisma.exam.findUnique({ where: { id }, select: { teacherId: true } });
    if (!exam) return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    assertTeacherExamAccess(teacher, exam);
    const studentRef = await prisma.student.findFirst({
      where: { id: sid, examId: id },
      select: { nisn: true },
    });
    if (!studentRef) return errorResponse("NOT_FOUND", "Peserta tidak ditemukan", 404);
    const result = await prisma.$transaction(async tx => {
      await acquireStudentLeaseLock(tx, studentRef.nisn);
      const student = await tx.student.findFirst({
        where: { id: sid, examId: id, status: { in: RESUMABLE_STUDENT_STATUSES }, exam: { status: { in: ["draft", "active"] } } },
        select: { nisn: true, browserIdentityId: true, browserHeartbeatAt: true, takeoverBrowserId: true, takeoverRequestedAt: true, takeoverApprovedUntil: true },
      });
      if (!student) return { error: "NOT_FOUND" as const };
      const lease = await tx.studentBrowserLease.findUnique({ where: { nisn: student.nisn } });
      const now = new Date();
      const cutoff = new Date(now.getTime() - STUDENT_HEARTBEAT_TIMEOUT_MS);
      if (!student.takeoverBrowserId || !student.takeoverRequestedAt || !student.browserIdentityId ||
        lease?.studentId !== sid || lease.ownerBrowserId !== student.browserIdentityId ||
        lease.transferBrowserId !== student.takeoverBrowserId ||
        lease.transferRequestedAt?.getTime() !== student.takeoverRequestedAt.getTime()) {
        return { error: "NO_REQUEST" as const };
      }
      if (student.takeoverRequestedAt.getTime() !== requestedAt) {
        throw new AppError("SESSION_CHANGED", "Permintaan pindah berubah. Muat ulang monitoring.", 409);
      }
      if (lease.lastHeartbeatAt > cutoff || (student.browserHeartbeatAt && student.browserHeartbeatAt > cutoff)) return { error: "STILL_ACTIVE" as const };
      if (lease.transferApprovedUntil && lease.transferApprovedUntil > now &&
        lease.transferApprovedUntil.getTime() === student.takeoverApprovedUntil?.getTime()) {
        return { reservationSeconds: Math.ceil((lease.transferApprovedUntil.getTime() - now.getTime()) / 1000) };
      }
      if (now.getTime() - student.takeoverRequestedAt.getTime() >= STUDENT_TRANSFER_WINDOW_MS) return { error: "NO_REQUEST" as const };
      const approvedUntil = new Date(now.getTime() + STUDENT_TRANSFER_WINDOW_MS);
      const leaseChanged = await tx.studentBrowserLease.updateMany({
        where: { nisn: student.nisn, studentId: sid, ownerBrowserId: student.browserIdentityId, lastHeartbeatAt: { lte: cutoff }, transferBrowserId: student.takeoverBrowserId, transferRequestedAt: student.takeoverRequestedAt },
        data: { transferApprovedUntil: approvedUntil },
      });
      if (!leaseChanged.count) throw new AppError("SESSION_CHANGED", "Status sesi berubah. Muat ulang monitoring.", 409);
      const changed = await tx.student.updateMany({
        where: { id: sid, examId: id, browserIdentityId: student.browserIdentityId, takeoverBrowserId: student.takeoverBrowserId, takeoverRequestedAt: student.takeoverRequestedAt, browserHeartbeatAt: student.browserHeartbeatAt },
        data: { takeoverApprovedUntil: approvedUntil, sessionTokenHash: "" },
      });
      if (!changed.count) throw new AppError("SESSION_CHANGED", "Status sesi berubah. Muat ulang monitoring.", 409);
      await tx.admissionHistory.create({ data: { studentId: sid, teacherId: teacher.teacherId, action: "approved", reason: "Perpindahan browser disetujui pengawas" } });
      return { reservationSeconds: STUDENT_TRANSFER_WINDOW_MS / 1000 };
    });
    if ("error" in result) {
      const message = result.error === "NOT_FOUND" ? "Peserta tidak ditemukan" : result.error === "NO_REQUEST" ? "Belum ada permintaan perpindahan browser" : result.error === "STILL_ACTIVE" ? "Browser sebelumnya masih aktif. Persetujuan baru tersedia setelah 60 detik tanpa heartbeat." : "Status sesi berubah. Muat ulang monitoring.";
      return errorResponse(String(result.error || "CONFLICT"), message, result.error === "NOT_FOUND" ? 404 : 409);
    }
    return successResponse({ approved: true, reservationSeconds: result.reservationSeconds });
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2034") {
      return errorResponse("SESSION_CHANGED", "Status sesi berubah. Muat ulang monitoring.", 409);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal menyetujui perpindahan browser"), 500);
  }
}
