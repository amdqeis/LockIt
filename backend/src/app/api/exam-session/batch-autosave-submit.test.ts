import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.STUDENT_SESSION_SECRET = "test-student-secret";

type StoredStudent = {
  id: string;
  examId: string;
  name: string;
  nisn: string;
  sessionTokenHash: string;
  status: string;
  isLocked: boolean;
  recoveryRequired: boolean;
  violationCount: number;
  violationCycleCount: number;
  assignedQuestions: unknown;
  browserIdentityId: string | null;
  submittedAt: Date | null;
};

type StoredExam = {
  id: string;
  title: string;
  description: string | null;
  durationMinutes: number;
  status: string;
  revision: number;
  startTime: Date | null;
  endTime: Date | null;
  settings: Record<string, unknown>;
  violationPolicy: Record<string, unknown>;
};

type StoredQuestion = {
  id: string;
  examId: string;
  orderIndex: number;
  type: string;
  questionText: string;
  content: unknown;
  imageUrl: string | null;
  imageAlt: string | null;
  hint: string | null;
  hintContent: unknown;
  options: unknown;
  points: number;
};

type StoredAnswer = {
  id: string;
  studentId: string;
  questionId: string;
  selectedOption: string | null;
  editId: string | null;
  answeredAt: Date | null;
  updatedAt: Date;
};

type StoredGradingJob = {
  studentId: string;
  status: string;
  finalScore: number | null;
  pendingManualCount: number | null;
};

const examId = randomUUID();
const q1 = randomUUID();
const q2 = randomUUID();
const q3 = randomUUID();
const qUnassigned = randomUUID();

const state = {
  nowMs: Date.now(),
  lockQueue: Promise.resolve(),
  beforeAnswerLockHook: null as null | (() => Promise<void>),
  beforeSubmitLockHook: null as null | (() => Promise<void>),
  assignmentWrites: 0,
  exams: new Map<string, StoredExam>(),
  questions: new Map<string, StoredQuestion>(),
  students: new Map<string, StoredStudent>(),
  answers: new Map<string, StoredAnswer>(),
  gradingJobs: new Map<string, StoredGradingJob>(),
  browsers: new Map<string, { id: string; tokenHash: string; expiresAt: Date }>(),
  leases: new Map<string, { nisn: string; ownerBrowserId: string; studentId: string }>(),
};

function answerKey(studentId: string, questionId: string) {
  return `${studentId}:${questionId}`;
}

function cloneState() {
  return {
    assignmentWrites: state.assignmentWrites,
    answers: new Map([...state.answers].map(([k, v]) => [k, { ...v }])),
    students: new Map([...state.students].map(([k, v]) => [k, { ...v }])),
    gradingJobs: new Map([...state.gradingJobs].map(([k, v]) => [k, { ...v }])),
  };
}

function restoreState(snapshot: ReturnType<typeof cloneState>) {
  state.assignmentWrites = snapshot.assignmentWrites;
  state.answers = snapshot.answers;
  state.students = snapshot.students;
  state.gradingJobs = snapshot.gradingJobs;
}

let txDepth = 0;

function makeClient() {
  const client: any = {
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      assert.match(strings.join("?"), /INSERT INTO answers/);
      const [studentId, updatedAt, payload] = values as [string, Date, string];
      const rows = JSON.parse(payload) as Array<{
        id: string; question_id: string; selected_option: string | null; edit_id: string; answered_at: string | null;
      }>;
      for (const row of rows) {
        const key = answerKey(studentId, row.question_id);
        const current = state.answers.get(key);
        state.answers.set(key, {
          id: current?.id ?? row.id,
          studentId,
          questionId: row.question_id,
          selectedOption: row.selected_option,
          editId: row.edit_id,
          answeredAt: current ? current.answeredAt : row.answered_at ? new Date(row.answered_at) : null,
          updatedAt,
        });
      }
      return rows.length;
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("WITH locked AS MATERIALIZED") || sql.includes("WITH collected AS")) {
        const [studentId, sExamId, nisn, tokenHash, browserHash] = values as string[];
        if (state.beforeSubmitLockHook) {
          const hook = state.beforeSubmitLockHook;
          state.beforeSubmitLockHook = null;
          await hook();
        }
        const student = state.students.get(studentId);
        const exam = student ? state.exams.get(student.examId) : undefined;
        const browser = student?.browserIdentityId ? state.browsers.get(student.browserIdentityId) : undefined;
        const lease = student ? state.leases.get(student.nisn) : undefined;
        const now = new Date(state.nowMs);
        if (
          !student ||
          !exam ||
          !browser ||
          !lease ||
          student.examId !== sExamId ||
          student.nisn !== nisn ||
          student.sessionTokenHash !== tokenHash ||
          !["active", "disconnected"].includes(student.status) ||
          student.isLocked ||
          student.recoveryRequired ||
          exam.status !== "active" ||
          (exam.endTime && exam.endTime <= now) ||
          browser.tokenHash !== browserHash ||
          browser.expiresAt <= now ||
          lease.ownerBrowserId !== browser.id ||
          lease.studentId !== student.id
        ) {
          return [];
        }
        student.status = "submitted";
        student.submittedAt = now;
        if (!state.gradingJobs.has(student.id)) {
          state.gradingJobs.set(student.id, {
            studentId: student.id,
            status: "queued",
            finalScore: null,
            pendingManualCount: null,
          });
        }
        return [
          {
            id: student.id,
            name: student.name,
            examId: exam.id,
            title: exam.title,
            settings: exam.settings,
            submittedAt: now,
          },
        ];
      }
      if (sql.includes("FOR UPDATE")) {
        return [{ id: values[0] }];
      }
      if (sql.includes("clock_timestamp()")) {
        if (sql.includes('"savedAt"')) return [{ savedAt: new Date(state.nowMs) }];
        return [{ submittedAt: new Date(state.nowMs) }];
      }
      return [];
    },
    browserIdentity: {
      findUnique: async ({ where }: any) => {
        if (where.id) return state.browsers.get(where.id) ?? null;
        if (where.tokenHash) {
          return [...state.browsers.values()].find((b) => b.tokenHash === where.tokenHash) ?? null;
        }
        return null;
      },
    },
    studentBrowserLease: {
      findUnique: async ({ where }: any) => state.leases.get(where.nisn) ?? null,
      upsert: async ({ where, create }: any) => {
        const existing = state.leases.get(where.nisn);
        if (existing) return existing;
        const next = { nisn: create.nisn, ownerBrowserId: create.ownerBrowserId, studentId: create.studentId };
        state.leases.set(where.nisn, next);
        return next;
      },
      update: async ({ where, data }: any) => {
        const existing = state.leases.get(where.nisn)!;
        const next = { ...existing, ...data };
        state.leases.set(where.nisn, next);
        return next;
      },
    },
    question: {
      findMany: async ({ where }: any) => {
        const rows = [...state.questions.values()].filter((q) => {
          if (where?.examId && q.examId !== where.examId) return false;
          if (where?.id?.in && !where.id.in.includes(q.id)) return false;
          return true;
        });
        return rows.sort((a, b) => a.orderIndex - b.orderIndex);
      },
      findUnique: async ({ where }: any) => state.questions.get(where.id) ?? null,
    },
    student: {
      findFirst: async ({ where, include }: any) => {
        const found = [...state.students.values()].find(
          (s) => s.id === where.id && (!where.sessionTokenHash || s.sessionTokenHash === where.sessionTokenHash),
        );
        if (!found) return null;
        return include?.exam ? { ...found, exam: state.exams.get(found.examId)! } : { ...found };
      },
      findUnique: async ({ where, include, select }: any) => {
        const found = state.students.get(where.id);
        if (!found) return null;
        return {
          ...found,
          ...(include?.exam || select?.exam ? { exam: state.exams.get(found.examId)! } : {}),
          ...(include?.gradingJob || select?.gradingJob ? { gradingJob: state.gradingJobs.get(found.id) ?? null } : {}),
        };
      },
      update: async ({ where, data }: any) => {
        const existing = state.students.get(where.id)!;
        if ("assignedQuestions" in data) state.assignmentWrites += 1;
        const updated = { ...existing, ...data };
        state.students.set(where.id, updated);
        return updated;
      },
      updateMany: async ({ where, data }: any) => {
        const existing = state.students.get(where.id);
        if (!existing) return { count: 0 };
        state.students.set(where.id, { ...existing, ...data });
        return { count: 1 };
      },
    },
    answer: {
      findMany: async ({ where }: any) => {
        return [...state.answers.values()]
          .filter((a) => {
            if (where?.studentId && a.studentId !== where.studentId) return false;
            if (where?.questionId?.in && !where.questionId.in.includes(a.questionId)) return false;
            return true;
          })
          .map((a) => ({ ...a }));
      },
      findUnique: async ({ where }: any) => {
        const row = state.answers.get(answerKey(where.studentId_questionId.studentId, where.studentId_questionId.questionId));
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: any) => {
        const found = [...state.answers.values()].find(
          (a) => a.studentId === where.studentId && (where.editId?.not === null ? a.editId !== null : true),
        );
        return found ? { ...found } : null;
      },
      upsert: async ({ where, update, create }: any) => {
        const key = answerKey(where.studentId_questionId.studentId, where.studentId_questionId.questionId);
        const existing = state.answers.get(key);
        if (existing) {
          const next: StoredAnswer = {
            ...existing,
            selectedOption: update.selectedOption !== undefined ? update.selectedOption : existing.selectedOption,
            editId: update.editId !== undefined ? update.editId : existing.editId,
            updatedAt: update.updatedAt ?? new Date(state.nowMs),
          };
          state.answers.set(key, next);
          return { ...next };
        }
        const created: StoredAnswer = {
          id: randomUUID(),
          studentId: create.studentId,
          questionId: create.questionId,
          selectedOption: create.selectedOption ?? null,
          editId: create.editId ?? null,
          answeredAt: create.answeredAt ?? null,
          updatedAt: create.updatedAt ?? new Date(state.nowMs),
        };
        state.answers.set(key, created);
        return { ...created };
      },
      count: async ({ where }: any) => {
        return [...state.answers.values()].filter(
          (a) => a.studentId === where.studentId && a.selectedOption !== null && a.selectedOption !== "",
        ).length;
      },
    },
    gradingJob: {
      upsert: async ({ where, create }: any) => {
        const existing = state.gradingJobs.get(where.studentId);
        if (existing) return { ...existing };
        const created: StoredGradingJob = {
          studentId: create.studentId,
          status: "queued",
          finalScore: null,
          pendingManualCount: null,
        };
        state.gradingJobs.set(where.studentId, created);
        return { ...created };
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      const execute = async () => {
        if (txDepth === 0 && state.beforeAnswerLockHook) {
          const hook = state.beforeAnswerLockHook;
          state.beforeAnswerLockHook = null;
          await hook();
        }
        if (txDepth === 0 && state.beforeSubmitLockHook) {
          const hook = state.beforeSubmitLockHook;
          state.beforeSubmitLockHook = null;
          await hook();
        }
        const snapshot = cloneState();
        txDepth += 1;
        try {
          return await fn(client);
        } catch (err) {
          restoreState(snapshot);
          throw err;
        } finally {
          txDepth -= 1;
        }
      };

      const prev = state.lockQueue;
      let release!: () => void;
      state.lockQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await execute();
      } finally {
        release();
      }
    },
  };
  return client;
}

(globalThis as unknown as { prisma: unknown }).prisma = makeClient();

const depsPromise = Promise.all([
  import("./route"),
  import("./answer/route"),
  import("./submit/route"),
  import("@/lib/auth"),
  import("@/lib/browser-identity"),
  import("@/lib/student-assignment"),
]);

async function seedFixture(overrides?: Partial<StoredStudent> & { endTime?: Date | null; examStatus?: string }) {
  const [, , , auth, browserIdentity] = await depsPromise;
  state.nowMs = Date.now();
  state.beforeAnswerLockHook = null;
  state.beforeSubmitLockHook = null;
  state.assignmentWrites = 0;
  state.exams.clear();
  state.questions.clear();
  state.students.clear();
  state.answers.clear();
  state.gradingJobs.clear();
  state.browsers.clear();
  state.leases.clear();

  state.exams.set(examId, {
    id: examId,
    title: "Ujian Regresi",
    description: null,
    durationMinutes: 60,
    status: overrides?.examStatus ?? "active",
    revision: 1,
    startTime: new Date(state.nowMs - 60_000),
    endTime: overrides?.endTime !== undefined ? overrides.endTime : new Date(state.nowMs + 600_000),
    settings: { question_selection: { mode: "random_per_student", count: 3 } },
    violationPolicy: {},
  });

  state.questions.set(q1, {
    id: q1,
    examId,
    orderIndex: 1,
    type: "single_choice",
    questionText: "Soal 1",
    content: null,
    imageUrl: null,
    imageAlt: null,
    hint: null,
    hintContent: null,
    options: [
      { id: "opt-1", label: "A", text: "Satu", isCorrect: true, "@_correct": "true" },
      { id: "opt-2", label: "B", text: "Dua", isCorrect: false },
    ],
    points: 10,
  });
  state.questions.set(q2, {
    id: q2,
    examId,
    orderIndex: 2,
    type: "multi_select",
    questionText: "Soal 2",
    content: null,
    imageUrl: null,
    imageAlt: null,
    hint: null,
    hintContent: null,
    options: [
      { id: "opt-a", label: "A", text: "Alpha", correct: true },
      { id: "opt-b", label: "BB", text: "Beta" },
    ],
    points: 10,
  });
  state.questions.set(q3, {
    id: q3,
    examId,
    orderIndex: 3,
    type: "short_answer",
    questionText: "Soal 3",
    content: null,
    imageUrl: null,
    imageAlt: null,
    hint: null,
    hintContent: null,
    options: [],
    points: 10,
  });
  state.questions.set(qUnassigned, {
    id: qUnassigned,
    examId,
    orderIndex: 4,
    type: "single_choice",
    questionText: "Soal Luar Paket",
    content: null,
    imageUrl: null,
    imageAlt: null,
    hint: null,
    hintContent: null,
    options: [{ id: "A", label: "A", text: "Ya" }],
    points: 10,
  });

  const studentId = randomUUID();
  const nisn = "1234567890";
  const browserId = randomUUID();
  const browserToken = randomBytes(24).toString("base64url");
  const sessionToken = auth.generateStudentSessionToken({ studentId, examId, nisn });

  state.browsers.set(browserId, {
    id: browserId,
    tokenHash: browserIdentity.hashBrowserToken(browserToken),
    expiresAt: new Date(state.nowMs + 86_400_000),
  });
  state.students.set(studentId, {
    id: studentId,
    examId,
    name: "Peserta Regresi",
    nisn,
    sessionTokenHash: auth.hashStudentToken(sessionToken),
    status: "active",
    isLocked: false,
    recoveryRequired: false,
    violationCount: 0,
    violationCycleCount: 0,
    assignedQuestions: { questionIds: [q1, q2, q3] },
    browserIdentityId: browserId,
    submittedAt: null,
    ...overrides,
  });
  state.leases.set(nisn, {
    nisn,
    ownerBrowserId: browserId,
    studentId,
  });

  const makeReq = (path: string, method = "POST", body?: unknown) =>
    new NextRequest(`http://localhost${path}`, {
      method,
      headers: {
        Cookie: `studentSession=${sessionToken}; studentBrowser=${browserToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  return { studentId, nisn, browserId, sessionToken, browserToken, makeReq };
}

test("batch autosave persists editId, echoes identical replay, rejects stale 409 without overwriting, and session GET exposes editId & option allowlist", async () => {
  const [{ GET: sessionGet }, { POST: answerPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  const initialSession = await sessionGet(makeReq("/api/exam-session", "GET"));
  assert.equal(initialSession.status, 200);
  const initialJson = await initialSession.json();
  assert.equal(initialJson.data.questions[0].options[0].isCorrect, undefined);
  assert.equal(initialJson.data.questions[0].options[0]["@_correct"], undefined);
  assert.equal(initialJson.data.questions[1].options[0].correct, undefined);

  const firstRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [
        { questionId: q1, selectedOption: "A", baseEditId: null, editId: "e1" },
        { questionId: q2, selectedOption: "bb,a", baseEditId: null, editId: "e2" },
      ],
    }),
  );
  const firstBody = await firstRes.json();
  assert.equal(firstRes.status, 200, JSON.stringify(firstBody));
  assert.deepEqual(
    firstBody.data.answers.map((a: any) => ({ questionId: a.questionId, selectedOption: a.selectedOption, editId: a.editId })),
    [
      { questionId: q1, selectedOption: "A", editId: "e1" },
      { questionId: q2, selectedOption: "A,BB", editId: "e2" },
    ],
  );

  // Identical replay (lost ack) returns canonical rows with 200
  const replayRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [
        { questionId: q1, selectedOption: "A", baseEditId: null, editId: "e1" },
        { questionId: q2, selectedOption: "BB,A", baseEditId: null, editId: "e2" },
      ],
    }),
  );
  assert.equal(replayRes.status, 200);

  // Reused editId with mismatched value fails 409 without overwriting
  const mismatchRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [{ questionId: q1, selectedOption: "B", baseEditId: null, editId: "e1" }],
    }),
  );
  assert.equal(mismatchRes.status, 409);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "A");

  // Stale revision in batch rolls back entire batch (never overwrites q3 either)
  const staleRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [
        { questionId: q3, selectedOption: "Draft baru", baseEditId: null, editId: "e3" },
        { questionId: q1, selectedOption: "B", baseEditId: null, editId: "e1-stale" },
      ],
    }),
  );
  assert.equal(staleRes.status, 409);
  const staleBody = await staleRes.json();
  assert.equal(staleBody.error.details.reload, true);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "A");
  assert.equal(state.answers.get(answerKey(studentId, q3)), undefined);

  // Session GET returns editId for persisted answers
  const sessionRes = await sessionGet(makeReq("/api/exam-session", "GET"));
  assert.equal(sessionRes.status, 200);
  const sessionBody = await sessionRes.json();
  const byQ = new Map(sessionBody.data.answers.map((a: any) => [a.questionId, a]));
  assert.equal((byQ.get(q1) as any).editId, "e1");
  assert.equal((byQ.get(q2) as any).editId, "e2");

  // Legacy single over versioned answer returns 409 reload and never overwrites
  const legacyOverVersioned = await answerPost(
    makeReq("/api/exam-session/answer", "POST", { questionId: q1, selectedOption: "B" }),
  );
  assert.equal(legacyOverVersioned.status, 409);
  assert.equal((await legacyOverVersioned.json()).error.details.reload, true);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "A");
});

test("legacy single works on unversioned student and batch enforces max 50 & assignment", async () => {
  const [, { POST: answerPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  const legacyOk = await answerPost(
    makeReq("/api/exam-session/answer", "POST", { questionId: q1, selectedOption: "B" }),
  );
  assert.equal(legacyOk.status, 200);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.editId, null);

  // Upgrade unversioned row via batch (baseEditId: null)
  const upgradeRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [{ questionId: q1, selectedOption: "A", baseEditId: null, editId: "e1" }],
    }),
  );
  assert.equal(upgradeRes.status, 200);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.editId, "e1");

  // > 50 edits rejected
  const overMax = Array.from({ length: 51 }, (_, i) => ({
    questionId: q1,
    selectedOption: "A",
    baseEditId: i === 0 ? "e1" : `x-${i - 1}`,
    editId: `x-${i}`,
  }));
  const overRes = await answerPost(makeReq("/api/exam-session/answer", "POST", { edits: overMax }));
  assert.equal(overRes.status, 400);

  // Unassigned question rejected
  const unassignedRes = await answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [{ questionId: qUnassigned, selectedOption: "A", baseEditId: null, editId: "eu" }],
    }),
  );
  assert.equal(unassignedRes.status, 400);
});

test("concurrent batch writes serialize per student so stale racing request fails 409", async () => {
  const [, { POST: answerPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    state.beforeAnswerLockHook = async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
    };
  });

  const p1 = answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [{ questionId: q1, selectedOption: "A", baseEditId: null, editId: "e1" }],
    }),
  );
  await firstEntered;

  const p2 = answerPost(
    makeReq("/api/exam-session/answer", "POST", {
      edits: [{ questionId: q1, selectedOption: "B", baseEditId: null, editId: "e2" }],
    }),
  );

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 409);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "A");
  assert.equal(state.answers.get(answerKey(studentId, q1))?.editId, "e1");
});

test("submit atomically persists final edits + submit + gradingJob, validates deadline after lock, recovery, lock, lease, and idempotency", async () => {
  const [, , { POST: submitPost }] = await depsPromise;
  const { studentId, nisn, makeReq } = await seedFixture();

  // Conflict on submit edits rolls back submission and gradingJob
  state.answers.set(answerKey(studentId, q1), {
    id: randomUUID(),
    studentId,
    questionId: q1,
    selectedOption: "A",
    editId: "server-e1",
    answeredAt: new Date(state.nowMs),
    updatedAt: new Date(state.nowMs),
  });

  const conflictSubmit = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [
        { questionId: q1, selectedOption: "B", baseEditId: null, editId: "stale-e2" },
        { questionId: q3, selectedOption: "Isi akhir", baseEditId: null, editId: "e3" },
      ],
    }),
  );
  assert.equal(conflictSubmit.status, 409);
  assert.equal(state.students.get(studentId)?.status, "active");
  assert.equal(state.gradingJobs.size, 0);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "A");
  assert.equal(state.answers.get(answerKey(studentId, q3)), undefined);

  // Recovery required blocks both fast empty submit and submit with edits
  state.students.get(studentId)!.recoveryRequired = true;
  assert.equal((await submitPost(makeReq("/api/exam-session/submit", "POST"))).status, 403);
  assert.equal(
    (await submitPost(
      makeReq("/api/exam-session/submit", "POST", {
        edits: [{ questionId: q3, selectedOption: "Isi", baseEditId: null, editId: "e3" }],
      }),
    )).status,
    403,
  );
  assert.equal(state.students.get(studentId)?.status, "active");
  state.students.get(studentId)!.recoveryRequired = false;

  // Deadline expiring before lock is enforced inside submit transaction
  state.beforeSubmitLockHook = async () => {
    state.nowMs = state.exams.get(examId)!.endTime!.getTime();
  };
  const expiredSubmit = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [{ questionId: q3, selectedOption: "Telat", baseEditId: null, editId: "e3" }],
    }),
  );
  assert.equal(expiredSubmit.status, 403);
  assert.equal((await expiredSubmit.json()).error.code, "EXAM_TIME_EXPIRED");
  assert.equal(state.students.get(studentId)?.status, "active");
  assert.equal(state.answers.get(answerKey(studentId, q3)), undefined);

  // Reset clock before deadline and verify lease check
  state.nowMs = Date.now();
  state.leases.set(nisn, { nisn, ownerBrowserId: "other-browser", studentId });
  assert.equal(
    (await submitPost(
      makeReq("/api/exam-session/submit", "POST", {
        edits: [{ questionId: q3, selectedOption: "Lease pindah", baseEditId: null, editId: "e3" }],
      }),
    )).status,
    409,
  );
  state.leases.set(nisn, { nisn, ownerBrowserId: state.students.get(studentId)!.browserIdentityId!, studentId });

  // Atomic submit with edits succeeds
  const okSubmit = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [
        { questionId: q1, selectedOption: "B", baseEditId: "server-e1", editId: "e1-next" },
        { questionId: q3, selectedOption: "Jawaban final", baseEditId: null, editId: "e3" },
      ],
    }),
  );
  assert.equal(okSubmit.status, 200);
  const receipt = (await okSubmit.json()).data;
  assert.equal(receipt.status, "submitted");
  assert.equal(receipt.gradingStatus, "queued");
  assert.equal(state.students.get(studentId)?.status, "submitted");
  assert.equal(state.gradingJobs.get(studentId)?.status, "queued");
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "B");
  assert.equal(state.answers.get(answerKey(studentId, q3))?.selectedOption, "Jawaban final");

  // Idempotent retry with identical replay succeeds; new unpersisted edit is rejected with 403
  const replaySubmit = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [{ questionId: q3, selectedOption: "Jawaban final", baseEditId: null, editId: "e3" }],
    }),
  );
  assert.equal(replaySubmit.status, 200);
  assert.equal((await replaySubmit.json()).data.submittedAt, receipt.submittedAt);

  const emptyRetry = await submitPost(makeReq("/api/exam-session/submit", "POST"));
  assert.equal(emptyRetry.status, 200);
  assert.equal((await emptyRetry.json()).data.submittedAt, receipt.submittedAt);

  const newAfterSubmit = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [{ questionId: q3, selectedOption: "Ubah setelah submit", baseEditId: "e3", editId: "e4" }],
    }),
  );
  assert.equal(newAfterSubmit.status, 403);
});

test("fast empty submit succeeds atomically when valid and is idempotent on retry", async () => {
  const [, , { POST: submitPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  const res1 = await submitPost(makeReq("/api/exam-session/submit", "POST"));
  assert.equal(res1.status, 200);
  const data1 = (await res1.json()).data;
  assert.equal(data1.status, "submitted");
  assert.equal(state.gradingJobs.get(studentId)?.status, "queued");

  const res2 = await submitPost(makeReq("/api/exam-session/submit", "POST"));
  assert.equal(res2.status, 200);
  assert.equal((await res2.json()).data.submittedAt, data1.submittedAt);
});

test("submit fails 400 on body read error without collecting saved answers and fast path checks post-lock deadline", async () => {
  const [, , { POST: submitPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  const brokenReq = makeReq("/api/exam-session/submit", "POST");
  brokenReq.text = async () => {
    throw new Error("aborted stream");
  };
  const brokenRes = await submitPost(brokenReq);
  assert.equal(brokenRes.status, 400);
  assert.equal(state.students.get(studentId)?.status, "active");
  assert.equal(state.gradingJobs.size, 0);

  // Fast path waits on participant lock, then rejects if deadline elapsed at post-lock check
  state.beforeSubmitLockHook = async () => {
    state.nowMs = state.exams.get(examId)!.endTime!.getTime();
  };
  const expiredFast = await submitPost(makeReq("/api/exam-session/submit", "POST"));
  assert.equal(expiredFast.status, 403);
  assert.equal((await expiredFast.json()).error.code, "EXAM_TIME_EXPIRED");
  assert.equal(state.students.get(studentId)?.status, "active");
});

test("ensureStudentAssignment serializes concurrent first assignment persistence without overwriting", async () => {
  const [, , , , , { ensureStudentAssignment }] = await depsPromise;
  const { studentId } = await seedFixture({ assignedQuestions: null });
  const studentRow = state.students.get(studentId)!;
  const examRow = state.exams.get(examId)!;
  const pool = [q1, q2, q3, qUnassigned].map((id) => state.questions.get(id)!);

  const [first, second] = await Promise.all([
    ensureStudentAssignment({ id: studentRow.id, nisn: studentRow.nisn, assignedQuestions: null, exam: examRow }, pool),
    ensureStudentAssignment({ id: studentRow.id, nisn: studentRow.nisn, assignedQuestions: null, exam: examRow }, pool),
  ]);

  assert.deepEqual(first, second);
  assert.equal(state.assignmentWrites, 1);
});

test("Node submit adapter preserves headers, cookie-vs-header precedence, malformed JSON, 1 MiB limit, and body read failures", async (t) => {
  const http = await import("node:http");
  const { handleSubmitNodeAdapter, MAX_SUBMIT_BODY_BYTES, SUBMIT_SECURITY_HEADERS } = await import("@/services/exam-submission");
  const auth = await import("@/lib/auth");

  const server = http.createServer((req, res) => {
    void handleSubmitNodeAdapter(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;

  // 1. Authenticated normal submit with edits + echoed X-Request-ID + security headers
  const { studentId, sessionToken, browserToken } = await seedFixture();
  const okRes = await fetch(`http://127.0.0.1:${port}/api/exam-session/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Request-ID": "req-node-parity-1",
      Cookie: `studentSession=${sessionToken}; studentBrowser=${browserToken}`,
    },
    body: JSON.stringify({
      edits: [{ questionId: q3, selectedOption: "Node adapter answer", baseEditId: null, editId: "e-node-1" }],
    }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-request-id"), "req-node-parity-1");
  assert.equal(okRes.headers.get("cache-control"), "private, no-store");
  for (const [k, v] of Object.entries(SUBMIT_SECURITY_HEADERS)) {
    assert.equal(okRes.headers.get(k.toLowerCase()), v);
  }
  const okJson = await okRes.json();
  assert.equal(okJson.success, true);
  assert.equal(okJson.data.status, "submitted");
  assert.equal(state.answers.get(answerKey(studentId, q3))?.selectedOption, "Node adapter answer");

  // 2. Cookie takes precedence over x-student-session header (and header works when cookie omitted)
  const f2 = await seedFixture();
  const wrongToken = auth.generateStudentSessionToken({ studentId: randomUUID(), examId, nisn: "9999999999" });
  const cookiePrecedenceRes = await fetch(`http://127.0.0.1:${port}/api/exam-session/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `studentSession=${f2.sessionToken}; studentBrowser=${f2.browserToken}`,
      "x-student-session": wrongToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(cookiePrecedenceRes.status, 200);
  assert.ok(cookiePrecedenceRes.headers.get("x-request-id"));
  assert.equal(state.students.get(f2.studentId)?.status, "submitted");

  const f3 = await seedFixture({ browserIdentityId: null });
  const headerFallbackRes = await fetch(`http://127.0.0.1:${port}/api/exam-session/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-student-session": f3.sessionToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(headerFallbackRes.status, 200);
  assert.equal(state.students.get(f3.studentId)?.status, "submitted");

  // 3. Malformed JSON -> 400 INVALID_BODY
  const f4 = await seedFixture();
  const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/exam-session/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `studentSession=${f4.sessionToken}; studentBrowser=${f4.browserToken}`,
    },
    body: "{not-json",
  });
  assert.equal(badJsonRes.status, 400);
  assert.equal((await badJsonRes.json()).error.code, "INVALID_BODY");
  assert.equal(state.students.get(f4.studentId)?.status, "active");

  // 4. Oversized Content-Length (> 1 MiB) -> deliverable 413 PAYLOAD_TOO_LARGE
  const oversizedPayload = JSON.stringify({ pad: "x".repeat(MAX_SUBMIT_BODY_BYTES + 1024) });
  const bigClRes = await fetch(`http://127.0.0.1:${port}/api/exam-session/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `studentSession=${f4.sessionToken}; studentBrowser=${f4.browserToken}`,
    },
    body: oversizedPayload,
  });
  assert.equal(bigClRes.status, 413);
  assert.equal((await bigClRes.json()).error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(state.students.get(f4.studentId)?.status, "active");

  // 5. Oversized chunked streaming body (no Content-Length) -> deliverable 413 PAYLOAD_TOO_LARGE
  const chunked413 = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    let responseDone = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/exam-session/submit",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
          Cookie: `studentSession=${f4.sessionToken}; studentBrowser=${f4.browserToken}`,
        },
      },
      (res) => {
        responseDone = true;
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { raw += d; });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", () => {
      // Socket may close after 413 response has been received.
    });
    const chunk = Buffer.alloc(64 * 1024, 97);
    let sent = 0;
    const writeMore = () => {
      while (!responseDone && !req.destroyed && sent <= MAX_SUBMIT_BODY_BYTES + 65536) {
        sent += chunk.length;
        if (!req.write(chunk)) {
          req.once("drain", writeMore);
          return;
        }
      }
      if (!responseDone && !req.destroyed) req.end();
    };
    writeMore();
  });
  assert.equal(chunked413.status, 413);
  assert.equal(chunked413.body.error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(state.students.get(f4.studentId)?.status, "active");

  // 6. Truncated/incomplete body stream must fail 400 and NEVER become empty submit
  const net = await import("node:net");
  const truncatedResponse = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.end(
        `POST /api/exam-session/submit HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Cookie: studentSession=${f4.sessionToken}; studentBrowser=${f4.browserToken}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: 120\r\n\r\n` +
        `{"edits":`,
      );
    });
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (d) => { raw += d; });
    socket.on("end", () => resolve(raw));
    socket.on("error", reject);
  });
  if (truncatedResponse.length > 0) {
    assert.match(truncatedResponse, /^HTTP\/1\.1 400 /);
  }
  assert.equal(state.students.get(f4.studentId)?.status, "active");
  assert.equal(state.gradingJobs.size, 0);
});

test("duplicate question edits in submit fallback preserve sequential intra-batch semantics", async () => {
  const [, , { POST: submitPost }] = await depsPromise;
  const { studentId, makeReq } = await seedFixture();

  const res = await submitPost(
    makeReq("/api/exam-session/submit", "POST", {
      edits: [
        { questionId: q1, selectedOption: "A", baseEditId: null, editId: "seq-1" },
        { questionId: q1, selectedOption: "B", baseEditId: "seq-1", editId: "seq-2" },
      ],
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(state.answers.get(answerKey(studentId, q1))?.selectedOption, "B");
  assert.equal(state.answers.get(answerKey(studentId, q1))?.editId, "seq-2");
  assert.equal(state.students.get(studentId)?.status, "submitted");
});
