/* Editor and XML controls tested against simulated API responses. */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://localhost:3000';
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  let draftBody = null;
  let imported = false;
  let finishUpload;
  const mediaUrl = '/api/question-banks/media/choice-image';
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lLcAAAAASUVORK5CYII=', 'base64');
  const bank = {
    id: 'bank-1',
    title: 'Aljabar',
    subject: 'Matematika',
    subjectId: 'subject-1',
    subjectFolder: { id: 'subject-1', name: 'Matematika', gradeLevelId: 'grade-1', gradeLevel: { id: 'grade-1', name: 'Tingkat X' } },
    revision: 1,
    _count: { questions: 0 },
    questions: [],
    drafts: [],
  };

  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    let data = [];
    if (url.pathname === '/api/auth/me') {
      data = { id: 'teacher-1', fullName: 'Guru Uji', email: 'guru@example.invalid', role: 'ADMIN', isActive: true };
    } else if (url.pathname === '/api/academic/grade-levels') {
      data = [{ id: 'grade-1', name: 'Tingkat X' }];
    } else if (url.pathname === '/api/academic/classrooms') {
      data = [{ id: 'class-1', name: 'Kelas A', gradeLevelId: 'grade-1' }];
    } else if (url.pathname === '/api/subjects') {
      data = [{ id: 'subject-1', name: 'Matematika', gradeLevelId: 'grade-1', gradeLevel: { id: 'grade-1', name: 'Tingkat X' }, _count: { banks: 1 } }];
    } else if (url.pathname === '/api/question-banks' && req.method() === 'POST') {
      const body = req.postDataJSON();
      data = { id: 'bank-new', title: body.title, subject: body.subject, revision: 1 };
    } else if (url.pathname === '/api/question-banks' && url.searchParams.has('limit')) {
      data = { items: [bank], nextCursor: null };
    } else if (url.pathname === '/api/question-banks/bank-1') {
      data = bank;
    } else if (url.pathname === '/api/question-banks/media' && req.method() === 'POST') {
      await new Promise(resolve => { finishUpload = resolve; });
      data = { url: mediaUrl };
    } else if (url.pathname === mediaUrl) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: image });
    } else if (url.pathname.includes('/drafts') && req.method() === 'POST') {
      draftBody = req.postDataJSON();
      data = { id: 'draft-1', revision: 1 };
    } else if (url.pathname === '/api/question-banks/bank-1/xml') {
      return route.fulfill({ status: 200, contentType: 'application/xml', body: '<?xml version="1.0"?><eduquas-bank version="1"/>' });
    } else if (url.pathname === '/api/question-banks/bank-1/xml/preview') {
      data = {
        title: 'Arsip Aljabar', questionCount: 1, mediaCount: 0, externalMediaCount: 0, warnings: [],
        totalQuestionCount: bank._count.questions,
        bank: { id: bank.id, title: bank.title, revision: bank.revision, subjectId: 'subject-1', gradeLevelId: 'grade-1', subject: 'Matematika', grade: 'X' },
      };
    } else if (url.pathname === '/api/question-banks/bank-1/xml/import') {
      imported = true;
      bank._count.questions = 1;
      data = { alreadyImported: false, questionCount: 1, warnings: [] };
    }
    return route.fulfill({ json: { success: true, data } });
  });

  async function insertEquation(text) {
    await page.getByRole('toolbar', { name: 'Toolbar editor pertanyaan' })
      .getByRole('button', { name: 'Equation', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.matches('.equation-prose math-field'));
    await page.keyboard.type(text);
  }

  try {
    await page.goto(`${origin}/dashboard/bank-soal`);

    // 1. Uji tombol primer "Buat Soal" langsung dari header Bank Soal
    const headerCreateBtn = page.getByRole('button', { name: 'Buat Soal', exact: true });
    await headerCreateBtn.waitFor();
    await headerCreateBtn.click();

    // Verifikasi in-place editor langsung terbuka
    const headingNew = page.locator('#bank-creator-title');
    await headingNew.waitFor();
    assert.ok((await headingNew.innerText()).includes('Bank Soal'));

    // Cek keberadaan input nama bank soal
    const bankTitleInput = page.locator('#new-bank-title');
    await bankTitleInput.waitFor();
    await bankTitleInput.fill('Bank Soal Trigonometri');

    // Cek input isi soal 1 dan tombol compact matematika
    const promptNew = page.getByRole('textbox', { name: 'Isi soal 1' });
    await promptNew.fill('Sederhanakan persamaan ');
    await insertEquation('x+1');

    // Batalkan dan kembali ke daftar bank
    await page.getByRole('button', { name: '← Kembali ke daftar bank soal' }).click();
    await page.locator('.drilldown-card').filter({ hasText: 'Tingkat X' }).first().click();
    await page.getByRole('button', { name: /Matematika/ }).first().click();

    // 2. Pratinjau bank membaca data tersimpan pada halaman khusus.
    await page.getByRole('button', { name: 'Preview', exact: true }).first().click();
    await page.getByRole('heading', { name: 'Aljabar', exact: true }).waitFor();
    await page.goto(`${origin}/dashboard/bank-soal?gradeLevelId=grade-1&subjectId=subject-1`);

    // 3. Uji tombol "Tambah soal" dari baris bank
    await page.getByRole('button', { name: 'Tambah soal' }).first().click();
    const heading = page.locator('#bank-creator-title');
    await heading.waitFor();
    assert.equal(await heading.innerText(), 'Aljabar');

    // Tahap 1: Buat Soal
    const prompt = page.getByRole('textbox', { name: 'Isi soal 1' });
    await prompt.fill('Hitung nilai ');
    await insertEquation('x');

    // Rumus dan gambar masuk ke opsi yang sama, tanpa menimpa ketikan selama unggahan.
    const answer = page.locator('.bank-option-row').filter({ has: page.getByRole('textbox', { name: 'Pilihan jawaban A', exact: true }) });
    const answerText = answer.getByRole('textbox', { name: 'Pilihan jawaban A', exact: true });
    await answerText.fill('Hasilnya ');
    await answerText.press('End');
    await answer.getByRole('button', { name: 'Equation', exact: true }).click();
    const answerFormula = answerText.locator('math-field');
    await answerFormula.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('.bank-answer-editor math-field'));
    await page.keyboard.type('x^2');

    await answer.locator('input[type="file"]').setInputFiles({ name: 'grafik.png', mimeType: 'image/png', buffer: image });
    await page.getByRole('status').filter({ hasText: 'Gambar sedang diunggah' }).waitFor();
    assert.ok(await page.getByRole('button', { name: 'Lanjutkan ke Pratinjau Siswa →' }).isDisabled());
    await page.getByRole('textbox', { name: 'Pilihan jawaban B', exact: true }).fill('Tetap tersimpan');
    await page.getByRole('radio', { name: 'Pilih opsi A sebagai kunci' }).check();
    assert.equal(typeof finishUpload, 'function');
    finishUpload();
    await answer.getByRole('img', { name: 'Gambar pilihan jawaban a' }).waitFor();
    await answer.getByRole('textbox', { name: 'Teks alternatif gambar pilihan jawaban a' }).fill('Grafik pilihan A');

    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await answer.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `Option overflow at ${width}px`);
    }

    // Pindah ke Tahap 2: Pratinjau Siswa
    await page.getByRole('button', { name: 'Lanjutkan ke Pratinjau Siswa →' }).click();
    await page.getByRole('heading', { name: 'Pratinjau Lembar Soal Siswa' }).waitFor();
    await page.getByRole('img', { name: 'Grafik pilihan A' }).waitFor();

    // Pindah ke Tahap 3: Konfirmasi Unggah
    await page.getByRole('button', { name: 'Lanjutkan ke Konfirmasi Unggah →' }).click();
    await page.getByRole('heading', { name: 'Konfirmasi Unggah Bank Soal' }).waitFor();

    // Simpan draf di Tahap 3
    await page.getByRole('button', { name: 'Simpan Draf' }).click();
    await page.waitForFunction(() => !!localStorage.getItem('eduquas:bank-draft:teacher-1:bank-1'));
    assert.ok(draftBody && JSON.stringify(draftBody.questions[0].content).includes('equation'));
    const [answerA, answerB] = draftBody.questions[0].options;
    assert.equal(draftBody.questions[0].correctAnswer, 'A');
    assert.equal(answerA.imageUrl, mediaUrl);
    assert.equal(answerA.imageAlt, 'Grafik pilihan A');
    assert.equal(answerA.text, 'Hasilnya $x^2$');
    assert.equal(answerA.content.content[0].content[1].type, 'equation');
    assert.equal(answerB.text, 'Tetap tersimpan');

    // Kembali ke daftar bank soal
    await page.getByRole('button', { name: '← Kembali ke daftar bank soal' }).click();

    // 4. Ekspor & Impor XML
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Ekspor XML' }).click();
    const file = await downloading;
    const target = '/tmp/eduquas-bank-ui-test.xml';
    await file.saveAs(target);

    await page.locator('input[type=file][accept^=".xml"]').first().setInputFiles(target);
    const preview = page.getByRole('dialog', { name: 'Preview impor XML' });
    await preview.getByText(/Tujuan: Tingkat X · Matematika · Aljabar/).waitFor();
    await preview.getByRole('button', { name: 'Tambahkan 1 soal' }).click();
    await page.getByText('1 soal berhasil ditambahkan ke Aljabar.').waitFor();
    await page.getByRole('link', { name: 'Lihat bank' }).waitFor();
    assert.equal(imported, true);
    assert.deepEqual(errors, []);

    console.log('PASS: header Buat Soal CTA, in-place 3-step bank question editor, formula insertion, saved preview, and XML controls');
  } finally {
    await context.close();
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
