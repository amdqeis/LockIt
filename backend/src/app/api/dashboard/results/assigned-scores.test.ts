import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";

const enabled = process.env.EDUQUAS_TEMP_DB_TEST === "1" &&
  process.env.DATABASE_URL?.startsWith("postgresql://key@127.0.0.1:15437/");

test("scores use the five assigned questions across submission, review and exports", { skip: !enabled }, async (t) => {
  process.env.JWT_ACCESS_SECRET = "temporary-test-access";
  process.env.JWT_REFRESH_SECRET = "temporary-test-refresh";
  process.env.STUDENT_SESSION_SECRET = "temporary-test-student";
  const { prisma } = await import("@/lib/prisma");
  t.after(() => prisma.$disconnect());
  const auth = await import("@/lib/auth");
  const exams = await import("@/app/api/exams/route");
  const session = await import("@/app/api/exam-session/route");
  const answer = await import("@/app/api/exam-session/answer/route");
  const submit = await import("@/app/api/exam-session/submit/route");
  const history = await import("@/app/api/student-history/route");
  const monitoring = await import("@/app/api/exams/[id]/students/route");
  const examCsv = await import("@/app/api/exams/[id]/export/csv/route");
  const examXlsx = await import("@/app/api/exams/[id]/export/xlsx/route");
  const studentResults = await import("@/app/api/exams/[id]/results/[sid]/route");
  const results = await import("./route");
  const groups = await import("./groups/route");
  const { buildStudentReview } = await import("@/services/student-review");

  const suffix = randomUUID();
  const teacher = await prisma.teacher.create({
    data: { fullName: "Guru Uji", email: `${suffix}@example.invalid`, passwordHash: "test-only" },
  });
  const grade = await prisma.gradeLevel.create({ data: { name: "X", normalizedName: suffix } });
  const subject = await prisma.subject.create({
    data: { name: "Matematika", normalizedName: "matematika", gradeLevelId: grade.id },
  });
  const bank = await prisma.questionBank.create({
    data: {
      title: "Sepuluh Soal", subject: subject.name, subjectId: subject.id, createdBy: teacher.id, updatedBy: teacher.id,
      questions: { create: Array.from({ length: 10 }, (_, i) => ({
        orderIndex: i + 1, questionText: `Soal ${i + 1}`, type: "single_choice",
        options: [{ id: "AA", label: "AA", text: "Benar" }, { id: "BB", label: "BB", text: "Salah" }],
        correctAnswer: "AA", points: 10,
      })) },
    },
  });
  const teacherHeaders = { Authorization: `Bearer ${auth.generateAccessToken({ teacherId: teacher.id, email: teacher.email, fullName: teacher.fullName, role: teacher.role, sessionVersion: teacher.sessionVersion })}` };
  const teacherRequest = (path: string) => new NextRequest(`http://localhost${path}`, { headers: teacherHeaders });
  async function data(response: Response, status = 200) {
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body.data;
  }
  async function scoreSheet(response: Response) {
    assert.equal(response.status, 200);
    const { default: ExcelJS } = await import("exceljs");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await response.arrayBuffer());
    const sheet = workbook.getWorksheet("Rekap Nilai");
    assert.ok(sheet);
    return sheet;
  }

  const created = await data(await exams.POST(new NextRequest("http://localhost/api/exams", {
    method: "POST",
    headers: { ...teacherHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Paket 5 dari 10", durationMinutes: 30, subjectId: subject.id, bankId: bank.id,
      bankRevision: bank.revision,
      settings: { question_selection: { mode: "random_per_student", count: 5 }, allow_answer_review: true },
    }),
  })), 201);
  const exam = await prisma.exam.update({ where: { id: created.id }, data: { status: "active" } });
  const pool = await prisma.question.findMany({ where: { examId: exam.id } });
  assert.equal(pool.length, 10);
  const params = { params: Promise.resolve({ id: exam.id }) };

  async function addStudent(name: string, nisn: string) {
    const id = randomUUID();
    const token = auth.generateStudentSessionToken({ studentId: id, examId: exam.id, nisn });
    await prisma.student.create({
      data: { id, examId: exam.id, name, nisn, status: "active", sessionTokenHash: auth.hashStudentToken(token) },
    });
    const request = (path: string, method = "GET", body?: unknown) => new NextRequest(`http://localhost${path}`, {
      method, headers: { "x-student-session": token, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { id, request };
  }

  const student = await addStudent("Peserta Paket", "1000000001");
  const full = await data(await session.GET(student.request("/api/exam-session")));
  const questionIds: string[] = full.questions.map((question: { id: string }) => question.id);

  await t.test("assignment persists across chunks and rejects answers outside the package", async () => {
    assert.equal(full.totalQuestions, 5);
    assert.equal(new Set(questionIds).size, 5);
    const first = await data(await session.GET(student.request("/api/exam-session?chunk=1")));
    const second = await data(await session.GET(student.request("/api/exam-session?chunk=2")));
    assert.deepEqual([...first.questions, ...second.questions], full.questions);
    assert.ok(full.questions.every((question: object) => !("correctAnswer" in question)));
    const unassigned = pool.find(question => !questionIds.includes(question.id))!;
    const rejected = await answer.POST(student.request("/api/exam-session/answer", "POST", { questionId: unassigned.id, selectedOption: "AA" }));
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.code, "QUESTION_NOT_ASSIGNED");
  });

  for (const questionId of questionIds) {
    const saved = await answer.POST(student.request("/api/exam-session/answer", "POST", { questionId, selectedOption: "AA" }));
    assert.ok(saved.ok, await saved.text());
  }
  const submitted = await data(await submit.POST(student.request("/api/exam-session/submit", "POST")));

  await t.test("submission, monitoring, review and exam CSV agree on 50 out of 50", async () => {
    assert.equal(submitted.score, 100);
    const monitored = await data(await monitoring.GET(teacherRequest("/students"), params));
    const [row] = monitored.students;
    assert.deepEqual([row.score, row.totalQuestions, row.earnedPoints, row.totalPoints], [100, 5, 50, 50]);
    const record = await prisma.student.findUniqueOrThrow({ where: { id: student.id } });
    const review = await buildStudentReview({ ...record, exam });
    assert.equal(review.summary?.score, 100);
    assert.deepEqual(review.questions.map(question => question.id), questionIds);
    const csv = await examCsv.GET(teacherRequest("/export/csv"), params);
    assert.equal(csv.status, 200);
    assert.match(await csv.text(), /"Peserta Paket","1000000001",100,/);
    const sheet = await scoreSheet(await examXlsx.GET(teacherRequest("/export/xlsx"), params));
    assert.equal(sheet.getCell("D8").value, 100);
  });

  await t.test("dashboard list and matrix, flat and grouped CSV all report 100", async () => {
    const url = `/api/dashboard/results?examId=${exam.id}`;
    const list = await data(await results.GET(teacherRequest(url)));
    assert.equal(list.attempts[0].student.finalScore, 100);
    assert.equal(list.attempts[0].student.totalPoints, 50);
    const matrix = await data(await results.GET(teacherRequest(`${url}&mode=matrix`)));
    assert.equal(matrix.students[0].scores[exam.id].finalScore, 100);
    for (const options of ["", "&csvLayout=grouped", "&mode=matrix"]) {
      const csv = await results.GET(teacherRequest(`${url}&format=csv${options}`));
      assert.equal(csv.status, 200);
      assert.match(await csv.text(), options === "&mode=matrix" ? /"Peserta Paket","1000000001","100"/ : /"100","Final"/);
    }
  });

  await t.test("group averages and browser history use the persisted assignment", async () => {
    const groupData = await data(await groups.GET(teacherRequest(`/api/dashboard/results/groups?gradeLevelId=${grade.id}`)));
    assert.equal(groupData.groups[0].averageScore, 100);
    assert.equal(groupData.groups[0].subjects[0].exams[0].averageScore, 100);
    const link = await history.POST(student.request("/api/student-history", "POST"));
    const cookie = link.cookies.get("studentBrowser");
    assert.ok(cookie);
    const historyData = await data(await history.GET(new NextRequest("http://localhost/api/student-history", {
      headers: { Cookie: `studentBrowser=${cookie.value}` },
    })));
    assert.equal(historyData.items[0].score, 100);
  });

  await t.test("weighted pending manual work and blank questions keep the correct denominator", async () => {
    const manual = pool.find(question => !questionIds.includes(question.id))!;
    await prisma.question.update({ where: { id: manual.id }, data: { type: "short_answer", points: 30 } });
    const second = await addStudent("Peserta Bobot", "1000000002");
    const [correct, blank, outside] = questionIds;
    await prisma.student.update({
      where: { id: second.id },
      data: { assignedQuestions: { questionIds: [correct, blank, manual.id] } },
    });
    for (const [id, selectedOption] of [[correct, "AA"], [manual.id, "Jawaban manual"]]) {
      const saved = await answer.POST(second.request("/api/exam-session/answer", "POST", { questionId: id, selectedOption }));
      assert.ok(saved.ok, await saved.text());
    }
    // Existing data can include an answer outside the saved assignment.
    await prisma.answer.create({ data: { studentId: second.id, questionId: outside, selectedOption: "AA", isCorrect: true } });
    const submitted = await data(await submit.POST(second.request("/api/exam-session/submit", "POST")));
    assert.deepEqual([submitted.score, submitted.pendingManualCount], [20, 1]);
    const url = `/api/dashboard/results?examId=${exam.id}`;
    const csv = await results.GET(teacherRequest(`${url}&format=csv`));
    assert.match(await csv.text(), /"Peserta Bobot"[^\r\n]*,"","Menunggu penilaian",/);
    const pendingSheet = await scoreSheet(await examXlsx.GET(teacherRequest("/export/xlsx"), params));
    const pendingRow = [pendingSheet.getRow(8), pendingSheet.getRow(9)].find(row => row.getCell(2).value === "Peserta Bobot");
    assert.ok(pendingRow);
    assert.equal(pendingRow.getCell(4).value, null);
    assert.equal(pendingRow.getCell(6).value, "Menunggu penilaian");
    assert.equal(pendingSheet.getCell("F4").value, 100);
    const detailParams = { params: Promise.resolve({ id: exam.id, sid: second.id }) };
    const graded = await data(await studentResults.PATCH(new NextRequest("http://localhost/student-results", {
      method: "PATCH", headers: { ...teacherHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ questionId: manual.id, isCorrect: true }),
    }), detailParams));
    assert.deepEqual([graded.summary.earnedPoints, graded.summary.totalPoints, graded.summary.finalScore], [40, 50, 80]);
    const final = await results.GET(teacherRequest(`${url}&format=csv&csvLayout=grouped`));
    assert.match(await final.text(), /"Peserta Bobot"[^\r\n]*,"80","Final",/);
    const finalSheet = await scoreSheet(await examXlsx.GET(teacherRequest("/export/xlsx"), params));
    assert.equal(finalSheet.getCell("F4").value, 90);
  });
});
