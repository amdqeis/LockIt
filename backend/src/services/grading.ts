import { prisma } from "@/lib/prisma";
import { applyAssignmentToQuestions, parseStudentAssignment } from "@/lib/student-assignment";
import { gradingSummarySelect, isAutoGradingPending, publishedGrade } from "./grading-queue";
import { calculateScore, type ScoredAnswer, type ScoredQuestion } from "./score-calculation";

type ReadableAttempt = {
  assignedQuestions: unknown;
  answers: ScoredAnswer[];
  gradingJob?: Parameters<typeof publishedGrade>[0];
};

export function readAttemptGrade(student: ReadableAttempt, questions: ScoredQuestion[]) {
  const gradingStatus = student.gradingJob?.status ?? "completed";
  if (isAutoGradingPending(student.gradingJob)) {
    return { gradingStatus, finalScore: null, pendingManualCount: 0, earnedPoints: null, totalPoints: null, correctCount: null, totalQuestions: null };
  }
  const persisted = publishedGrade(student.gradingJob);
  if (persisted) return { gradingStatus, ...persisted };
  const assigned = applyAssignmentToQuestions(questions, parseStudentAssignment(student.assignedQuestions));
  return { gradingStatus, ...calculateScore(assigned, student.answers), totalQuestions: assigned.length };
}

export async function readStudentGradingSummaries(examId: string) {
  const students = await prisma.student.findMany({
    where: { examId },
    select: {
      id: true,
      name: true,
      nisn: true,
      status: true,
      violationCount: true,
      submittedAt: true,
      assignedQuestions: true,
      gradingJob: { select: gradingSummarySelect },
    },
  });

  const fallbackIds = students
    .filter(student => !isAutoGradingPending(student.gradingJob) && !publishedGrade(student.gradingJob))
    .map(student => student.id);

  const [questions, fallbackAnswers] = fallbackIds.length > 0
    ? await Promise.all([
        prisma.question.findMany({
          where: { examId },
          select: { id: true, points: true, type: true, correctAnswer: true, options: true },
        }),
        prisma.answer.findMany({
          where: { studentId: { in: fallbackIds } },
          select: { studentId: true, questionId: true, selectedOption: true, isCorrect: true },
        }),
      ])
    : [[], []];

  const answersByStudent = new Map<string, ScoredAnswer[]>();
  for (const answer of fallbackAnswers) {
    const group = answersByStudent.get(answer.studentId) ?? [];
    group.push(answer);
    answersByStudent.set(answer.studentId, group);
  }

  return students.map(student => ({
    studentId: student.id, name: student.name, nisn: student.nisn, status: student.status,
    violationCount: student.violationCount, submittedAt: student.submittedAt,
    ...readAttemptGrade(
      {
        assignedQuestions: student.assignedQuestions,
        gradingJob: student.gradingJob,
        answers: answersByStudent.get(student.id) ?? [],
      },
      questions
    ),
  }));
}

export async function getExamResults(examId: string) {
  const [exam, studentSummaries] = await Promise.all([
    prisma.exam.findUnique({ where: { id: examId }, include: { _count: { select: { questions: true } } } }),
    readStudentGradingSummaries(examId),
  ]);
  if (!exam) throw new Error("Ujian tidak ditemukan");

  const scores = studentSummaries.flatMap(s => s.status === "submitted" && s.pendingManualCount === 0 && s.finalScore != null ? [s.finalScore] : []);
  return {
    exam: {
      id: exam.id, teacherId: exam.teacherId, title: exam.title, accessCode: exam.accessCode,
      durationMinutes: exam.durationMinutes, status: exam.status, totalQuestions: exam._count.questions,
    },
    statistics: {
      totalStudents: studentSummaries.length,
      submittedStudents: studentSummaries.filter(s => s.status === "submitted").length,
      averageScore: scores.length > 0 ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : 0,
      minScore: scores.length > 0 ? Math.min(...scores) : 0,
      maxScore: scores.length > 0 ? Math.max(...scores) : 0,
    },
    students: studentSummaries,
  };
}
