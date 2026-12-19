import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { NextRequest } from "next/server";

process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.STUDENT_SESSION_SECRET = "test-student-secret";

type State = {
  exam: {
    id: string;
    title: string;
    status: "draft" | "active" | "ended" | "archived";
    endTime: Date | null;
    durationMinutes: number;
    classroomId: string | null;
    className: string | null;
    subjectId: string | null;
    revision: number;
    teacherId: string;
    settings: Record<string, unknown>;
    violationPolicy: Record<string, unknown>;
  };
  student: {
    id: string;
    examId: string;
    name: string;
    nisn: string;
    status: "waiting" | "accepted" | "active" | "submitted" | "disconnected" | "rejected" | "kicked";
    isLocked: boolean;
    violationCount: number;
    violationCycleCount: number;
    recoveryRequired: boolean;
    recoveredCycleCount: number;
    browserIdentityId: string | null;
    browserHeartbeatAt: Date | null;
    sessionTokenHash: string;
    assignedQuestions: unknown;
    joinedAt: Date;
    submittedAt: Date | null;
  };
  gradingJob: {
    studentId: string;
    status: "queued" | "processing" | "completed" | "failed";
    attempts: number;
    finalScore: number | null;
    totalPoints: number | null;
    earnedPoints: number | null;
    correctCount: number | null;
    pendingManualCount: number | null;
    totalQuestions: number | null;
    claimToken?: string | null;
    lastError?: string | null;
    availableAt?: Date;
  } | null;
  proctoringEvents: Array<Record<string, unknown>>;
  gradingUpdates: Array<Record<string, unknown>>;
  rawCalls: string[];
  queryRawMode: "normal" | "transient" | "sweep";
  sweepRows: Array<{ id: string; examId: string; name: string; nisn: string; lastSeen: Date }>;
  freshStudents: Array<{ id: string; browserHeartbeatAt: Date }>;
};

const state: State = {
  exam: {
    id: "exam-1",
    title: "Ujian Audit",
    status: "active",
    endTime: new Date(Date.now() + 3_600_000),
    durationMinutes: 60,
    classroomId: "class-1",
    className: "X-1",
    subjectId: "sub-1",
    revision: 1,
    teacherId: "teacher-1",
    settings: { show_score_to_student: true, allow_answer_review: true, randomize_questions: true },
    violationPolicy: { max_violations: 3, action: "lock", detect_screenshot: true, detect_tab_switch: true, detect_split_screen: true },
  },
  student: {
    id: "student-1",
    examId: "exam-1",
    name: "Siswa Uji",
    nisn: "1234567890",
    status: "active",
    isLocked: false,
    violationCount: 0,
    violationCycleCount: 0,
    recoveryRequired: false,
    recoveredCycleCount: 0,
    browserIdentityId: "browser-1",
    browserHeartbeatAt: new Date(),
    sessionTokenHash: "",
    assignedQuestions: null,
    joinedAt: new Date(),
    submittedAt: null,
  },
  gradingJob: null,
  proctoringEvents: [],
  gradingUpdates: [],
  rawCalls: [],
  queryRawMode: "normal",
  sweepRows: [],
  freshStudents: [],
};

const fakePrisma = {
  $transaction: async (fn: (tx: any) => Promise<any>) => {
    if (state.queryRawMode === "transient") {
      throw new Prisma.PrismaClientKnownRequestError("Serialization failure", { code: "P2034", clientVersion: "5.22.0" });
    }
    return fn(fakePrisma);
  },
  $queryRaw: async (strings: TemplateStringsArray) => {
    const sql = strings.join(" ");
    state.rawCalls.push(sql);
    if (sql.includes("FROM grading_jobs") && sql.includes("FOR UPDATE SKIP LOCKED")) {
      return state.gradingJob ? [{ studentId: state.gradingJob.studentId, attempts: state.gradingJob.attempts }] : [];
    }
    if (sql.includes("FROM candidates c") && state.queryRawMode === "sweep") {
      const rows = state.sweepRows;
      state.sweepRows = [];
      return rows;
    }
    return [];
  },
  $executeRaw: async () => 1,
  teacher: {
    findUnique: async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      email: "teacher@example.invalid",
      fullName: "Guru",
      role: "TEACHER",
      isActive: true,
      sessionVersion: "v1",
    }),
  },
  browserIdentity: {
    findUnique: async () => ({
      id: "browser-1",
      expiresAt: new Date(Date.now() + 86_400_000),
      lastStudentName: "Siswa Uji",
      lastStudentNisn: "1234567890",
    }),
  },
  studentBrowserLease: {
    findUnique: async () => ({ ownerBrowserId: "browser-1", studentId: state.student.id }),
  },
  browserStudent: {
    findMany: async () => [
      {
        linkedAt: new Date(),
        student: {
          ...state.student,
          exam: { ...state.exam, subjectFolder: { name: "Matematika" }, subjectName: "Matematika", category: "Quiz" },
          gradingJob: state.gradingJob,
        },
      },
    ],
  },
  exam: {
    findUnique: async () => ({ ...state.exam, _count: { students: 1 } }),
    updateMany: async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(state.exam, data);
      return { count: 1 };
    },
  },
  student: {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      if (where.id === state.student.id && where.sessionTokenHash === state.student.sessionTokenHash) {
        return { ...state.student, exam: state.exam };
      }
      return null;
    },
    findUnique: async () => ({ ...state.student }),
    findUniqueOrThrow: async () => ({ ...state.student }),
    findMany: async () => state.freshStudents,
    update: async ({ data }: { data: Record<string, unknown> }) => {
      for (const [key, val] of Object.entries(data)) {
        if (val && typeof val === "object" && "increment" in val) {
          (state.student as Record<string, any>)[key] += (val as { increment: number }).increment;
        } else {
          (state.student as Record<string, any>)[key] = val;
        }
      }
      return { ...state.student };
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const notStatus = (where.status as { not?: string } | undefined)?.not;
      if (notStatus && state.student.status === notStatus) return { count: 0 };
      Object.assign(state.student, data);
      return { count: 1 };
    },
  },
  question: {
    findMany: async () => [
      {
        id: "q-1",
        orderIndex: 1,
        type: "single_choice",
        questionText: "1+1?",
        content: null,
        imageUrl: null,
        imageAlt: null,
        options: [{ id: "A", label: "A", text: "2" }, { id: "B", label: "B", text: "3" }],
        correctAnswer: "A",
        points: 10,
      },
    ],
  },
  answer: {
    findMany: async () => [{ questionId: "q-1", selectedOption: "A", isCorrect: true }],
  },
  gradingJob: {
    findUnique: async () => state.gradingJob,
    upsert: async () => {
      state.gradingJob = {
        studentId: state.student.id,
        status: "queued",
        attempts: 0,
        finalScore: null,
        totalPoints: null,
        earnedPoints: null,
        correctCount: null,
        pendingManualCount: null,
        totalQuestions: null,
      };
      return state.gradingJob;
    },
    updateMany: async ({ data }: { data: Record<string, unknown> }) => {
      state.gradingUpdates.push(data);
      if (state.gradingJob) Object.assign(state.gradingJob, data);
      return { count: 1 };
    },
  },
  proctoringEvent: {
    findMany: async () => [],
    findFirst: async () => null,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const ev = { id: randomUUID(), timestamp: new Date(), durationMs: null, metadata: null, ...data };
      state.proctoringEvents.push(ev);
      return ev;
    },
    createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
      state.proctoringEvents.push(...data);
      return { count: data.length };
    },
  },
};

(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

const modulesPromise = Promise.all([
  import("@/lib/auth"),
  import("@/lib/browser-identity"),
  import("@/services/student-review"),
  import("@/app/api/exam-session/receipt/route"),
  import("@/app/api/student-history/route"),
  import("@/app/api/proctoring/event/route"),
  import("@/app/api/proctoring/events/batch/route"),
  import("@/app/api/exams/[id]/students/[sid]/kick/route"),
  import("@/app/api/exams/[id]/route"),
  import("@/services/grading-queue"),
  import("@/services/student-heartbeat"),
  import("@/lib/scheduler"),
  import("@/lib/transaction-retry"),
]);

function studentReq(path: string, token: string, method = "GET", body?: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Cookie: `studentSession=${token}; studentBrowser=browser-raw-token`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test("review, receipt, and student-history enforce exam ended and grading complete", async () => {
  const [auth, , { buildStudentReview }, receipt, history] = await modulesPromise;
  const token = auth.generateStudentSessionToken({ studentId: state.student.id, examId: state.exam.id, nisn: state.student.nisn });
  state.student.sessionTokenHash = auth.hashStudentToken(token);
  state.student.status = "submitted";
  state.student.submittedAt = new Date();
  state.exam.status = "active";
  state.exam.endTime = new Date(Date.now() + 600_000);
  state.gradingJob = {
    studentId: state.student.id,
    status: "completed",
    attempts: 1,
    finalScore: 100,
    totalPoints: 10,
    earnedPoints: 10,
    correctCount: 1,
    pendingManualCount: 0,
    totalQuestions: 1,
  };

  // Active exam: receipt and history must keep canReview false; direct review must reject 403.
  const activeReceipt = await (await receipt.GET(studentReq("/api/exam-session/receipt", token))).json();
  assert.equal(activeReceipt.data.allowAnswerReview, true);
  assert.equal(activeReceipt.data.canReview, false);

  const activeHistory = await (await history.GET(studentReq("/api/student-history", token))).json();
  assert.equal(activeHistory.data.items[0].allowAnswerReview, true);
  assert.equal(activeHistory.data.items[0].canReview, false);

  await assert.rejects(() => buildStudentReview({ ...state.student, exam: state.exam }), /setelah ujian berakhir/);

  // Ended exam with queued grading: still blocked until grading completes.
  state.exam.status = "ended";
  state.gradingJob.status = "queued";
  const pendingReceipt = await (await receipt.GET(studentReq("/api/exam-session/receipt", token))).json();
  assert.equal(pendingReceipt.data.canReview, false);
  await assert.rejects(() => buildStudentReview({ ...state.student, exam: state.exam }), /penilaian otomatis selesai/);

  // Ended exam and completed grading: allowed across receipt, history, and review.
  state.gradingJob.status = "completed";
  const readyReceipt = await (await receipt.GET(studentReq("/api/exam-session/receipt", token))).json();
  assert.equal(readyReceipt.data.canReview, true);
  const readyHistory = await (await history.GET(studentReq("/api/student-history", token))).json();
  assert.equal(readyHistory.data.items[0].canReview, true);
  const review = await buildStudentReview({ ...state.student, exam: state.exam });
  assert.equal(review.summary?.score, 100);
});

test("proctoring event and batch enforce server guards, batch cap 25, split_screen, and alreadyLocked", async () => {
  const [auth, , , , , singleEvent, batchEvent] = await modulesPromise;
  const token = auth.generateStudentSessionToken({ studentId: state.student.id, examId: state.exam.id, nisn: state.student.nisn });
  state.student.sessionTokenHash = auth.hashStudentToken(token);
  state.student.status = "active";
  state.student.isLocked = false;
  state.student.violationCount = 0;
  state.student.violationCycleCount = 0;
  state.exam.status = "active";
  state.exam.endTime = new Date(Date.now() + 600_000);
  state.proctoringEvents = [];

  // Batch > 25 rejected
  const overBatch = Array.from({ length: 26 }, () => ({ eventType: "tab_switch", incidentId: randomUUID() }));
  const overRes = await batchEvent.POST(studentReq("/api/proctoring/events/batch", token, "POST", { events: overBatch }));
  assert.equal(overRes.status, 400);

  // Oversized metadata rejected
  const hugeRes = await singleEvent.POST(studentReq("/api/proctoring/event", token, "POST", {
    eventType: "tab_switch",
    incidentId: randomUUID(),
    metadata: { blob: "x".repeat(2500) },
  }));
  assert.equal(hugeRes.status, 400);

  // split_screen normalized to window_blur with metadata
  const splitRes = await singleEvent.POST(studentReq("/api/proctoring/event", token, "POST", {
    eventType: "split_screen",
    incidentId: randomUUID(),
    timestamp: new Date(Date.now() - 60_000).toISOString(),
  }));
  assert.equal(splitRes.status, 200);
  assert.equal(state.proctoringEvents.at(-1)?.eventType, "window_blur");
  assert.equal((state.proctoringEvents.at(-1)?.metadata as Record<string, unknown>)?.reportedEventType, "split_screen");

  // Ended exam rejected
  state.exam.status = "ended";
  const endedRes = await batchEvent.POST(studentReq("/api/proctoring/events/batch", token, "POST", {
    events: [{ eventType: "tab_switch", incidentId: randomUUID() }],
  }));
  assert.equal(endedRes.status, 403);

  // Already locked short-circuits without inserting junk proctoring events
  state.exam.status = "active";
  state.student.isLocked = true;
  const countBefore = state.proctoringEvents.length;
  const lockedRes = await (await singleEvent.POST(studentReq("/api/proctoring/event", token, "POST", {
    eventType: "tab_switch",
    incidentId: randomUUID(),
  }))).json();
  assert.equal(lockedRes.data.alreadyLocked, true);
  assert.equal(state.proctoringEvents.length, countBefore);
});

test("kick denies submitted participants and active exam PUT preserves classroom settings", async () => {
  const [auth, , , , , , , kickRoute, examRoute] = await modulesPromise;
  const teacherToken = auth.generateAccessToken({
    teacherId: "teacher-1",
    email: "teacher@example.invalid",
    fullName: "Guru",
    role: "TEACHER",
    sessionVersion: "v1",
  });

  state.exam.status = "active";
  state.student.status = "submitted";
  const kickRes = await kickRoute.POST(
    new NextRequest("http://localhost/api/exams/exam-1/students/student-1/kick", {
      method: "POST",
      headers: { Authorization: `Bearer ${teacherToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "test" }),
    }),
    { params: Promise.resolve({ id: "exam-1", sid: "student-1" }) }
  );
  assert.equal(kickRes.status, 409);

  const putRes = await examRoute.PUT(
    new NextRequest("http://localhost/api/exams/exam-1", {
      method: "PUT",
      headers: { Authorization: `Bearer ${teacherToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        classroomId: "other-classroom",
        violationPolicy: { action: "auto_end", detect_split_screen: false },
        settings: { allow_answer_review: false },
      }),
    }),
    { params: Promise.resolve({ id: "exam-1" }) }
  );
  assert.equal(putRes.status, 200);
  // Classroom settings remain untouched while active
  assert.equal(state.exam.classroomId, "class-1");
  assert.equal(state.exam.className, "X-1");
  assert.equal(state.exam.violationPolicy.action, "auto_end");
});

test("grading worker caps transient retries with backoff instead of decrementing attempts", async () => {
  const [, , , , , , , , , { processGradingBatch, startGradingWorker, getGradingWorkerMetrics }] = await modulesPromise;
  state.gradingUpdates = [];
  state.queryRawMode = "transient";

  // Attempt 1 (< MAX_ATTEMPTS): requeued with future availableAt, NO decrement on attempts
  state.gradingJob = {
    studentId: "student-1",
    status: "processing",
    attempts: 1,
    finalScore: null,
    totalPoints: null,
    earnedPoints: null,
    correctCount: null,
    pendingManualCount: null,
    totalQuestions: null,
  };
  await processGradingBatch();
  assert.equal(state.gradingUpdates.length, 1);
  assert.equal(state.gradingUpdates[0].status, "queued");
  assert.equal(state.gradingUpdates[0].attempts, undefined);
  assert.ok((state.gradingUpdates[0].availableAt as Date).getTime() > Date.now());

  // Attempt 5 (== MAX_ATTEMPTS): marked failed (capped!)
  state.gradingUpdates = [];
  state.gradingJob.attempts = 5;
  await processGradingBatch();
  assert.equal(state.gradingUpdates[0].status, "failed");
  assert.equal(state.gradingUpdates[0].lastError, "P2034");

  state.queryRawMode = "normal";
  // Singleton worker guard
  const fakeIo = { of: () => ({ to: () => ({ emit: () => {} }) }) } as any;
  startGradingWorker(fakeIo);
  startGradingWorker(fakeIo);
  assert.ok(getGradingWorkerMetrics().transientRetries >= 1);
  assert.ok(getGradingWorkerMetrics().permanentFailures >= 1);
});

test("presence sweep batches 45s stale disconnects and syncs fresh DB heartbeats", async () => {
  const [, , , , , , , , , , { sweepStaleStudentPresence, getHeartbeatMetrics }, { scheduleExamAutoEnd, cancelExamAutoEnd, getSchedulerMetrics }, { retrySerializable }] = await modulesPromise;
  const heartbeatMap = new Map<string, number>();
  const staleTime = Date.now() - 50_000;
  heartbeatMap.set("s-stale", staleTime);
  heartbeatMap.set("s-fresh-elsewhere", staleTime);
  (globalThis as unknown as { studentLastHeartbeat: Map<string, number> }).studentLastHeartbeat = heartbeatMap;

  state.proctoringEvents = [];
  state.queryRawMode = "sweep";
  state.sweepRows = [{ id: "s-stale", examId: "exam-1", name: "Stale", nisn: "0001", lastSeen: new Date(staleTime) }];
  state.freshStudents = [{ id: "s-fresh-elsewhere", browserHeartbeatAt: new Date(Date.now() - 5_000) }];

  const emitted: Array<{ event: string; payload: unknown }> = [];
  const fakeIo = {
    of: () => ({ to: () => ({ emit: (event: string, payload: unknown) => emitted.push({ event, payload }) }) }),
  } as any;

  const swept = await sweepStaleStudentPresence(fakeIo);
  assert.equal(swept, 1);
  assert.equal(heartbeatMap.has("s-stale"), false);
  assert.equal(heartbeatMap.has("s-fresh-elsewhere"), true);
  assert.equal(state.proctoringEvents.length, 1);
  assert.equal(state.proctoringEvents[0].eventType, "heartbeat_lost");
  assert.equal(emitted.length, 1);
  assert.ok(getHeartbeatMetrics().sweepDisconnected >= 1);
  // Ensure pre-start browserHeartbeatAt is bounded by exam start_time / accepted_at / joined_at while preserving 45s active cutoff
  const lastQuery = state.rawCalls[state.rawCalls.length - 1] ?? "";
  assert.match(lastQuery, /GREATEST\(/i);
  assert.match(lastQuery, /e\.start_time/i);
  assert.match(lastQuery, /s\.accepted_at/i);
  assert.match(lastQuery, /s\.joined_at/i);
  assert.match(lastQuery, /s\.browser_heartbeat_at/i);
  state.queryRawMode = "normal";

  // Scheduler singleton timer registry
  scheduleExamAutoEnd("exam-timer-test", new Date(Date.now() + 60_000));
  assert.equal(getSchedulerMetrics().activeTimers, 1);
  cancelExamAutoEnd("exam-timer-test");
  assert.equal(getSchedulerMetrics().activeTimers, 0);

  // retrySerializable handles P2010 deadlock 40P01 with backoff
  let calls = 0;
  const res = await retrySerializable(async () => {
    calls++;
    if (calls < 2) throw { code: "P2010", meta: { code: "40P01" } };
    return "ok";
  }, { maxAttempts: 3, backoffMs: 5 });
  assert.equal(res, "ok");
  assert.equal(calls, 2);
});
