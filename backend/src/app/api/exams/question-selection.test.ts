import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.STUDENT_SESSION_SECRET = "test-student-secret";
process.env.REDIS_URL = "";

const teacher = { id: "teacher-test", email: "teacher@example.invalid", fullName: "Guru Simulasi", role: "TEACHER" as const, isActive: true };
const options = ["A", "B", "C", "D"].map(label => ({ id: `opt-${label}`, label, text: label }));
const candidates = Array.from({ length: 15 }, (_, index) => ({
  id: `q${index + 1}`, questionText: `Soal ${index + 1}`, type: "multi_select",
  points: 10, options, correctAnswers: ["opt-A", "opt-B"], correctAnswer: "opt-A,opt-B",
}));
const settings = (mode: "random_once" | "random_per_student") => ({
  question_selection: { mode, count: 5 }, randomize_choices: true,
});
const exam = { id: "exam-test", title: "Simulasi Wawasan", status: "draft", revision: 1, settings: settings("random_per_student"), _count: { questions: 15, students: 0 } };
let snapshotSize = 0;
let updates = 0;
const tx = {
  exam: {
    findUnique: async () => exam,
    create: async () => exam,
    update: async () => exam,
    updateMany: async () => ({ count: 1 }),
  },
  question: {
    createMany: async ({ data }: { data: unknown[] }) => { snapshotSize = data.length; },
    deleteMany: async () => { snapshotSize = 0; },
    count: async () => 15,
  },
  questionBank: { findUnique: async () => ({ id: "bank-test", revision: 1, title: "Bank Simulasi", questions: candidates }) },
};
(globalThis as unknown as { prisma: unknown }).prisma = {
  teacher: { findUnique: async () => teacher },
  exam: {
    findUnique: async ({ where }: { where: { accessCode?: string } }) => where.accessCode ? null : exam,
    count: async () => 0,
    findMany: async ({ where }: { where: { status: string } }) => where.status === "draft" ? [exam] : [],
  },
  student: { count: async () => 0, update: async () => { updates++; } },
  answer: { count: async () => 0 },
  question: { findMany: async () => candidates },
  $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
};

const dependencies = Promise.all([import("./route"), import("./[id]/route"), import("@/app/api/dashboard/overview/route"), import("@/lib/auth")]);
async function request(path: string, method = "GET", body?: unknown) {
  const [, , , { generateAccessToken }] = await dependencies;
  const token = generateAccessToken({ teacherId: teacher.id, email: teacher.email, fullName: teacher.fullName, role: teacher.role });
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("overview and participant assignment agree that five of fifteen questions count", async () => {
  const [, , { GET }] = await dependencies;
  const { ensureStudentAssignment, applyAssignmentToQuestions } = await import("@/lib/student-assignment");
  const { calculateScore } = await import("@/services/score-calculation");
  const response = await GET(await request("/api/dashboard/overview"));
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.upcomingExams[0].questionCount, 5);
  assert.equal(data.upcomingExams[0]._count.questions, 15);
  assert.equal(data.upcomingExams[0].settings, undefined);

  const participant = { id: "student-test", nisn: "1234567890", assignedQuestions: null, exam };
  const assignment = await ensureStudentAssignment(participant);
  const delivered = applyAssignmentToQuestions(candidates, assignment);
  assert.equal(delivered.length, 5);
  assert.equal(new Set(delivered.map(question => question.id)).size, 5);
  const answers = delivered.map(question => ({ questionId: question.id, selectedOption: "A,B", isCorrect: null }));
  assert.equal(calculateScore(delivered, answers).finalScore, 100);
  assert.equal(calculateScore(delivered, answers).totalPoints, 50);
  assert.deepEqual(await ensureStudentAssignment({ ...participant, assignedQuestions: assignment }), assignment);
  assert.equal(updates, 1);
});

test("creating and editing a fixed random package rejects a stale selection and accepts five questions", async () => {
  const [{ POST }, { PUT }] = await dependencies;
  const params = { params: Promise.resolve({ id: exam.id }) };
  const body = (size: number) => ({
    title: exam.title, durationMinutes: 30, bankId: "bank-test", bankRevision: 1,
    questionIds: candidates.slice(0, size).map(question => question.id),
    settings: settings("random_once"),
  });
  for (const size of [10, 5]) {
    const response = await POST(await request("/api/exams", "POST", body(size)));
    assert.equal(response.status, size === 5 ? 201 : 400, await response.text());
    const updated = await PUT(await request("/api/exams/exam-test", "PUT", body(size)), params);
    assert.equal(updated.status, size === 5 ? 200 : 400, await updated.text());
  }
  assert.equal(snapshotSize, 5);
});
