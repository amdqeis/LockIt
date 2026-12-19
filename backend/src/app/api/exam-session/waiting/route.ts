import { NextRequest } from "next/server";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError, UnauthorizedError } from "@/lib/errors";
import { acquireStudentLeaseLock, STUDENT_HEARTBEAT_WRITE_INTERVAL_MS } from "@/lib/student-session";
import { assertBoundLeaseInTx, boundExamSession } from "@/services/exam-submission";

const questionCountCache = new Map<string, { expiresAt: number; count: number }>();

async function readQuestionCount(examId: string, revision: number): Promise<number> {
  const key = `${examId}:${revision}`;
  const cached = questionCountCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.count;
  const count = await prisma.question.count({ where: { examId } });
  if (questionCountCache.size >= 32) {
    const oldest = questionCountCache.keys().next().value;
    if (oldest !== undefined) questionCountCache.delete(oldest);
  }
  questionCountCache.set(key, { expiresAt: Date.now() + 15_000, count });
  return count;
}

export async function GET(req: NextRequest) {
  try {
    const isInitialProbe = req.nextUrl.searchParams.get("initial") === "true";
    const hasStudentToken = Boolean(
      req.cookies.get("studentSession")?.value || req.headers.get("x-student-session")
    );

    if (isInitialProbe && !hasStudentToken) {
      return successResponse(null);
    }

    const bound = boundExamSession(req);
    let student: any;
    let leaseSnapshot: {
      ownerBrowserId: string;
      studentId: string | null;
      lastHeartbeatAt: Date;
      transferBrowserId: string | null;
      transferRequestedAt: Date | null;
      transferApprovedUntil: Date | null;
    } | null = null;

    if (bound) {
      const [currentStudent, browser, lease] = await Promise.all([
        prisma.student.findUnique({
          where: { id: bound.studentId },
          select: {
            id: true,
            examId: true,
            name: true,
            nisn: true,
            status: true,
            kickReason: true,
            isLocked: true,
            violationCount: true,
            violationCycleCount: true,
            recoveryRequired: true,
            sessionTokenHash: true,
            browserIdentityId: true,
            browserHeartbeatAt: true,
            takeoverBrowserId: true,
            takeoverRequestedAt: true,
            takeoverApprovedUntil: true,
            exam: {
              select: {
                id: true,
                title: true,
                accessCode: true,
                durationMinutes: true,
                status: true,
                revision: true,
                startTime: true,
                endTime: true,
              },
            },
          },
        }),
        prisma.browserIdentity.findUnique({
          where: { tokenHash: bound.browserHash },
          select: { id: true, expiresAt: true },
        }),
        prisma.studentBrowserLease.findUnique({
          where: { nisn: bound.nisn },
          select: {
            ownerBrowserId: true,
            studentId: true,
            lastHeartbeatAt: true,
            transferBrowserId: true,
            transferRequestedAt: true,
            transferApprovedUntil: true,
          },
        }),
      ]);
      assertBoundLeaseInTx({ bound, current: currentStudent, browser, lease });
      if (currentStudent!.status === "submitted") {
        throw new AppError("ALREADY_SUBMITTED", "Ujian ini sudah dikumpulkan. Anda tidak dapat mengakses sesi ujian kembali.", 403);
      }
      student = currentStudent;
      leaseSnapshot = lease;
    } else {
      ({ student } = await authenticateStudent(req));
      if (!student) throw new UnauthorizedError("Sesi ujian peserta tidak ditemukan. Silakan join ulang.");
    }

    const heartbeatAt = new Date();
    const staleBefore = new Date(heartbeatAt.getTime() - STUDENT_HEARTBEAT_WRITE_INTERVAL_MS);
    const needsStudentWrite =
      !student.browserHeartbeatAt ||
      student.browserHeartbeatAt <= staleBefore ||
      student.takeoverBrowserId !== null ||
      student.takeoverRequestedAt !== null ||
      student.takeoverApprovedUntil !== null;

    let heartbeatAccepted = true;
    let needsTransaction = needsStudentWrite;
    if (!needsTransaction) {
      leaseSnapshot ??= await prisma.studentBrowserLease.findUnique({
        where: { nisn: student.nisn },
        select: {
          ownerBrowserId: true,
          studentId: true,
          lastHeartbeatAt: true,
          transferBrowserId: true,
          transferRequestedAt: true,
          transferApprovedUntil: true,
        },
      });
      if (!leaseSnapshot || leaseSnapshot.ownerBrowserId !== (student.browserIdentityId ?? "")) {
        heartbeatAccepted = false;
      } else if (
        leaseSnapshot.lastHeartbeatAt <= staleBefore ||
        leaseSnapshot.transferBrowserId !== null ||
        leaseSnapshot.transferRequestedAt !== null ||
        leaseSnapshot.transferApprovedUntil !== null
      ) {
        needsTransaction = true;
      }
    }

    if (heartbeatAccepted && needsTransaction) {
      heartbeatAccepted = await prisma.$transaction(async tx => {
        await acquireStudentLeaseLock(tx, student.nisn);
        const current = await tx.student.findUnique({
          where: { id: student.id },
          select: {
            sessionTokenHash: true,
            browserIdentityId: true,
            browserHeartbeatAt: true,
            takeoverBrowserId: true,
            takeoverRequestedAt: true,
            takeoverApprovedUntil: true,
          },
        });
        if (!current || current.sessionTokenHash !== student.sessionTokenHash || current.browserIdentityId !== student.browserIdentityId) {
          return false;
        }
        const lease = await tx.studentBrowserLease.findUnique({
          where: { nisn: student.nisn },
          select: {
            ownerBrowserId: true,
            lastHeartbeatAt: true,
            transferBrowserId: true,
            transferRequestedAt: true,
            transferApprovedUntil: true,
          },
        });
        if (!lease || lease.ownerBrowserId !== (student.browserIdentityId ?? "")) {
          return false;
        }
        const writeStudent =
          !current.browserHeartbeatAt ||
          current.browserHeartbeatAt <= staleBefore ||
          current.takeoverBrowserId !== null ||
          current.takeoverRequestedAt !== null ||
          current.takeoverApprovedUntil !== null;
        const writeLease =
          lease.lastHeartbeatAt <= staleBefore ||
          lease.transferBrowserId !== null ||
          lease.transferRequestedAt !== null ||
          lease.transferApprovedUntil !== null;

        if (writeStudent) {
          const changed = await tx.student.updateMany({
            where: { id: student.id, sessionTokenHash: student.sessionTokenHash, browserIdentityId: student.browserIdentityId },
            data: { browserHeartbeatAt: heartbeatAt, takeoverBrowserId: null, takeoverRequestedAt: null, takeoverApprovedUntil: null },
          });
          if (!changed.count) return false;
        }
        if (writeLease) {
          const leaseChanged = await tx.studentBrowserLease.updateMany({
            where: { nisn: student.nisn, ownerBrowserId: student.browserIdentityId ?? "" },
            data: { lastHeartbeatAt: heartbeatAt, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
          });
          if (leaseChanged.count !== 1) return false;
        }
        return true;
      }, { maxWait: 15_000, timeout: 10_000 });
    }
    if (!heartbeatAccepted) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ujian telah dipindahkan atau berubah.", 409);
    const exam = student.exam;

    const [questionCount, latestAdmissionAction] = await Promise.all([
      readQuestionCount(exam.id, exam.revision ?? 1),
      prisma.admissionHistory.findFirst({
        where: { studentId: student.id },
        orderBy: { createdAt: "desc" },
        select: { action: true, reason: true, createdAt: true },
      }),
    ]);

    return successResponse({
      student: {
        id: student.id,
        name: student.name,
        nisn: student.nisn,
        status: student.status,
        kickReason: student.kickReason ?? null,
        isLocked: student.isLocked,
        violationCount: student.violationCount,
        violationCycleCount: student.violationCycleCount,
        recoveryRequired: student.recoveryRequired,
        latestAdmissionAction,
      },
      exam: {
        id: exam.id,
        title: exam.title,
        accessCode: exam.accessCode,
        durationMinutes: exam.durationMinutes,
        status: exam.status,
        questionCount,
        startTime: exam.startTime?.toISOString() ?? null,
        endTime: exam.endTime?.toISOString() ?? null,
        serverTime: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal memuat status waiting room"), 500);
  }
}
