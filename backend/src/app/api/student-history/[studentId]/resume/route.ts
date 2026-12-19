import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { generateStudentSessionToken, hashStudentToken } from "@/lib/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, successResponse } from "@/lib/response";
import { findBrowserIdentity } from "@/lib/browser-identity";
import { canResumeStudent } from "@/lib/proctoring-events";
import { acquireStudentLeaseLock } from "@/lib/student-session";

function privateResponse(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ studentId: string }> }) {
  try {
    const { studentId } = await params;
    const browser = await findBrowserIdentity(req);
    if (!browser) return privateResponse(errorResponse("BROWSER_SESSION_REQUIRED", "Riwayat browser tidak tersedia", 401));

    const linkRef = await prisma.browserStudent.findUnique({
      where: { browserId_studentId: { browserId: browser.id, studentId } },
      select: { student: { select: { nisn: true } } },
    });
    if (!linkRef) return privateResponse(errorResponse("NOT_FOUND", "Riwayat ujian tidak ditemukan", 404));

    const { student, token } = await prisma.$transaction(async tx => {
      await acquireStudentLeaseLock(tx, linkRef.student.nisn);
      const link = await tx.browserStudent.findUnique({
        where: { browserId_studentId: { browserId: browser.id, studentId } },
        include: {
          student: {
            select: {
              id: true,
              examId: true,
              nisn: true,
              status: true,
              isLocked: true,
              browserIdentityId: true,
              exam: { select: { id: true, status: true, endTime: true, durationMinutes: true } },
            },
          },
        },
      });
      if (!link) throw new AppError("NOT_FOUND", "Riwayat ujian tidak ditemukan", 404);

      const { student } = link;
      if (student.browserIdentityId && student.browserIdentityId !== browser.id) {
        throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi NISN ini sedang terikat ke browser lain. Minta persetujuan pengawas untuk berpindah.", 409);
      }
      if (!canResumeStudent({ studentStatus: student.status, examStatus: student.exam.status, endTime: student.exam.endTime })) {
        throw new AppError("SESSION_NOT_RESUMABLE", "Sesi ini tidak dapat dilanjutkan", 409);
      }

      const lease = await tx.studentBrowserLease.findUnique({ where: { nisn: student.nisn } });
      const now = new Date();
      if (lease && (lease.ownerBrowserId !== browser.id || (lease.studentId && lease.studentId !== student.id) ||
        (lease.transferBrowserId && lease.transferApprovedUntil && lease.transferApprovedUntil > now))) {
        throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi sudah terikat atau disetujui untuk browser lain.", 409);
      }

      const token = generateStudentSessionToken({ studentId: student.id, examId: student.examId, nisn: student.nisn });
      await tx.student.update({
        where: { id: student.id },
        data: { sessionTokenHash: hashStudentToken(token), browserIdentityId: browser.id, browserHeartbeatAt: now, takeoverBrowserId: null, takeoverRequestedAt: null, takeoverApprovedUntil: null },
      });
      await tx.studentBrowserLease.upsert({
        where: { nisn: student.nisn },
        create: { nisn: student.nisn, ownerBrowserId: browser.id, studentId: student.id, lastHeartbeatAt: now },
        update: { studentId: student.id, lastHeartbeatAt: now, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
      });
      return { student, token };
    });

    const response = successResponse({
      studentId: student.id,
      nextStep: student.status === "active" && student.exam.status === "active" ? "session" : "waiting_room",
      isLocked: student.isLocked,
    });
    response.cookies.set("studentSession", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: student.exam.durationMinutes * 60 + 3600,
    });
    return privateResponse(response);
  } catch (error) {
    if (error instanceof AppError) return privateResponse(errorResponse(error.code, error.message, error.statusCode, error.details));
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2034", "P2002"].includes(error.code)) {
      return privateResponse(errorResponse("SESSION_CHANGED", "Sesi sedang berubah. Muat ulang sebelum melanjutkan.", 409));
    }
    return privateResponse(errorResponse("INTERNAL_SERVER_ERROR", "Gagal melanjutkan ujian", 500));
  }
}
