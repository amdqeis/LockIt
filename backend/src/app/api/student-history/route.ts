import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { readAttemptGrade } from "@/services/grading";
import { gradingSummarySelect, isAutoGradingPending, publishedGrade } from "@/services/grading-queue";
import { authenticateStudent } from "@/lib/middleware/auth";
import { AppError } from "@/lib/errors";
import { errorResponse, successResponse } from "@/lib/response";
import { associateStudentWithBrowser, findBrowserIdentity } from "@/lib/browser-identity";
import { canResumeStudent, isExamEnded } from "@/lib/proctoring-events";

const PAGE_SIZE = 20;

function privateResponse(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function POST(req: NextRequest) {
  try {
    const { student } = await authenticateStudent(req, { skipSubmittedCheck: true });
    const response = successResponse({ initialized: true });
    await associateStudentWithBrowser(req, student.id, response);
    return privateResponse(response);
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 401) {
      return privateResponse(successResponse({ initialized: false }));
    }
    if (error instanceof AppError) {
      return privateResponse(errorResponse(error.code, error.message, error.statusCode, error.details));
    }
    return privateResponse(errorResponse("INTERNAL_SERVER_ERROR", "Gagal menyiapkan riwayat ujian", 500));
  }
}

export async function GET(req: NextRequest) {
  try {
    const browser = await findBrowserIdentity(req);
    if (!browser) return privateResponse(successResponse({ items: [], nextCursor: null }));

    const cursor = req.nextUrl.searchParams.get("cursor");
    if (cursor) {
      const ownsCursor = await prisma.browserStudent.findUnique({
        where: { browserId_studentId: { browserId: browser.id, studentId: cursor } },
        select: { studentId: true },
      });
      if (!ownsCursor) return privateResponse(errorResponse("INVALID_CURSOR", "Cursor riwayat tidak valid", 400));
    }

    const entries = await prisma.browserStudent.findMany({
      where: { browserId: browser.id },
      orderBy: [{ linkedAt: "desc" }, { studentId: "desc" }],
      take: PAGE_SIZE + 1,
      ...(cursor ? { cursor: { browserId_studentId: { browserId: browser.id, studentId: cursor } }, skip: 1 } : {}),
      include: {
        student: {
          select: {
            id: true,
            name: true,
            status: true,
            isLocked: true,
            joinedAt: true,
            submittedAt: true,
            assignedQuestions: true,
            exam: {
              select: {
                id: true,
                title: true,
                status: true,
                durationMinutes: true,
                endTime: true,
                subjectName: true,
                category: true,
                subjectFolder: { select: { name: true } },
                settings: true,
              },
            },
            gradingJob: { select: gradingSummarySelect },
          },
        },
      },
    });

    const hasMore = entries.length > PAGE_SIZE;
    const page = entries.slice(0, PAGE_SIZE);

    const legacyFallbackEntries = page.filter(({ student }) => {
      const settings = student.exam.settings && typeof student.exam.settings === "object"
        ? student.exam.settings as Record<string, unknown>
        : {};
      const showScoreToStudent = settings.show_score_to_student !== false;
      return student.status === "submitted" && showScoreToStudent && !isAutoGradingPending(student.gradingJob) && !publishedGrade(student.gradingJob);
    });

    const legacyStudentIds = legacyFallbackEntries.map(entry => entry.student.id);
    const legacyExamIds = [...new Set(legacyFallbackEntries.map(entry => entry.student.exam.id))];

    const [legacyQuestions, legacyAnswers] = legacyStudentIds.length > 0
      ? await Promise.all([
          prisma.question.findMany({
            where: { examId: { in: legacyExamIds } },
            select: { id: true, examId: true, type: true, points: true, correctAnswer: true, options: true },
          }),
          prisma.answer.findMany({
            where: { studentId: { in: legacyStudentIds } },
            select: { studentId: true, questionId: true, isCorrect: true, selectedOption: true },
          }),
        ])
      : [[], []];

    const questionsByExam = new Map<string, typeof legacyQuestions>();
    for (const q of legacyQuestions) {
      const group = questionsByExam.get(q.examId) ?? [];
      group.push(q);
      questionsByExam.set(q.examId, group);
    }
    const answersByStudent = new Map<string, typeof legacyAnswers>();
    for (const a of legacyAnswers) {
      const group = answersByStudent.get(a.studentId) ?? [];
      group.push(a);
      answersByStudent.set(a.studentId, group);
    }

    const items = page.map(({ linkedAt, student }) => {
      const settings = student.exam.settings && typeof student.exam.settings === "object"
        ? student.exam.settings as Record<string, unknown>
        : {};
      const showScoreToStudent = settings.show_score_to_student !== false;
      const allowAnswerReview = settings.allow_answer_review === true;
      const canResume = canResumeStudent({
        studentStatus: student.status,
        examStatus: student.exam.status,
        endTime: student.exam.endTime,
      });
      let score: number | null = null;
      let pendingManualCount = 0;
      if (student.status === "submitted" && showScoreToStudent) {
        const calculated = readAttemptGrade(
          {
            assignedQuestions: student.assignedQuestions,
            gradingJob: student.gradingJob,
            answers: answersByStudent.get(student.id) ?? [],
          },
          questionsByExam.get(student.exam.id) ?? []
        );
        score = calculated.finalScore;
        pendingManualCount = calculated.pendingManualCount;
      }
      const examSettings = settings;
      return {
        studentId: student.id,
        studentName: student.name,
        status: student.status,
        joinedAt: student.joinedAt.toISOString(),
        submittedAt: student.submittedAt?.toISOString() ?? null,
        linkedAt: linkedAt.toISOString(),
        exam: {
          id: student.exam.id,
          title: student.exam.title,
          status: student.exam.status,
          className: typeof examSettings.class_name === "string" ? examSettings.class_name : null,
          subjectName: student.exam.subjectName || student.exam.subjectFolder?.name || null,
          examType: student.exam.category || (typeof examSettings.exam_type === "string" ? examSettings.exam_type : null),
        },
        isLocked: student.isLocked,
        score,
        ...(showScoreToStudent ? { pendingManualCount } : {}),
        canResume,
        allowAnswerReview,
        gradingStatus: student.gradingJob?.status,
        canReview: student.status === "submitted" && allowAnswerReview && isExamEnded(student.exam) && !isAutoGradingPending(student.gradingJob),
      };
    });

    return privateResponse(successResponse({
      items,
      nextCursor: hasMore ? page[page.length - 1]?.studentId ?? null : null,
    }));
  } catch {
    return privateResponse(errorResponse("INTERNAL_SERVER_ERROR", "Gagal memuat riwayat ujian", 500));
  }
}
