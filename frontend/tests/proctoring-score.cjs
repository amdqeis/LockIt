const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://localhost:3000';

(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const students = [
      { id: 'wrong', name: 'All Wrong', status: 'submitted', score: 0, earnedPoints: 0, totalPoints: 10 },
      { id: 'partial', name: 'Weighted Partial', status: 'submitted', score: 37.5, earnedPoints: 3.75, totalPoints: 10 },
      { id: 'manual', name: 'Manual Pending', status: 'submitted', score: 50, earnedPoints: 5, totalPoints: 10, pendingManualCount: 1 },
      { id: 'missing', name: 'Unavailable Score', status: 'submitted', score: null },
      { id: 'active', name: 'Still Working', status: 'active', score: null },
    ].map(s => ({ nisn: s.id, isLocked: false, answeredCount: 2, totalQuestions: 2, violationCount: 0, violationCycleCount: 0, ...s }));
    await page.route('**/socket.io/**', route => route.abort());
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      let data = {};
      if (path === '/api/auth/me') data = { id: 't1', fullName: 'Teacher', role: 'ADMIN', isActive: true };
      if (path === '/api/exams/exam-1/dashboard') data = {
        exam: { id: 'exam-1', title: 'Score regression', accessCode: 'TEST', status: 'active', startTime: new Date().toISOString(), endTime: null },
        overview: { waitingCount: 0, activeCount: 1, submittedCount: 4, lockedCount: 0 }, serverTime: new Date().toISOString(),
      };
      if (path === '/api/exams/exam-1/students') data = { students, totalStudents: students.length, totalPages: 1 };
      return route.fulfill({ json: { success: true, data } });
    });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`${origin}/dashboard/monitoring?exam=exam-1`);
      const card = name => page.locator('.proctor-student-card').filter({ has: page.locator('strong', { hasText: name }) });
      await card('All Wrong').waitFor();
      assert.equal(await card('All Wrong').locator('.proctor-completed-score').innerText(), 'Score: 0% (0 / 10 points)');
      assert.equal(await card('All Wrong').locator('.proctor-grade-badge').innerText(), 'D');
      assert.equal(await card('Weighted Partial').locator('.proctor-completed-score').innerText(), 'Score: 37.5% (3.75 / 10 points)');
      assert.match(await card('Manual Pending').innerText(), /Provisional score: 50%/);
      assert.match(await card('Manual Pending').innerText(), /1 question\(s\) awaiting manual grading/);
      assert.equal(await card('Manual Pending').locator('.proctor-grade-badge').innerText(), '—');
      assert.equal(await card('Unavailable Score').locator('.proctor-completed-score').innerText(), 'Score: —');
      assert.equal(await card('Still Working').locator('.proctor-completed-box').count(), 0);
      assert.equal(await page.locator('[title="Progres nilai"]').count(), 0);
      assert.equal(await page.locator('.proctor-card-metrics').first().locator('.proctor-card-metric-item').count(), 2);
      assert.match(await page.locator('.proctor-metric-card').filter({ hasText: 'Average Score (page)' }).innerText(), /29.2%/);
      await page.screenshot({ path: `/tmp/eduquas-proctoring-score-${width}.png`, fullPage: true });
      console.log(`PASS ${width}px: actual scores, zero, partial credit, pending manual, missing score and removed trophy metric`);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
