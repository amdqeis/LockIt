const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://localhost:3000';
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);

  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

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

    // Klik Buat Soal untuk membuka editor
    const headerCreateBtn = page.getByRole('button', { name: 'Buat Soal', exact: true });
    await headerCreateBtn.waitFor({ state: 'visible' });
    await headerCreateBtn.click();

    const title = page.locator('#bank-creator-title');
    await title.waitFor();

    const prompt = page.getByRole('textbox', { name: 'Isi soal 1' });
    await prompt.waitFor();
    assert.match(await prompt.getAttribute('data-placeholder'), /mulai mengetik soal/);
    assert.match(await prompt.evaluate(el => getComputedStyle(el, '::before').content), /mulai mengetik soal/);
    await prompt.click();
    await page.keyboard.type('Hitung ');
    await page.getByRole('toolbar', { name: 'Toolbar editor pertanyaan' })
      .getByRole('button', { name: 'Equation', exact: true }).click();

    const formula = prompt.locator('.equation-math-box.is-inline math-field');
    await formula.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.equation-prose math-field'));
    const ribbon = page.getByRole('region', { name: 'Simbol rumus' });
    await ribbon.getByRole('button', { name: 'Logaritma berbasis', exact: true }).click();
    assert.equal(await prompt.locator('math-field').count(), 1);
    assert.match(await formula.evaluate(el => el.value), /\\log.*\\placeholder/);
    await page.keyboard.type('2');
    await page.keyboard.press('Tab');
    await page.keyboard.type('8');
    const completed = await formula.evaluate(el => el.value);
    assert.match(completed, /\\log_\{?2/);
    assert.match(completed, /8/);
    assert.doesNotMatch(completed, /\\placeholder/);

    await page.getByRole('toolbar', { name: 'Toolbar editor pertanyaan' })
      .getByRole('button', { name: 'Tampilkan simbol rumus' }).click();
    await ribbon.waitFor({ state: 'hidden' });
    assert.equal(await formula.evaluate(el => el.value), completed);
    assert.deepEqual(errors, []);
    console.log('PASS: direct inline editing and logarithm templates in a collapsible symbol ribbon');

  } finally {
    await context.close();
    await browser.close();
  }
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
