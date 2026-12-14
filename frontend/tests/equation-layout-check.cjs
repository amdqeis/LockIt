const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://localhost:3000';
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 320, height: 850 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const bank = {
    id: 'bank-1',
    title: 'Aljabar',
    subject: 'Matematika',
    subjectId: 'subject-1',
    revision: 1,
    _count: { questions: 0 },
    questions: [],
    drafts: [],
  };

  await page.route('**/api/**', route => {
    const req = route.request();
    const url = new URL(req.url());
    let data = [];
    if (url.pathname === '/api/auth/me') {
      data = { id: 'teacher-1', fullName: 'Guru Uji', email: 'guru@example.invalid', role: 'ADMIN', isActive: true };
    } else if (url.pathname === '/api/subjects') {
      data = [{ id: 'subject-1', name: 'Matematika', _count: { banks: 1 } }];
    } else if (url.pathname === '/api/question-banks' && url.searchParams.has('limit')) {
      data = { items: [bank], nextCursor: null };
    } else if (url.pathname === '/api/question-banks/bank-1') {
      data = bank;
    }
    return route.fulfill({ json: { success: true, data } });
  });

  try {
    await page.goto(`${origin}/dashboard/bank-soal`);

    // Buka editor bank soal
    await page.getByRole('button', { name: 'Buat Soal', exact: true }).click();
    await page.locator('#bank-creator-title').waitFor();

    const toolbar = page.getByRole('toolbar', { name: 'Toolbar editor pertanyaan' });
    await toolbar.getByRole('button', { name: 'Tampilkan simbol rumus' }).click();
    const ribbon = page.getByRole('region', { name: 'Simbol rumus' });
    await ribbon.getByRole('button', { name: 'Fungsi', exact: true }).click();
    await ribbon.getByRole('button', { name: 'Logaritma natural', exact: true }).waitFor();
    await ribbon.getByRole('button', { name: 'Kurung dan matriks', exact: true }).click();
    const matrix = ribbon.getByRole('button', { name: 'Matriks 2 × 2' });
    assert.equal(await matrix.locator('.katex-error').count(), 0);
    await ribbon.getByRole('button', { name: 'Simbol', exact: true }).click();
    assert.ok(await ribbon.locator('.bank-formula-symbols button').count() >= 25);
    assert.equal(await page.locator('.equation-math-box').count(), 0);

    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 850 });
      assert.ok(await ribbon.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `Ribbon overflow at ${width}px`);
      assert.ok(await ribbon.evaluate(el => el.clientHeight <= 80), `Ribbon too tall at ${width}px`);
    }

    await ribbon.getByRole('button', { name: 'Rumus pada baris terpisah' }).click();
    const formula = page.locator('.equation-math-box.is-block math-field');
    await formula.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.equation-math-box.is-block math-field'));
    await ribbon.getByRole('button', { name: 'Tak hingga', exact: true }).click();
    assert.equal(await formula.evaluate(el => el.value), '\\infty');
    assert.deepEqual(errors, []);
    console.log('PASS: compact symbol groups, block insertion, and ribbon dimensions from 320px to 1440px');

  } finally {
    await context.close();
    await browser.close();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});

