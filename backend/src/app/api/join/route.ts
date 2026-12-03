import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { generateStudentSessionToken, verifyStudentSessionToken, hashStudentToken } from "@/lib/auth";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { getClientIp } from "@/lib/rate-limit";
import { checkAdmissionIdentity, checkAdmissionNetwork, recordAdmissionFailure } from "@/lib/admission-rate-limit";
import { createRequestLogger } from "@/lib/logger";
import { findBrowserIdentity, linkStudentToBrowser, setBrowserIdentityCookie } from "@/lib/browser-identity";
import { AppError } from "@/lib/errors";

const joinSchema = z.object({
  accessCode: z.string().trim().regex(/^[A-Za-z0-9]{6}$/, "Kode ujian harus terdiri dari 6 karakter huruf atau angka."),
  name: z.string().trim().min(2, "Nama minimal 2 karakter").max(100),
  nisn: z.string().trim().regex(/^\d{10}$/, "NISN harus 10 digit angka"),
});

function admissionConflict() {
  return new AppError("JOIN_CONFLICT", "Permintaan masuk untuk NISN ini sedang diproses. Periksa sesi Anda sebelum mencoba lagi.", 409);
}

function isDuplicateAdmission(error: Prisma.PrismaClientKnownRequestError): boolean {
  const fields = error.meta?.target;
  return error.code === "P2002" && Array.isArray(fields) &&
    fields.includes("nisn") && (fields.includes("exam_id") || fields.includes("examId"));
}

export async function POST(req: NextRequest) {
  // LOW-02: middleware.ts sudah inject x-request-id ke setiap request — pakai yang sama
  const log = createRequestLogger(req.headers.get("x-request-id") ?? undefined);
  try {
    const clientIp = getClientIp(req.headers);
    const userAgent = req.headers.get("user-agent") || null;
    log.info("Student join attempt", { ip: clientIp });

    const networkLimit = checkAdmissionNetwork(clientIp, "join");
    if (networkLimit) return networkLimit;

    const body = await req.json().catch(() => null);
    if (!body) {
      return recordAdmissionFailure(clientIp, errorResponse("INVALID_BODY", "Request body harus berupa JSON", 400));
    }

    const parsed = joinSchema.safeParse(body);
    if (!parsed.success) {
      return recordAdmissionFailure(clientIp,
        errorResponse("VALIDATION_ERROR", "Data join tidak valid", 400, parsed.error.flatten().fieldErrors));
    }

    const { accessCode, name, nisn } = parsed.data;
    const normalizedCode = accessCode.toUpperCase();
    const browser = await findBrowserIdentity(req);
    const identityLimit = checkAdmissionIdentity(
      browser ? `browser:${browser.id}` : `student:${clientIp}|${normalizedCode}|${nisn}`, "join");
    if (identityLimit) return identityLimit;

    // Find Exam by access code (case-insensitive)
    const exam = await prisma.exam.findUnique({ where: { accessCode: normalizedCode } });

    if (!exam) {
      return recordAdmissionFailure(clientIp, errorResponse("EXAM_NOT_FOUND", "Ujian dengan kode akses tersebut tidak ditemukan", 404));
    }

    if (exam.status === "ended" || exam.status === "archived") {
      return errorResponse("EXAM_ENDED", "Ujian telah berakhir", 400);
    }

    const now = new Date();
    if (exam.endTime && now > exam.endTime) {
      return errorResponse("EXAM_TIME_EXPIRED", "Waktu pengerjaan ujian telah berakhir", 400);
    }

    // 1. DETEKSI LEWAT JWT TOKEN: Jika request membawa token ujian ini dan statusnya sudah submitted, tolak langsung!
    const cookieToken = req.cookies.get("studentSession")?.value;
    const headerToken = req.headers.get("x-student-session");
    const existingToken = cookieToken || headerToken;

    if (existingToken) {
      const existingPayload = verifyStudentSessionToken(existingToken);
      if (existingPayload && existingPayload.examId === exam.id) {
        const studentFromToken = await prisma.student.findUnique({
          where: { id: existingPayload.studentId },
          select: { status: true, nisn: true, name: true },
        });

        if (studentFromToken && studentFromToken.status === "submitted") {
          return errorResponse(
            "ALREADY_SUBMITTED",
            "Token/perangkat ini telah menyelesaikan ujian ini. Anda tidak dapat mengerjakan ulang ujian yang sama.",
            403
          );
        }
      }
    }

    // Check if student with same NISN already exists in this exam
    let student = await prisma.student.findUnique({
      where: {
        examId_nisn: {
          examId: exam.id,
          nisn,
        },
      },
    });

    // Bug fix: deklarasi di scope luar agar tersedia di kedua path (reconnect & new student)
    // dan bisa dipakai saat cookies.set. DB hanya menyimpan hash-nya (sessionTokenHash).
    let freshToken: string;
    let browserToken: string | undefined;

    if (student) {
      if (student.status === "submitted") {
        return errorResponse("ALREADY_SUBMITTED", "NISN ini telah menyelesaikan dan mengumpulkan ujian", 403);
      }

      if (student.status === "kicked") {
        return errorResponse("STUDENT_KICKED", `Kamu telah dikeluarkan dari ujian ini: ${student.kickReason || "oleh pengawas"}`, 403);
      }

      if (student.status === "rejected") {
        const previous = student;
        freshToken = generateStudentSessionToken({ studentId: previous.id, examId: exam.id, nisn: previous.nisn });
        const updated = await prisma.$transaction(async (tx) => {
          const changed = await tx.student.updateMany({
            where: { id: previous.id, status: "rejected", sessionTokenHash: previous.sessionTokenHash },
            data: { name, status: "waiting", sessionTokenHash: hashStudentToken(freshToken), ipAddress: clientIp, userAgent, acceptedAt: null, kickReason: null },
          });
          if (!changed.count) throw admissionConflict();
          await tx.admissionHistory.create({ data: { studentId: previous.id, action: "reapplied" } });
          browserToken = await linkStudentToBrowser(tx, browser?.id, previous.id, name, nisn);
          return tx.student.findUniqueOrThrow({ where: { id: previous.id } });
        });
        student = updated;

        const io = (globalThis as any).io;
        if (io) {
          io.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_joined_waiting", {
            studentId: student.id, name: student.name, nisn: student.nisn, status: student.status, joinedAt: student.joinedAt.toISOString(),
          });
        }
      } else {

      // Reconnect scenario
      log.info("Student reconnect", { studentId: student.id, nisn: student.nisn, examId: exam.id });
      freshToken = generateStudentSessionToken({
        studentId: student.id,
        examId: exam.id,
        nisn: student.nisn,
      });
      const policy = (exam.violationPolicy && typeof exam.violationPolicy === "object" ? exam.violationPolicy : {}) as Record<string, unknown>;
      const maxViolations = typeof policy.max_violations === "number" && policy.max_violations > 0 ? policy.max_violations : 3;
      const policyAction = typeof policy.action === "string" ? policy.action : "lock";
      const previous = student;
      const reconnect = await prisma.$transaction(async (tx) => {
        const current = await tx.student.findUniqueOrThrow({ where: { id: previous.id } });
        if (current.sessionTokenHash !== previous.sessionTokenHash || current.status !== previous.status) {
          throw admissionConflict();
        }
        const previousIp = current.ipAddress;
        const ipChanged = Boolean(previousIp) && previousIp !== clientIp;
        const currentExam = await tx.exam.findUnique({ where: { id: exam.id }, select: { status: true, endTime: true } });
        const inProgress = currentExam?.status === "active" && (!currentExam.endTime || currentExam.endTime > new Date());
        const counts = ipChanged && inProgress && policy.detect_ip_change !== false && !current.isLocked;
        const nextCycle = current.violationCycleCount + (counts ? 1 : 0);
        const shouldLock = counts && nextCycle >= maxViolations && policyAction === "lock";
        const updated = await tx.student.update({
          where: { id: current.id },
          data: {
            name,
            sessionTokenHash: hashStudentToken(freshToken),
            ipAddress: clientIp,
            userAgent,
            ...(counts ? { violationCount: { increment: 1 }, violationCycleCount: { increment: 1 } } : {}),
            ...(shouldLock ? { isLocked: true } : {}),
          },
        });
        await tx.proctoringEvent.create({
          data: {
            studentId: current.id, examId: exam.id, eventType: "reconnect",
            metadata: { newIp: clientIp, oldIp: previousIp ?? null, ipChanged, reason: "rejoined_with_code" },
          },
        });
        const event = ipChanged ? await tx.proctoringEvent.create({
          data: { studentId: current.id, examId: exam.id, eventType: "ip_change", metadata: { oldIp: previousIp, newIp: clientIp } },
        }) : null;
        browserToken = await linkStudentToBrowser(tx, browser?.id, current.id, name, nisn);
        return { student: updated, event, shouldLock };
      }, { isolationLevel: "Serializable" });
      student = reconnect.student;
      if (reconnect.event) {
        const io = (globalThis as any).io;
        io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_violation", {
          studentId: student.id, name: student.name, nisn: student.nisn,
          violationCount: student.violationCount, violationCycleCount: student.violationCycleCount,
          isLocked: student.isLocked,
          event: { id: reconnect.event.id, eventType: "ip_change", timestamp: reconnect.event.timestamp.toISOString(), metadata: reconnect.event.metadata },
        });
      }
      if (reconnect.shouldLock) {
        const io = (globalThis as any).io;
        io?.of("/student-session").to(`student:${student.id}`).emit("student_locked", {
          message: "Batas pelanggaran tercapai dan sesi dikunci.", isLocked: true,
          violationCycleCount: student.violationCycleCount,
        });
      }
      }
    } else {
      // New student joining — status awal waiting (Item 11)
      const dummyId = crypto.randomUUID();
      log.info("New student joining to waiting room", { nisn, examId: exam.id });
      freshToken = generateStudentSessionToken({
        studentId: dummyId,
        examId: exam.id,
        nisn,
      });

      const freshTokenHash = hashStudentToken(freshToken);

      student = await prisma.$transaction(async (tx) => {
        const created = await tx.student.create({
          data: { id: dummyId, examId: exam.id, name, nisn, sessionTokenHash: freshTokenHash, status: "waiting", ipAddress: clientIp, userAgent },
        });
        await tx.admissionHistory.create({ data: { studentId: created.id, action: "requested" } });
        browserToken = await linkStudentToBrowser(tx, browser?.id, created.id, name, nisn);
        return created;
      });

      const io = (globalThis as any).io;
      if (io) {
        try {
          io.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_joined_waiting", {
            studentId: student.id,
            name: student.name,
            nisn: student.nisn,
            status: student.status,
            joinedAt: student.joinedAt.toISOString(),
          });

          io.of("/student-session").to(`exam:${exam.id}`).emit("student_joined_lobby", {
            studentId: student.id,
            name: student.name,
            nisn: student.nisn.length > 3 ? student.nisn.slice(0, 3) + "*******" : "*******",
            status: student.status,
            joinedAt: student.joinedAt.toISOString(),
          });
        } catch (socketErr) {
          console.error("Socket emit failed on student_joined_waiting:", socketErr);
        }
      }
    }

    const nextStep = student.status === "active" ? "session" : "waiting_room";

    const response = successResponse({
      nextStep,
      student: {
        id: student.id,
        name: student.name,
        nisn: student.nisn,
        examId: student.examId,
        status: student.status,
      },
      exam: {
        id: exam.id,
        title: exam.title,
        description: exam.description,
        durationMinutes: exam.durationMinutes,
        status: exam.status,
        startTime: exam.startTime,
        endTime: exam.endTime,
        serverTime: new Date().toISOString(),
      },
    });
    setBrowserIdentityCookie(response, browserToken);

    // Bug fix: gunakan freshToken (JWT asli), BUKAN student.sessionTokenHash.
    // Hash hanya disimpan di DB untuk verifikasi; browser butuh JWT asli untuk autentikasi.
    response.cookies.set("studentSession", freshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: exam.durationMinutes * 60 + 3600, // Duration + 1 hr buffer
    });

    log.info("Join success", { studentId: student.id, nisn: student.nisn, examId: exam.id });
    return response;
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    if (err instanceof Prisma.PrismaClientKnownRequestError && (isDuplicateAdmission(err) || err.code === "P2034")) {
      const conflict = admissionConflict();
      return errorResponse(conflict.code, conflict.message, conflict.statusCode);
    }
    log.error("Join error", { err: safeErrorMessage(err, "unknown") });
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal bergabung ke ujian"), 500);
  }
}
