import crypto from "crypto";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { generateStudentSessionToken, verifyStudentSessionToken, hashStudentToken } from "@/lib/auth";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { getClientIp, getTrustedClientIp } from "@/lib/rate-limit";
import { checkAdmissionIdentity, checkAdmissionNetwork, recordAdmissionFailure } from "@/lib/admission-rate-limit";
import { createRequestLogger } from "@/lib/logger";
import { findBrowserIdentity, hashBrowserToken, linkStudentToBrowser, setBrowserIdentityCookie } from "@/lib/browser-identity";
import { AppError } from "@/lib/errors";
import { acquireStudentLeaseLock, RESUMABLE_STUDENT_STATUSES, STUDENT_HEARTBEAT_TIMEOUT_MS, STUDENT_TRANSFER_WINDOW_MS } from "@/lib/student-session";

const joinSchema = z.object({
  accessCode: z.string().trim().regex(/^\d{6}$/, "Kode ujian harus terdiri dari 6 angka."),
  nisn: z.string().trim().regex(/^\d{10}$/, "NISN harus 10 digit angka"),
});

function admissionConflict() {
  return new AppError("JOIN_CONFLICT", "Permintaan masuk untuk NISN ini sedang diproses. Periksa sesi Anda sebelum mencoba lagi.", 409);
}

function isDuplicateAdmission(error: Prisma.PrismaClientKnownRequestError): boolean {
  const fields = error.meta?.target;
  return error.code === "P2002" && Array.isArray(fields) &&
    fields.includes("nisn") && (fields.length === 1 || fields.includes("exam_id") || fields.includes("examId"));
}

export async function POST(req: NextRequest) {
  // LOW-02: middleware.ts sudah inject x-request-id ke setiap request — pakai yang sama
  const log = createRequestLogger(req.headers.get("x-request-id") ?? undefined);
  try {
    const clientIp = getClientIp(req.headers);
    const trustedIp = getTrustedClientIp(req.headers);
    const userAgent = req.headers.get("user-agent") || null;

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

    const { accessCode, nisn } = parsed.data;
    const normalizedCode = accessCode.toUpperCase();
    let browser = await findBrowserIdentity(req);
    let newBrowserToken: string | undefined;
    const identityLimit = checkAdmissionIdentity(
      browser ? `browser:${browser.id}` : `student:${clientIp}|${normalizedCode}|${nisn}`, "join");
    if (identityLimit) return identityLimit;
    if (browser && browser.lastStudentNisn && browser.lastStudentNisn !== nisn) {
      browser = null;
    }

    // Find Exam by access code (case-insensitive)
    const exam = await prisma.exam.findUnique({
      where: { accessCode: normalizedCode },
      select: {
        id: true,
        status: true,
        classroomId: true,
        title: true,
        description: true,
        durationMinutes: true,
        startTime: true,
        endTime: true,
      },
    });

    if (!exam) {
      return recordAdmissionFailure(clientIp, errorResponse("EXAM_NOT_FOUND", "Ujian dengan kode akses tersebut tidak ditemukan", 404));
    }

    if (exam.status === "ended" || exam.status === "archived") {
      return errorResponse("EXAM_ENDED", "Ujian telah berakhir", 400);
    }

    const rosterEntry = exam.classroomId ? await prisma.classroomStudent.findUnique({ where: { classroomId_nisn: { classroomId: exam.classroomId, nisn } }, select: { name: true } }) : null;
    if (!rosterEntry) return errorResponse("STUDENT_NOT_ENROLLED", "NISN tidak terdaftar pada kelas untuk kode ujian ini.", 403);
    const name = rosterEntry.name;

    if (!browser) {
      newBrowserToken = crypto.randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);
      const createdBrowser = await prisma.browserIdentity.create({ data: { tokenHash: hashBrowserToken(newBrowserToken), expiresAt, lastStudentName: name, lastStudentNisn: nisn }, select: { id: true, expiresAt: true, lastStudentName: true, lastStudentNisn: true } });
      browser = createdBrowser;
    }
    const admissionError = (code: string, message: string, status: number) => {
      const response = errorResponse(code, message, status);
      setBrowserIdentityCookie(response, newBrowserToken);
      return response;
    };

    const cookieToken = req.cookies.get("studentSession")?.value;
    const existingToken = cookieToken || req.headers.get("x-student-session");
    const existingPayload = existingToken ? verifyStudentSessionToken(existingToken) : null;
    const browserId = browser.id;
    const result = await prisma.$transaction(async tx => {
      await acquireStudentLeaseLock(tx, nisn);
      const currentExam = await tx.exam.findUnique({
        where: { id: exam.id },
        select: { id: true, accessCode: true, status: true, endTime: true, violationPolicy: true },
      });
      if (!currentExam || currentExam.accessCode !== normalizedCode || !["draft", "active"].includes(currentExam.status)) {
        throw new AppError("EXAM_ENDED", "Ujian tidak lagi menerima peserta dengan kode ini.", 400);
      }
      if (currentExam.endTime && currentExam.endTime.getTime() <= Date.now()) {
        throw new AppError("EXAM_TIME_EXPIRED", "Waktu pengerjaan ujian telah berakhir", 400);
      }

      if (existingPayload?.examId === exam.id && existingPayload.nisn === nisn) {
        const existing = await tx.student.findUnique({ where: { id: existingPayload.studentId }, select: { status: true } });
        if (existing?.status === "submitted") {
          throw new AppError("ALREADY_SUBMITTED", "NISN ini telah menyelesaikan dan mengumpulkan ujian", 403);
        }
      }

      const previous = await tx.student.findUnique({
        where: { examId_nisn: { examId: exam.id, nisn } },
        select: {
          id: true,
          status: true,
          browserIdentityId: true,
          browserHeartbeatAt: true,
          sessionTokenHash: true,
          ipAddress: true,
          isLocked: true,
          violationCycleCount: true,
        },
      });
      if (previous?.status === "submitted") throw new AppError("ALREADY_SUBMITTED", "NISN ini telah menyelesaikan dan mengumpulkan ujian", 403);
      if (previous?.status === "kicked") throw new AppError("STUDENT_KICKED", "Kamu telah dikeluarkan dari ujian ini. Hubungi pengawas.", 403);

      const resumable = previous && RESUMABLE_STUDENT_STATUSES.includes(previous.status) ? previous : null;
      const lease = await tx.studentBrowserLease.upsert({
        where: { nisn },
        create: {
          nisn,
          ownerBrowserId: resumable?.browserIdentityId ?? browserId,
          studentId: resumable?.id,
          lastHeartbeatAt: resumable?.browserHeartbeatAt ?? new Date(),
        },
        update: {},
      });

      const prior = lease.studentId ? await tx.student.findUnique({
        where: { id: lease.studentId },
        select: { id: true, examId: true, status: true, browserIdentityId: true, browserHeartbeatAt: true, takeoverBrowserId: true, takeoverRequestedAt: true, takeoverApprovedUntil: true, sessionTokenHash: true, exam: { select: { status: true, endTime: true } } },
      }) : null;
      const now = new Date();
      const heartbeatCutoff = now.getTime() - STUDENT_HEARTBEAT_TIMEOUT_MS;
      const priorExpired = !!prior?.exam.endTime && prior.exam.endTime.getTime() <= now.getTime();
      const active = prior && RESUMABLE_STUDENT_STATUSES.includes(prior.status) && ["draft", "active"].includes(prior.exam.status) && !priorExpired ? prior : null;
      const sameOwner = lease.ownerBrowserId === browserId;
      const reservedFor = lease.transferApprovedUntil && lease.transferApprovedUntil > now ? lease.transferBrowserId : null;

      if (active && active.examId !== exam.id) {
        const canSwitchFromDraftLobby = sameOwner && active.exam.status === "draft" && ["waiting", "accepted"].includes(active.status);
        if (!canSwitchFromDraftLobby) {
          throw new AppError("SESSION_ACTIVE_ELSEWHERE", "NISN ini masih memiliki sesi ujian lain.", 409);
        }
      }
      if (reservedFor && reservedFor !== browserId) {
        throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Perpindahan sesi sudah disetujui untuk browser lain.", 409);
      }
      if (resumable?.browserIdentityId && resumable.browserIdentityId !== lease.ownerBrowserId) {
        throw admissionConflict();
      }
      if (resumable && !resumable.browserIdentityId) {
        if (!existingToken || hashStudentToken(existingToken) !== resumable.sessionTokenHash) {
          throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Gunakan browser sesi sebelumnya atau hubungi pengawas.", 409);
        }
      }

      let takeoverApproved = false;
      if (active && !sameOwner) {
        const stillActive = lease.lastHeartbeatAt.getTime() > heartbeatCutoff ||
          (active.browserHeartbeatAt?.getTime() ?? 0) > heartbeatCutoff;
        if (stillActive) {
          return { kind: "active_elsewhere" } as const;
        }
        const approved = reservedFor === browserId &&
          active.takeoverBrowserId === browserId &&
          !!active.takeoverRequestedAt && active.takeoverRequestedAt.getTime() === lease.transferRequestedAt?.getTime() &&
          !!active.takeoverApprovedUntil && active.takeoverApprovedUntil.getTime() === lease.transferApprovedUntil?.getTime() &&
          active.sessionTokenHash === "";
        if (!approved) {
          if (reservedFor) throw admissionConflict();
          const pending = lease.transferBrowserId && lease.transferRequestedAt &&
            now.getTime() - lease.transferRequestedAt.getTime() < STUDENT_TRANSFER_WINDOW_MS;
          if (pending && lease.transferBrowserId !== browserId) {
            return { kind: "transfer_pending_elsewhere" } as const;
          }
          if (!pending || active.takeoverBrowserId !== browserId) {
            await tx.student.update({
              where: { id: active.id },
              data: { takeoverBrowserId: browserId, takeoverRequestedAt: now, takeoverApprovedUntil: null },
            });
            await tx.studentBrowserLease.update({
              where: { nisn },
              data: { transferBrowserId: browserId, transferRequestedAt: now, transferApprovedUntil: null },
            });
            return { kind: "transfer_requested", studentId: active.id } as const;
          }
          return { kind: "transfer_requested" } as const;
        }
        takeoverApproved = true;
      } else if (!sameOwner && !prior && lease.lastHeartbeatAt.getTime() > heartbeatCutoff) {
        return { kind: "active_elsewhere" } as const;
      }

      const studentId = previous?.id ?? crypto.randomUUID();
      const token = generateStudentSessionToken({ studentId, examId: exam.id, nisn });
      const sessionFields = {
        sessionTokenHash: hashStudentToken(token),
        ipAddress: trustedIp === "unknown" ? previous?.ipAddress ?? null : trustedIp,
        userAgent,
        browserIdentityId: browserId,
        browserHeartbeatAt: now,
        takeoverBrowserId: null,
        takeoverRequestedAt: null,
        takeoverApprovedUntil: null,
      };

      let event = null;
      let shouldLock = false;
      let student;
      if (!previous) {
        student = await tx.student.create({
          data: { id: studentId, examId: exam.id, name, nisn, status: "waiting", ...sessionFields },
        });
        await Promise.all([
          tx.admissionHistory.create({ data: { studentId, action: "requested" } }),
          newBrowserToken
            ? tx.browserStudent.upsert({
                where: { browserId_studentId: { browserId, studentId } },
                create: { browserId, studentId },
                update: {},
              })
            : linkStudentToBrowser(tx, browserId, studentId, student.name, nisn),
          tx.studentBrowserLease.update({
            where: { nisn },
            data: { ownerBrowserId: browserId, studentId, lastHeartbeatAt: now, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
          }),
        ]);
      } else if (previous.status === "rejected") {
        student = await tx.student.update({
          where: { id: studentId },
          data: { name, status: "waiting", acceptedAt: null, kickReason: null, ...sessionFields },
        });
        await Promise.all([
          tx.admissionHistory.create({ data: { studentId, action: "reapplied" } }),
          linkStudentToBrowser(tx, browserId, studentId, student.name, nisn),
          tx.studentBrowserLease.update({
            where: { nisn },
            data: { ownerBrowserId: browserId, studentId, lastHeartbeatAt: now, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
          }),
        ]);
      } else {
        const ipChanged = !takeoverApproved && trustedIp !== "unknown" && Boolean(previous.ipAddress) && previous.ipAddress !== trustedIp;
        const policy = (currentExam.violationPolicy && typeof currentExam.violationPolicy === "object" ? currentExam.violationPolicy : {}) as Record<string, unknown>;
        const limit = typeof policy.max_violations === "number" && policy.max_violations > 0 ? policy.max_violations : 3;
        const counts = ipChanged && currentExam.status === "active" && policy.detect_ip_change !== false && !previous.isLocked;
        shouldLock = counts && previous.violationCycleCount + 1 >= limit && (policy.action ?? "lock") === "lock";
        student = await tx.student.update({
          where: { id: studentId },
          data: {
            ...sessionFields,
            ...(counts ? { violationCount: { increment: 1 }, violationCycleCount: { increment: 1 } } : {}),
            ...(shouldLock ? { isLocked: true } : {}),
          },
        });
        const [, ipEvent] = await Promise.all([
          tx.proctoringEvent.create({
            data: { studentId, examId: exam.id, eventType: "reconnect", metadata: { oldIp: previous.ipAddress, newIp: clientIp, ipChanged, reason: takeoverApproved ? "takeover_approved" : "rejoined_with_code" } },
          }),
          ipChanged
            ? tx.proctoringEvent.create({
                data: { studentId, examId: exam.id, eventType: "ip_change", metadata: { oldIp: previous.ipAddress, newIp: clientIp } },
              })
            : Promise.resolve(null),
          linkStudentToBrowser(tx, browserId, studentId, student.name, nisn),
          tx.studentBrowserLease.update({
            where: { nisn },
            data: { ownerBrowserId: browserId, studentId, lastHeartbeatAt: now, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
          }),
        ]);
        event = ipEvent;
      }
      return { kind: "joined", student, token, event, shouldLock, requested: !previous || previous.status === "rejected", initial: !previous } as const;
    }, { maxWait: 15_000, timeout: 15_000 });

    const io = (globalThis as any).io;
    if (result.kind === "active_elsewhere") {
      return admissionError("SESSION_ACTIVE_ELSEWHERE", "NISN ini sedang digunakan di browser lain. Lanjutkan dari browser tersebut.", 409);
    }
    if (result.kind === "transfer_pending_elsewhere") {
      return admissionError("SESSION_ACTIVE_ELSEWHERE", "Sudah ada permintaan pindah untuk browser lain. Hubungi pengawas.", 409);
    }
    if (result.kind === "transfer_requested") {
      if (result.studentId) io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_joined_waiting", { studentId: result.studentId, takeoverRequested: true });
      return admissionError("TRANSFER_APPROVAL_REQUIRED", "Sesi tersimpan di browser lain. Perpindahan hanya dapat dilanjutkan setelah 60 detik tanpa heartbeat dan persetujuan pengawas.", 409);
    }

    const { student, token: freshToken, event, shouldLock } = result;
    if (result.requested) {
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_joined_waiting", {
        studentId: student.id, name: student.name, nisn: student.nisn,
        status: student.status, joinedAt: student.joinedAt.toISOString(),
      });
    }
    if (result.initial) {
      io?.of("/student-session").to(`exam:${exam.id}`).emit("student_joined_lobby", {
        studentId: student.id, name: student.name, nisn: student.nisn.slice(0, 3) + "*******",
        status: student.status, joinedAt: student.joinedAt.toISOString(),
      });
    }
    if (event) {
      io?.of("/teacher-dashboard").to(`exam:${exam.id}`).emit("student_violation", {
        studentId: student.id, name: student.name, nisn: student.nisn,
        violationCount: student.violationCount, violationCycleCount: student.violationCycleCount,
        isLocked: student.isLocked,
        event: { id: event.id, eventType: "ip_change", timestamp: event.timestamp.toISOString(), metadata: event.metadata },
      });
    }
    if (shouldLock) {
      io?.of("/student-session").to(`student:${student.id}`).emit("student_locked", {
        message: "Batas pelanggaran tercapai dan sesi dikunci.", isLocked: true,
        violationCycleCount: student.violationCycleCount,
      });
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
    }, 200, { "Cache-Control": "private, no-store" });
    if (newBrowserToken) setBrowserIdentityCookie(response, newBrowserToken);

    // Bug fix: gunakan freshToken (JWT asli), BUKAN student.sessionTokenHash.
    // Hash hanya disimpan di DB untuk verifikasi; browser butuh JWT asli untuk autentikasi.
    response.cookies.set("studentSession", freshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: exam.durationMinutes * 60 + 3600, // Duration + 1 hr buffer
    });

    log.info("Join success", { studentId: student.id, examId: exam.id });
    return response;
  } catch (err) {
    if (err instanceof AppError) return errorResponse(err.code, err.message, err.statusCode, err.details);
    if (err instanceof Prisma.PrismaClientKnownRequestError && (isDuplicateAdmission(err) || err.code === "P2034")) {
      const conflict = admissionConflict();
      return errorResponse(conflict.code, conflict.message, conflict.statusCode);
    }
    const errorCode = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
    log.error("Join error", { code: errorCode, err: safeErrorMessage(err, "unknown") });
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal bergabung ke ujian"), 500);
  }
}
