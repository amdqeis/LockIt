/* Uses two Chromium instances and synthetic records on the configured local PostgreSQL. */
const assert = require('node:assert/strict');
const { randomUUID, randomInt } = require('node:crypto');
const { chromium } = require('playwright-core');
const { PrismaClient } = require('../../backend/node_modules/@prisma/client');
const bcrypt = require('../../backend/node_modules/bcryptjs');
const base = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://127.0.0.1:3000';
const dbUrl = process.env.EDUQUAS_HANDOFF_TEST_DATABASE_URL;
const loopback = ['localhost', '127.0.0.1', '[::1]'];
assert.ok(dbUrl && loopback.includes(new URL(dbUrl).hostname), 'Set EDUQUAS_HANDOFF_TEST_DATABASE_URL to a local PostgreSQL database');
assert.ok(loopback.includes(new URL(base).hostname), 'Run this test through a local frontend and backend');
const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });
const browsers = [];
let teacher, grade, exam, nisn;

function privateResponse(response) {
  const value = response.headers()['cache-control'] || '';
  assert.match(value, /\bprivate\b/);
  assert.match(value, /\bno-store\b/);
  assert.doesNotMatch(value, /\bs-maxage\b/);
}
async function studentCookies(context) {
  const cookies = await context.cookies(base);
  return Object.fromEntries(cookies.filter(c => ['studentSession', 'studentBrowser'].includes(c.name)).map(c => [c.name, c.value]));
}
async function run() {
  try {
    const [target] = await db.$queryRaw`SELECT current_database() AS name, inet_server_addr() IS NULL AS local_socket`;
    assert.equal(target.name, decodeURIComponent(new URL(dbUrl).pathname.slice(1)));
    assert.equal(target.local_socket, true, 'The test database must use a local Unix socket');
    const tag = randomUUID(), password = randomUUID();
    teacher = await db.teacher.create({ data: { email: 'handoff-' + tag + '@example.invalid', fullName: 'Handoff Test', passwordHash: await bcrypt.hash(password, 10) } });
    grade = await db.gradeLevel.create({ data: { name: 'Handoff ' + tag, normalizedName: 'handoff-' + tag } });
    const classroom = await db.classroom.create({ data: { name: 'Handoff', normalizedName: 'handoff', gradeLevelId: grade.id } });
    do { nisn = String(randomInt(9000000000, 9999999999)); } while (await db.classroomStudent.count({ where: { nisn } }) || await db.studentBrowserLease.count({ where: { nisn } }));
    await db.classroomStudent.create({ data: { classroomId: classroom.id, nisn, name: 'Peserta Uji Handoff' } });
    let accessCode;
    do { accessCode = String(randomInt(100000, 999999)); } while (await db.exam.count({ where: { accessCode } }));
    exam = await db.exam.create({ data: { teacherId: teacher.id, classroomId: classroom.id, title: 'Handoff ' + tag, durationMinutes: 30, accessCode } });

    for (let i = 0; i < 2; i++) browsers.push(await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] }));
    const [a, b] = await Promise.all(browsers.map(browser => browser.newContext({ baseURL: base, reducedMotion: 'reduce' })));
    const staff = await browsers[0].newContext({ baseURL: base });
    const login = await staff.request.post('/api/auth/login', { data: { email: teacher.email, password } });
    assert.equal(login.status(), 200, 'fixture teacher login');
    privateResponse(login);

    for (const context of [a, b]) {
      const page = await context.newPage();
      const landing = await page.goto('/');
      const landingCache = landing.headers()["cache-control"] || "";
      assert.match(landingCache, /\bno-store\b/);
      assert.doesNotMatch(landingCache, /\b(?:public|s-maxage)\b/);
      await page.getByRole('heading', { name: 'Masukkan NISN' }).waitFor({ timeout: 15000 });
      await page.close();
      const initial = await context.request.get('/api/exam-session/waiting?initial=true');
      assert.equal((await initial.json()).data, null);
      privateResponse(initial);
      assert.deepEqual(await studentCookies(context), {});
      for (const path of ['/api/exam-session/check', '/api/exam-session', '/api/student-history']) privateResponse(await context.request.get(path));
    }

    const join = ctx => ctx.request.post('/api/join', { data: { nisn, accessCode } });
    const errorCode = async response => (await response.json()).error?.code;
    const first = await join(a);
    assert.equal(first.status(), 200, 'A initially joins');
    privateResponse(first);
    const student = (await first.json()).data.student;
    const aStart = await studentCookies(a);
    assert.ok(aStart.studentSession && aStart.studentBrowser);

    const blocked = await join(b);
    assert.equal(blocked.status(), 409);
    assert.equal(await errorCode(blocked), 'SESSION_ACTIVE_ELSEWHERE');
    privateResponse(blocked);
    assert.equal((await studentCookies(b)).studentSession, undefined);
    assert.notEqual((await studentCookies(b)).studentBrowser, aStart.studentBrowser);

    const age = async () => {
      const old = new Date(Date.now() - 61_000);
      await db.$transaction([
        db.student.update({ where: { id: student.id }, data: { browserHeartbeatAt: old } }),
        db.studentBrowserLease.update({ where: { nisn }, data: { lastHeartbeatAt: old } }),
      ]);
    };
    const requestTime = async () => {
      const result = await staff.request.get('/api/exams/' + exam.id + '/students');
      assert.equal(result.status(), 200);
      const row = (await result.json()).data.students.find(item => item.id === student.id);
      assert.ok(row?.takeoverRequestedAt);
      return row.takeoverRequestedAt;
    };
    const approve = requestedAt => staff.request.post('/api/exams/' + exam.id + '/students/' + student.id + '/takeover', { data: { requestedAt } });
    await age();
    assert.equal(await errorCode(await join(b)), 'TRANSFER_APPROVAL_REQUIRED');
    assert.equal((await studentCookies(b)).studentSession, undefined);
    const oldRequest = await requestTime();

    const waiting = '/api/exam-session/waiting?initial=true';
    assert.equal((await a.request.get(waiting)).status(), 200, 'A resumes and invalidates pending request');
    assert.equal((await approve(oldRequest)).status(), 409);
    assert.equal(await errorCode(await join(b)), 'SESSION_ACTIVE_ELSEWHERE');

    await age();
    assert.equal(await errorCode(await join(b)), 'TRANSFER_APPROVAL_REQUIRED');
    assert.equal(await errorCode(await approve(oldRequest)), 'SESSION_CHANGED');
    assert.equal((await approve(await requestTime())).status(), 200);
    const frozen = await db.studentBrowserLease.findUniqueOrThrow({ where: { nisn } });
    assert.ok(frozen.transferApprovedUntil && frozen.transferBrowserId);
    assert.equal((await db.student.findUniqueOrThrow({ where: { id: student.id } })).sessionTokenHash, '');
    const historical = await a.request.post('/api/student-history/' + student.id + '/resume');
    assert.equal(historical.status(), 409, 'A cannot bypass approved handoff via history');
    privateResponse(historical);
    assert.equal((await a.request.get(waiting)).status(), 401);

    const [oldJoin, newJoin] = await Promise.all([join(a), join(b)]);
    assert.equal(oldJoin.status(), 409, 'A cannot regain ownership in concurrent rejoin');
    assert.equal(newJoin.status(), 200, 'B consumes approval');
    privateResponse(newJoin);
    const bEnd = await studentCookies(b);
    assert.ok(bEnd.studentSession && bEnd.studentBrowser);
    assert.notEqual(bEnd.studentSession, aStart.studentSession);
    const moved = await db.studentBrowserLease.findUniqueOrThrow({ where: { nisn } });
    assert.equal(moved.ownerBrowserId, frozen.transferBrowserId);
    assert.equal(moved.transferBrowserId, null);
    assert.equal(moved.transferApprovedUntil, null);
    const [old, current] = await Promise.all([a.request.get(waiting), b.request.get(waiting)]);
    assert.equal(old.status(), 401);
    assert.equal(current.status(), 200);
    assert.equal((await current.json()).data.student.id, student.id);
    privateResponse(old);
    privateResponse(current);
    assert.equal((await db.student.count({ where: { examId: exam.id, nisn } })), 1);
    console.log('PASS: 2 browser Chromium, cache no-store, sesi kosong, batas 60 detik, persetujuan batal setelah heartbeat, resume lama ditolak, join bersamaan hanya browser B berhasil.');
  } finally {
    try {
      for (const browser of browsers) await browser.close();
      if (exam) {
        await db.studentBrowserLease.deleteMany({ where: { nisn } });
        await db.proctoringEvent.deleteMany({ where: { examId: exam.id } });
        await db.student.deleteMany({ where: { examId: exam.id } });
        await db.exam.delete({ where: { id: exam.id } });
      }
      if (nisn) await db.browserIdentity.deleteMany({ where: { lastStudentNisn: nisn } });
      if (grade) {
        await db.classroom.deleteMany({ where: { gradeLevelId: grade.id } });
        await db.gradeLevel.delete({ where: { id: grade.id } });
      }
      if (teacher) await db.teacher.delete({ where: { id: teacher.id } });
      console.log('Fixture lokal dibersihkan.');
    } finally { await db.$disconnect(); }
  }
}
run().catch(error => { console.error(error.code || error.name, error.message); process.exitCode = 1; });
