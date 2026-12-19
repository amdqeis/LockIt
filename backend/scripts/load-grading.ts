/** Destructive fixture lifecycle is restricted to a disposable PostgreSQL database and loopback HTTP. */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { prisma } from "@/lib/prisma";
import { generateAccessToken, generateStudentSessionToken, hashStudentToken } from "@/lib/auth";
import { hashBrowserToken } from "@/lib/browser-identity";

const base = new URL(process.env.EDUQUAS_LOAD_URL ?? "http://127.0.0.1:3031");
const db = new URL(process.env.DATABASE_URL ?? "postgresql://invalid.invalid/");
assert.ok(base.protocol === "http:" && ["127.0.0.1", "localhost"].includes(base.hostname), "HTTP target must be loopback");
assert.ok(db.pathname === "/eduquas_queue_test" && db.searchParams.get("host")?.startsWith("/tmp/eduquas-queue."), "Use the disposable Unix-socket database");
const agent = new http.Agent({ keepAlive: false, maxSockets: 1100 });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const percentile = (numbers: number[], fraction: number) => numbers.length
  ? Math.round([...numbers].sort((a, b) => a - b)[Math.ceil(numbers.length * fraction) - 1]) : null;

function request(path: string, cookie?: string, data?: object, post = false) {
  const started = performance.now();
  const body = data ? JSON.stringify(data) : undefined;
  return new Promise<{ code: number; result: any; elapsed: number; cache?: string }>((resolve, reject) => {
    const req = http.request(new URL(path, base), {
      method: post || body ? "POST" : "GET",
      agent,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) },
    }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => {
        let result;
        try { result = JSON.parse(raw); } catch { result = null; }
        resolve({ code: res.statusCode ?? 0, result, elapsed: performance.now() - started, cache: res.headers["cache-control"] });
      });
    });
    req.setTimeout(60_000, () => req.destroy(new Error("request timeout")));
    req.on("error", err => {
      const code = "code" in err && typeof err.code === "string" ? err.code : err.message;
      resolve({ code: 0, result: { error: { code } }, elapsed: performance.now() - started });
    });
    req.end(body);
  });
}

type Measured = Awaited<ReturnType<typeof request>>;
function report(responses: Measured[]) {
  const status = Object.fromEntries([...new Set(responses.map(r => r.code))].map(code => [code, responses.filter(r => r.code === code).length]));
  const errors: Record<string, number> = {};
  for (const response of responses) {
    if (response.code === 200) continue;
    const code = response.result?.error?.code ?? String(response.code);
    errors[code] = (errors[code] ?? 0) + 1;
  }
  return { total: responses.length, status, errors, p95ms: percentile(responses.filter(r => r.code === 200).map(r => r.elapsed), .95), maxMs: percentile(responses.map(r => r.elapsed), 1) };
}

async function scenario(count: number, openTraffic: boolean, bulkEnd = false) {
  const teacher = await prisma.teacher.create({
    data: { email: `queue-load-${randomUUID()}@example.invalid`, fullName: "Queue Load Test", passwordHash: "fixture" },
  });
  const exam = await prisma.exam.create({
    data: { title: `Load fixture ${count}`, teacherId: teacher.id, status: "active", durationMinutes: 15, startTime: new Date(), endTime: new Date(Date.now() + 900_000) },
  });
  const firstNisn = randomUUID().replace(/\D/g, "").padEnd(7, "9").slice(0, 7);
  const questions = Array.from({ length: 40 }, (_, orderIndex) => ({
    id: randomUUID(), examId: exam.id, orderIndex, questionText: `Fixture ${orderIndex + 1}`, type: orderIndex === 39 ? "short_answer" : "single_choice",
    options: orderIndex === 39 ? [] : ["Correct", "Incorrect"], correctAnswer: orderIndex === 39 ? "" : "A", points: 1,
  }));
  const assignments = { questionIds: questions.map(q => q.id) };
  const students = Array.from({ length: count }, (_, i) => {
    const id = randomUUID(), browserId = randomUUID(), nisn = firstNisn + String(i).padStart(3, "0");
    const browserToken = randomBytes(24).toString("base64url");
    const token = generateStudentSessionToken({ studentId: id, examId: exam.id, nisn });
    return {
      id, browserId, nisn, browserToken, token,
      expected: i % 2 === 0 ? 97.5 : 0,
      cookie: `studentSession=${token}; studentBrowser=${browserToken}`,
    };
  });

  try {
    await prisma.question.createMany({ data: questions });
    await prisma.browserIdentity.createMany({ data: students.map(s => ({ id: s.browserId, tokenHash: hashBrowserToken(s.browserToken), expiresAt: new Date(Date.now() + 3_600_000) })) });
    await prisma.student.createMany({ data: students.map(s => ({
      id: s.id, examId: exam.id, name: "Load Student", nisn: s.nisn, status: "active", assignedQuestions: assignments,
      sessionTokenHash: hashStudentToken(s.token), browserIdentityId: s.browserId, browserHeartbeatAt: new Date(),
    })) });
    await prisma.studentBrowserLease.createMany({ data: students.map(s => ({ nisn: s.nisn, ownerBrowserId: s.browserId, studentId: s.id, lastHeartbeatAt: new Date() })) });
    for (let start = 0; start < count; start += 80) {
      await prisma.answer.createMany({
        data: students.slice(start, start + 80).flatMap(s => questions.map(q => ({
          studentId: s.id, questionId: q.id, selectedOption: q.type === "short_answer" ? "Manual answer" : s.expected ? "A" : "B",
        }))),
      });
    }

    if (openTraffic) {
      const loads = await Promise.all(students.map(s => request("/api/exam-session?limit=200&offset=0", s.cookie)));
      console.log(JSON.stringify({ count, workload: "initial_load_burst", ...report(loads) }));
      assert.ok(loads.every(r => r.code === 200 && r.result?.data?.answers?.length === 40));
    }

    const heartbeatRequests: Array<Promise<Measured>> = [];
    const autosaves: Array<Promise<Measured>> = [];
    if (openTraffic) {
      for (const [index, s] of students.entries()) {
        const stagger = index * 5;
        heartbeatRequests.push(delay(stagger).then(() => request("/api/exam-session/heartbeat", s.cookie, undefined, true)));
        autosaves.push(delay(2_000 + index * 5).then(() => request("/api/exam-session/answer", s.cookie, { questionId: questions[39].id, selectedOption: "Manual answer saved" })));
        heartbeatRequests.push(delay(5_000 + index * 5).then(() => request("/api/exam-session/heartbeat", s.cookie, undefined, true)));
      }
      await delay(7000);
    }

    const first = students[0];
    let submittedAt: string;
    if (bulkEnd) {
      // Simulate a worker stopping after its claim, then end the rest of the exam through HTTP.
      await prisma.$transaction([
        prisma.student.update({ where: { id: first.id }, data: { status: "submitted", submittedAt: new Date() } }),
        prisma.gradingJob.create({ data: { studentId: first.id, status: "processing", claimToken: randomUUID(), attempts: 1, availableAt: new Date(Date.now() - 1000) } }),
      ]);
      const started = performance.now();
      const token = generateAccessToken({ teacherId: teacher.id, fullName: teacher.fullName, email: teacher.email, role: teacher.role, sessionVersion: teacher.sessionVersion });
      const ended = await fetch(new URL(`/api/exams/${exam.id}/status`, base), {
        method: "PUT", headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ status: "ended" }),
      });
      assert.equal(ended.status, 200, await ended.text());
      console.log(JSON.stringify({ count, workload: "bulk_end", status: ended.status, elapsedMs: Math.round(performance.now() - started) }));
      const firstReceipt = await request("/api/exam-session/receipt", first.cookie);
      submittedAt = firstReceipt.result?.data?.submittedAt;
    } else {
      const submits = await Promise.all(students.map(s => request("/api/exam-session/submit", s.cookie, undefined, true)));
      console.log(JSON.stringify({ count, workload: "submit_burst", ...report(submits) }));
      assert.ok(submits.every(r => r.code === 200 && r.result?.data?.submittedAt && r.cache?.includes("no-store")), "All submits must return committed private receipts");
      submittedAt = submits[0].result.data.submittedAt;
    }
    for (const [workload, requests] of [["heartbeat_overlap", heartbeatRequests], ["autosave_overlap", autosaves]] as const) {
      if (!requests.length) continue;
      const responses = await Promise.all(requests);
      console.log(JSON.stringify({ count, workload, ...report(responses) }));
      assert.ok(responses.every(response => response.code > 0 && response.code < 500), `${workload} should not have server or transport errors`);
    }
    assert.ok(submittedAt);
    const retry = await request("/api/exam-session/submit", first.cookie, undefined, true);
    assert.equal(retry.result?.data?.submittedAt, submittedAt);
    assert.equal((await request("/api/exam-session/answer", first.cookie, { questionId: questions[0].id, selectedOption: "B" })).code, 403);

    const deadline = performance.now() + 120_000;
    while (performance.now() <= deadline) {
      const completed = await prisma.gradingJob.count({ where: { student: { examId: exam.id }, status: "completed" } });
      if (completed === count) break;
      if (performance.now() > deadline) break;
      await delay(250);
    }
    const jobs = await prisma.gradingJob.findMany({
      where: { student: { examId: exam.id } },
      include: { student: { select: { submittedAt: true } } },
    });
    const expected = new Map<string, number>(students.map(s => [s.id, s.expected]));
    const lag = jobs.flatMap(job => job.completedAt && job.student.submittedAt ? [job.completedAt.getTime() - job.student.submittedAt.getTime()] : []);
    console.log(JSON.stringify({
      count, workload: bulkEnd ? "grading_after_bulk_end" : "grading", jobs: jobs.length, completed: lag.length,
      p95ms: percentile(lag, .95), maxMs: percentile(lag, 1), retries: jobs.reduce((total, job) => total + Math.max(0, job.attempts - 1), 0),
    }));
    assert.equal(jobs.length, count);
    assert.equal(lag.length, count);
    if (bulkEnd) assert.equal(jobs.find(job => job.studentId === first.id)?.attempts, 2);
    assert.ok(jobs.every(job => job.finalScore === expected.get(job.studentId) && job.pendingManualCount === 1 && job.totalQuestions === 40));
    assert.equal(await prisma.answer.count({ where: { student: { examId: exam.id } } }), count * 40);
    if (openTraffic) {
      const accepted = (await Promise.all(autosaves)).flatMap((response, index) => response.code === 200 ? [students[index].id] : []);
      const persisted = await prisma.answer.findMany({
        where: { questionId: questions[39].id, selectedOption: "Manual answer saved" },
        select: { studentId: true },
      });
      assert.deepEqual(new Set(persisted.map(answer => answer.studentId)), new Set(accepted), "Every acknowledged autosave must be preserved");
      console.log(JSON.stringify({ count, workload: "autosave_integrity", acknowledged: accepted.length, persisted: persisted.length }));
      const receipt = await request("/api/exam-session/receipt", first.cookie);
      assert.equal(receipt.result?.data?.score, first.expected);
      assert.equal((await request(`/api/exam-session/receipt?studentId=${students[1].id}`, first.cookie)).code, 404);
    }
  } finally {
    await prisma.$transaction([
      prisma.proctoringEvent.deleteMany({ where: { examId: exam.id } }),
      prisma.answer.deleteMany({ where: { student: { examId: exam.id } } }),
      prisma.studentBrowserLease.deleteMany({ where: { studentId: { in: students.map(s => s.id) } } }),
      prisma.student.deleteMany({ where: { examId: exam.id } }),
      prisma.browserIdentity.deleteMany({ where: { id: { in: students.map(s => s.browserId) } } }),
      prisma.exam.delete({ where: { id: exam.id } }),
      prisma.teacher.delete({ where: { id: teacher.id } }),
    ]);
  }
}

async function main() {
  const [target] = await prisma.$queryRaw<Array<{ name: string; localSocket: boolean }>>`
    SELECT current_database() AS name, inet_server_addr() IS NULL AS "localSocket"
  `;
  assert.deepEqual(target, { name: "eduquas_queue_test", localSocket: true });
  const counts = process.env.EDUQUAS_LOAD_COUNTS?.split(",").map(Number) ?? [100, 400, 1000];
  for (const count of counts) {
    assert.ok(Number.isInteger(count) && count > 0 && count <= 1000);
    await scenario(count, count === 1000 && process.env.EDUQUAS_LOAD_MIXED !== "0");
  }
  if (process.env.EDUQUAS_LOAD_AUTO_END === "1") await scenario(Math.max(...counts), false, true);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(async () => { agent.destroy(); await prisma.$disconnect(); });
