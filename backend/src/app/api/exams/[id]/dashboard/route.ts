import { NextRequest } from "next/server";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";

type OverviewRow = {
  activeCount: number;
  disconnectedCount: number;
  submittedCount: number;
  waitingCount: number;
  acceptedCount: number;
  rejectedCount: number;
  lockedCount: number;
  totalViolations: number;
};

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id } = await params;

    const [exam, [overview]] = await Promise.all([
      prisma.exam.findUnique({
        where: { id },
        select: {
          id: true,
          teacherId: true,
          title: true,
          className: true,
          accessCode: true,
          durationMinutes: true,
          scheduledStartAt: true,
          status: true,
          startTime: true,
          endTime: true,
          _count: {
            select: {
              questions: true,
              students: true,
            },
          },
        },
      }),
      prisma.$queryRaw<OverviewRow[]>`
        SELECT
          COUNT(*) FILTER (WHERE status = 'active')::int AS "activeCount",
          COUNT(*) FILTER (WHERE status = 'disconnected')::int AS "disconnectedCount",
          COUNT(*) FILTER (WHERE status = 'submitted')::int AS "submittedCount",
          COUNT(*) FILTER (WHERE status = 'waiting')::int AS "waitingCount",
          COUNT(*) FILTER (WHERE status = 'accepted')::int AS "acceptedCount",
          COUNT(*) FILTER (WHERE status = 'rejected')::int AS "rejectedCount",
          COUNT(*) FILTER (WHERE is_locked AND status IN ('active', 'disconnected'))::int AS "lockedCount",
          COALESCE(SUM(violation_count), 0)::int AS "totalViolations"
        FROM students
        WHERE exam_id = ${id}
      `,
    ]);

    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);

    const activeCount = overview?.activeCount ?? 0;
    const disconnectedCount = overview?.disconnectedCount ?? 0;
    const submittedCount = overview?.submittedCount ?? 0;
    const waitingCount = overview?.waitingCount ?? 0;
    const acceptedCount = overview?.acceptedCount ?? 0;
    const rejectedCount = overview?.rejectedCount ?? 0;
    const lockedCount = overview?.lockedCount ?? 0;
    const totalViolations = overview?.totalViolations ?? 0;

    return successResponse({
      exam: {
        id: exam.id,
        title: exam.title,
        className: exam.className,
        accessCode: exam.accessCode,
        durationMinutes: exam.durationMinutes,
        scheduledStartAt: exam.scheduledStartAt,
        status: exam.status,
        startTime: exam.startTime,
        endTime: exam.endTime,
        totalQuestions: exam._count.questions,
      },
      overview: {
        totalJoined: exam._count.students,
        activeCount,
        disconnectedCount,
        submittedCount,
        waitingCount,
        acceptedCount,
        rejectedCount,
        lobbyCount: waitingCount + acceptedCount,
        lockedCount,
        totalViolations,
      },
      serverTime: new Date().toISOString(),
    });
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengambil data dashboard ujian"), 500);
  }
}
