import { NextRequest } from "next/server";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { readAttemptGrade } from "@/services/grading";
import { gradingSummarySelect } from "@/services/grading-queue";
import { parseStudentAssignment, applyAssignmentToQuestions } from "@/lib/student-assignment";
import { z } from "zod";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id } = await params;

    // HIGH-02: Pagination params
    const url = new URL(req.url);
    const paging = z.object({ page: z.coerce.number().int().min(1).max(100000), pageSize: z.coerce.number().int().min(1).max(200) }).safeParse({ page: url.searchParams.get("page") ?? "1", pageSize: url.searchParams.get("pageSize") ?? "100" });
    if (!paging.success) return errorResponse("VALIDATION_ERROR", "Halaman peserta tidak valid", 400);
    const { page, pageSize } = paging.data;
    const search = z.string().trim().max(100).safeParse(url.searchParams.get("search") || "");
    if (!search.success) return errorResponse("VALIDATION_ERROR", "Pencarian peserta tidak valid", 400);
    const skip = (page - 1) * pageSize;
    const studentWhere = { examId: id, ...(search.data ? { OR: [{ name: { contains: search.data, mode: "insensitive" as const } }, { nisn: { contains: search.data } }] } : {}) };

    const exam = await prisma.exam.findUnique({ where: { id } });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);

    const [students, total, questions] = await Promise.all([
      prisma.student.findMany({
        where: studentWhere,
        orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
        take: pageSize,
        skip,
        select: {
          id: true,
          name: true,
          nisn: true,
          status: true,
          isLocked: true,
          violationCount: true,
          violationCycleCount: true,
          recoveryRequired: true,
          assignedQuestions: true,
          gradingJob: { select: gradingSummarySelect },
          ipAddress: true,
          acceptedAt: true,
          kickedAt: true,
          kickReason: true,
          joinedAt: true,
          browserHeartbeatAt: true,
          takeoverRequestedAt: true,
          takeoverApprovedUntil: true,
          submittedAt: true,
          answers: {
            select: {
              questionId: true,
              selectedOption: true,
              isCorrect: true,
            },
          },
          proctoringEvents: {
            orderBy: { timestamp: "desc" },
            take: 3,
            select: {
              eventType: true,
              timestamp: true,
              metadata: true,
            },
          },
          _count: {
            select: {
              answers: true,
              proctoringEvents: true,
              warnings: true,
            },
          },
        },
      }),
      prisma.student.count({ where: studentWhere }),
      prisma.question.findMany({
        where: { examId: id },
        select: { id: true, points: true, type: true, correctAnswer: true, options: true },
      }),
    ]);

    const formattedStudents = students.map((s) => {
      const assignment = parseStudentAssignment(s.assignedQuestions);
      const studentQuestions = applyAssignmentToQuestions(questions, assignment);
      const assignedIds = new Set(assignment ? assignment.questionIds : questions.map(q => q.id));

      const answeredCount = s.answers.filter(
        (a) => assignedIds.has(a.questionId) && a.selectedOption !== null && a.selectedOption.trim() !== ""
      ).length;

      const grading = s.status === "submitted" ? readAttemptGrade(s, questions) : null;

      return {
        id: s.id,
        name: s.name,
        nisn: s.nisn,
        status: s.status,
        isLocked: s.isLocked,
        violationCount: s.violationCount,
        violationCycleCount: s.violationCycleCount,
        recoveryRequired: s.recoveryRequired,
        ipAddress: s.ipAddress,
        acceptedAt: s.acceptedAt,
        kickedAt: s.kickedAt,
        kickReason: s.kickReason,
        joinedAt: s.joinedAt,
        browserHeartbeatAt: s.browserHeartbeatAt,
        takeoverRequestedAt: s.takeoverRequestedAt,
        takeoverApprovedUntil: s.takeoverApprovedUntil,
        submittedAt: s.submittedAt,
        answeredCount,
        totalQuestions: studentQuestions.length,
        score: grading?.finalScore ?? null,
        earnedPoints: grading?.earnedPoints ?? null,
        totalPoints: grading?.totalPoints ?? null,
        pendingManualCount: grading?.pendingManualCount ?? 0,
        lastSeen: (globalThis as any).studentLastHeartbeat?.get(s.id)
          ? new Date((globalThis as any).studentLastHeartbeat.get(s.id)).toISOString()
          : null,
        recentViolations: s.proctoringEvents.map((ev) => ({
          eventType: ev.eventType,
          timestamp: ev.timestamp.toISOString(),
          metadata: ev.metadata,
        })),
        _count: s._count,
      };
    });

    return successResponse({
      examId: id,
      totalStudents: total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      students: formattedStudents,
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengambil data peserta"), 500);
  }
}

