import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { readAttemptGrade } from "@/services/grading";
import { gradingSummarySelect, isAutoGradingPending, publishedGrade } from "@/services/grading-queue";
import { parseStudentAssignment } from "@/lib/student-assignment";
import { z } from "zod";

type AnsweredCountRow = {
  studentId: string;
  count: number;
};

type RecentViolationRow = {
  studentId: string;
  eventType: string;
  timestamp: Date;
};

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
    const filter = z.enum(["all", "in-progress", "completed", "locked", "lobby"]).safeParse(url.searchParams.get("filter") ?? "all");
    if (!filter.success) return errorResponse("VALIDATION_ERROR", "Filter peserta tidak valid", 400);
    const skip = (page - 1) * pageSize;
    const filterWhere =
      filter.data === "in-progress"
        ? { status: { in: ["active", "accepted", "disconnected"] as ("active" | "accepted" | "disconnected")[] } }
        : filter.data === "completed"
        ? { status: "submitted" as const }
        : filter.data === "locked"
        ? { isLocked: true, status: { in: ["active", "disconnected"] as ("active" | "disconnected")[] } }
        : filter.data === "lobby"
        ? { status: "waiting" as const }
        : {};
    const studentWhere = { examId: id, ...filterWhere, ...(search.data ? { OR: [{ name: { contains: search.data, mode: "insensitive" as const } }, { nisn: { contains: search.data } }] } : {}) };

    const exam = await prisma.exam.findUnique({
      where: { id },
      select: { id: true, teacherId: true, _count: { select: { questions: true } } },
    });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);

    const [students, total] = await Promise.all([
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
        },
      }),
      prisma.student.count({ where: studentWhere }),
    ]);

    const studentIds = students.map(s => s.id);
    const violationStudentIds = students
      .filter(s => s.violationCount > 0 || s.isLocked)
      .map(s => s.id);
    const legacyStudentIds = students
      .filter(s => s.status === "submitted" && !isAutoGradingPending(s.gradingJob) && !publishedGrade(s.gradingJob))
      .map(s => s.id);

    const [answeredRows, violationRows, legacyQuestions, legacyAnswers] = await Promise.all([
      studentIds.length > 0
        ? prisma.$queryRaw<AnsweredCountRow[]>`
            SELECT a.student_id AS "studentId", COUNT(*)::int AS count
            FROM answers a
            JOIN students s ON s.id = a.student_id
            WHERE a.student_id IN (${Prisma.join(studentIds)})
              AND a.selected_option IS NOT NULL
              AND btrim(a.selected_option) <> ''
              AND (
                jsonb_typeof(s.assigned_questions->'questionIds') IS DISTINCT FROM 'array'
                OR (s.assigned_questions->'questionIds') = '[]'::jsonb
                OR (s.assigned_questions->'questionIds') ? a.question_id
              )
            GROUP BY a.student_id
          `
        : Promise.resolve([]),
      violationStudentIds.length > 0
        ? prisma.$queryRaw<RecentViolationRow[]>`
            SELECT student_id AS "studentId", event_type::text AS "eventType", timestamp
            FROM (
              SELECT student_id, event_type, timestamp,
                ROW_NUMBER() OVER (PARTITION BY student_id ORDER BY timestamp DESC) AS rn
              FROM proctoring_events
              WHERE student_id IN (${Prisma.join(violationStudentIds)})
                AND event_type IN ('tab_switch', 'window_blur', 'fullscreen_exit', 'right_click', 'devtools', 'ip_change', 'screenshot')
            ) ranked
            WHERE rn <= 2
            ORDER BY student_id, timestamp DESC
          `
        : Promise.resolve([]),
      legacyStudentIds.length > 0
        ? prisma.question.findMany({
            where: { examId: id },
            select: { id: true, points: true, type: true, correctAnswer: true, options: true },
          })
        : Promise.resolve([]),
      legacyStudentIds.length > 0
        ? prisma.answer.findMany({
            where: { studentId: { in: legacyStudentIds } },
            select: { studentId: true, questionId: true, selectedOption: true, isCorrect: true },
          })
        : Promise.resolve([]),
    ]);

    const answeredCountByStudent = new Map(answeredRows.map(r => [r.studentId, r.count]));
    const violationsByStudent = new Map<string, Array<{ eventType: string; timestamp: string }>>();
    for (const row of violationRows) {
      const list = violationsByStudent.get(row.studentId) ?? [];
      list.push({ eventType: row.eventType, timestamp: row.timestamp.toISOString() });
      violationsByStudent.set(row.studentId, list);
    }
    const legacyAnswersByStudent = new Map<string, typeof legacyAnswers>();
    for (const answer of legacyAnswers) {
      const group = legacyAnswersByStudent.get(answer.studentId) ?? [];
      group.push(answer);
      legacyAnswersByStudent.set(answer.studentId, group);
    }

    const heartbeatMap = (globalThis as { studentLastHeartbeat?: Map<string, number> }).studentLastHeartbeat;
    const examQuestionCount = exam._count.questions;

    const formattedStudents = students.map((s) => {
      const persisted = publishedGrade(s.gradingJob);
      const assignment = persisted ? null : parseStudentAssignment(s.assignedQuestions);
      const totalQuestions = persisted?.totalQuestions ?? assignment?.questionIds.length ?? examQuestionCount;
      const answeredCount = answeredCountByStudent.get(s.id) ?? 0;

      const grading = s.status === "submitted"
        ? readAttemptGrade(
            {
              assignedQuestions: s.assignedQuestions,
              gradingJob: s.gradingJob,
              answers: legacyAnswersByStudent.get(s.id) ?? [],
            },
            legacyQuestions
          )
        : null;

      const memoryLastSeen = heartbeatMap?.get(s.id);
      const lastSeen = memoryLastSeen
        ? new Date(memoryLastSeen).toISOString()
        : s.browserHeartbeatAt
        ? s.browserHeartbeatAt.toISOString()
        : null;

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
        totalQuestions,
        score: grading?.finalScore ?? null,
        earnedPoints: grading?.earnedPoints ?? null,
        totalPoints: grading?.totalPoints ?? null,
        pendingManualCount: grading?.pendingManualCount ?? 0,
        lastSeen,
        recentViolations: violationsByStudent.get(s.id) ?? [],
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
