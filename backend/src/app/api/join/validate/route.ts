import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyStudentSessionToken } from "@/lib/auth";
import { successResponse, errorResponse } from "@/lib/response";
import { getClientIp } from "@/lib/rate-limit";
import { checkAdmissionIdentity, checkAdmissionNetwork, recordAdmissionFailure } from "@/lib/admission-rate-limit";
import { findBrowserIdentity } from "@/lib/browser-identity";
import { createRequestLogger } from "@/lib/logger";
import { STUDENT_HEARTBEAT_TIMEOUT_MS } from "@/lib/student-session";

// POST /api/join/validate
// Memvalidasi kode dan kecocokan NISN dengan daftar siswa kelas tanpa menaruh NISN di URL.
export async function POST(req: NextRequest) {
  const log = createRequestLogger(req.headers.get("x-request-id") ?? undefined);
  try {
    const clientIp = getClientIp(req.headers);

    const networkLimit = checkAdmissionNetwork(clientIp, "validate");
    if (networkLimit) return networkLimit;

    const body = await req.json().catch(() => null);
    const normalizedCode = typeof body?.code === "string" ? body.code.trim() : "";
    const nisn = typeof body?.nisn === "string" ? body.nisn.trim() : "";
    if (!/^\d{6}$/.test(normalizedCode)) {
      return recordAdmissionFailure(clientIp, errorResponse("INVALID_CODE", "Kode ujian harus terdiri dari 6 angka.", 400));
    }
    if (!/^\d{10}$/.test(nisn)) return errorResponse("INVALID_NISN", "NISN harus terdiri dari 10 angka.", 400);

    const browser = await findBrowserIdentity(req);
    if (browser) {
      const identityLimit = checkAdmissionIdentity(`browser:${browser.id}`, "validate");
      if (identityLimit) return identityLimit;
    }

    const exam = await prisma.exam.findUnique({
      where: { accessCode: normalizedCode.toUpperCase() },
      select: {
        id: true,
        title: true,
        status: true,
        durationMinutes: true,
        endTime: true,
        classroomId: true,
        classroom: { select: { name: true, isArchived: true } },
      },
    });

    if (!exam) {
      return recordAdmissionFailure(clientIp, errorResponse("EXAM_NOT_FOUND", "Kode ujian tidak ditemukan", 404));
    }

    const rosterEntry = exam.classroomId ? await prisma.classroomStudent.findUnique({ where: { classroomId_nisn: { classroomId: exam.classroomId, nisn } }, select: { name: true } }) : null;
    if (!rosterEntry || exam.classroom?.isArchived) return errorResponse("STUDENT_NOT_ENROLLED", "NISN tidak terdaftar pada kelas untuk kode ujian ini.", 403);

    if (exam.status === "ended" || exam.status === "archived") {
      return errorResponse("EXAM_ENDED", "Ujian telah berakhir", 410);
    }

    const now = new Date();
    if (exam.endTime && now > exam.endTime) {
      return errorResponse("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir", 410);
    }

    // Deteksi jika token/perangkat ini telah menyelesaikan ujian ini
    const cookieToken = req.cookies.get("studentSession")?.value;
    const headerToken = req.headers.get("x-student-session");
    const existingToken = cookieToken || headerToken;

    if (existingToken) {
      const existingPayload = verifyStudentSessionToken(existingToken);
      if (existingPayload && existingPayload.examId === exam.id && existingPayload.nisn === nisn) {
        const studentFromToken = await prisma.student.findUnique({
          where: { id: existingPayload.studentId },
          select: { status: true },
        });

        if (studentFromToken && studentFromToken.status === "submitted") {
          return errorResponse(
            "ALREADY_SUBMITTED",
            "Anda sudah menyelesaikan dan mengumpulkan ujian ini.",
            403
          );
        }
      }
    }

    log.info("Validate code success", { examId: exam.id, status: exam.status });

    const browserStudent = await prisma.student.findFirst({
      where: { nisn, status: { in: ["waiting", "accepted", "active", "disconnected"] }, browserIdentityId: { not: null } },
      orderBy: { browserHeartbeatAt: "desc" },
      select: { id: true, examId: true, browserIdentityId: true, browserHeartbeatAt: true },
    });
    const sameBrowser = !!browser && browserStudent?.browserIdentityId === browser.id;
    const activeElsewhere = !!browserStudent && !sameBrowser && !!browserStudent.browserHeartbeatAt && browserStudent.browserHeartbeatAt.getTime() > now.getTime() - STUDENT_HEARTBEAT_TIMEOUT_MS;

    return successResponse({
      exam: {
        id: exam.id,
        title: exam.title,
        status: exam.status,
        durationMinutes: exam.durationMinutes,
        endTime: exam.endTime?.toISOString() ?? null,
        serverTime: now.toISOString(),
      },
      student: { name: rosterEntry.name, classroomName: exam.classroom?.name || "" },
      session: activeElsewhere ? { state: "active_elsewhere" } : browserStudent && !sameBrowser ? { state: "saved_elsewhere" } : { state: "available" },
    }, 200, { "Cache-Control": "private, no-store" });
  } catch (err: any) {
    log.error("Validate code error", { err });
    return errorResponse("INTERNAL_SERVER_ERROR", "Gagal memvalidasi kode ujian", 500);
  }
}
