/* Admin student database flows with controlled APIs; no database fixtures are changed. */
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const origin = process.env.EDUQUAS_TEST_FRONTEND_URL || 'http://localhost:3000';
const executablePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const grades = [{ id: 'grade-1', name: 'X', isArchived: false }, { id: 'grade-2', name: 'XI', isArchived: false }];
const classes = [
  { id: 'class-1', name: 'X-1', gradeLevelId: 'grade-1', isArchived: false, gradeLevel: { id: 'grade-1', name: 'X', isArchived: false }, _count: { students: 2, exams: 0 }, exams: [], upcomingExam: null },
  { id: 'class-2', name: 'X-2', gradeLevelId: 'grade-1', isArchived: false, gradeLevel: { id: 'grade-1', name: 'X', isArchived: false }, _count: { students: 0, exams: 0 }, exams: [], upcomingExam: null },
  { id: 'class-3', name: 'XI-1', gradeLevelId: 'grade-2', isArchived: false, gradeLevel: { id: 'grade-2', name: 'XI', isArchived: false }, _count: { students: 0, exams: 0 }, exams: [], upcomingExam: null },
];
const initialStudents = [
  { id: 'student-1', nisn: '1234567890', name: 'Alya Putri', classroomId: 'class-1', classroomName: 'X-1', classroomArchived: false, gradeLevelId: 'grade-1', gradeLevelName: 'X', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
  { id: 'student-2', nisn: '1234567891', name: 'Bima Putra', classroomId: 'class-1', classroomName: 'X-1', classroomArchived: false, gradeLevelId: 'grade-1', gradeLevelName: 'X', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
];

async function setup(browser, role, width = 1440) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const calls = [];
  const errors = [];
  let students = initialStudents.map(row => ({ ...row }));
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/socket.io/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    calls.push({ path: url.pathname, query: url.search, method, body: request.postData() });
    let data = [];

    if (url.pathname === '/api/auth/me') data = { id: `${role.toLowerCase()}-1`, fullName: role === 'ADMIN' ? 'Administrator Uji' : 'Guru Uji', email: `${role.toLowerCase()}@example.invalid`, role, isActive: true };
    else if (url.pathname === '/api/admin/students' && method === 'GET') {
      const search = (url.searchParams.get('search') || '').toLowerCase();
      const gradeId = url.searchParams.get('gradeLevelId');
      const classroomId = url.searchParams.get('classroomId');
      const filtered = students.filter(student => (!search || student.name.toLowerCase().includes(search) || student.nisn.includes(search)) && (!gradeId || student.gradeLevelId === gradeId) && (!classroomId || student.classroomId === classroomId));
      const pageNumber = Number(url.searchParams.get('page') || 1);
      const limit = Number(url.searchParams.get('limit') || 25);
      data = {
        data: filtered.slice((pageNumber - 1) * limit, pageNumber * limit),
        meta: { total: filtered.length, page: pageNumber, limit, totalPages: Math.ceil(filtered.length / limit) },
        summary: { totalStudents: students.length, activeClassrooms: 3, emptyClassrooms: 1 },
      };
    } else if (url.pathname === '/api/admin/students' && method === 'POST') {
      const body = request.postDataJSON();
      let added = 0;
      for (const row of body.students) {
        if (students.some(student => student.classroomId === row.classroomId && student.nisn === row.nisn)) continue;
        const classroom = classes.find(item => item.id === row.classroomId);
        students.push({ id: `student-${Date.now()}-${row.nisn}`, ...row, classroomName: classroom.name, classroomArchived: false, gradeLevelId: classroom.gradeLevelId, gradeLevelName: classroom.gradeLevel.name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        added += 1;
      }
      data = { added, skipped: body.students.length - added };
    } else if (/^\/api\/admin\/students\/[^/]+$/.test(url.pathname) && method === 'PUT') {
      const id = url.pathname.split('/').at(-1);
      const body = request.postDataJSON();
      const student = students.find(item => item.id === id);
      const classroom = classes.find(item => item.id === (body.classroomId || student.classroomId));
      Object.assign(student, body, { classroomName: classroom.name, gradeLevelId: classroom.gradeLevelId, gradeLevelName: classroom.gradeLevel.name, updatedAt: new Date().toISOString() });
      data = student;
    } else if (/^\/api\/admin\/students\/[^/]+$/.test(url.pathname) && method === 'DELETE') {
      const id = url.pathname.split('/').at(-1);
      students = students.filter(item => item.id !== id);
      data = { deleted: true };
    } else if (url.pathname === '/api/academic/grade-levels') data = grades;
    else if (url.pathname === '/api/academic/classrooms') data = classes.map(classroom => ({ ...classroom, _count: { ...classroom._count, students: students.filter(student => student.classroomId === classroom.id).length } }));
    else if (url.pathname === '/api/academic/classrooms/class-1/students/template') {
      return route.fulfill({ status: 200, body: 'mock-xlsx', headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': 'attachment; filename="template_siswa_X-1.xlsx"' } });
    } else if (/^\/api\/academic\/classrooms\/[^/]+\/students$/.test(url.pathname) && method === 'POST') {
      data = { rows: [{ nisn: '2222222222', name: 'Citra Lestari' }, { nisn: '3333333333', name: 'Dimas Pratama' }], issues: [{ row: 4, message: 'NISN harus terdiri dari 10 angka' }], validCount: 2 };
    } else if (/^\/api\/academic\/classrooms\/[^/]+\/students$/.test(url.pathname) && method === 'PUT') {
      const classroomId = url.pathname.split('/')[4];
      const body = request.postDataJSON();
      const classroom = classes.find(item => item.id === classroomId);
      let added = 0;
      let updated = 0;
      for (const row of body.students) {
        const existing = students.find(student => student.classroomId === classroomId && student.nisn === row.nisn);
        if (existing) { existing.name = row.name; updated += 1; }
        else {
          students.push({ id: `student-${Date.now()}-${row.nisn}`, ...row, classroomId, classroomName: classroom.name, classroomArchived: false, gradeLevelId: classroom.gradeLevelId, gradeLevelName: classroom.gradeLevel.name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
          added += 1;
        }
      }
      data = { saved: body.students.length, added, updated };
    } else if (url.pathname === '/api/exams') data = [];
    else if (url.pathname === '/api/dashboard/overview') data = { waiting: 0, ungraded: 0, activeCount: 0, exams: [] };
    else if (url.pathname === '/api/subjects') data = [];
    else if (url.pathname === '/api/question-banks') data = { items: [], nextCursor: null };
    else if (url.pathname === '/api/dashboard/results/facets') data = { subject: [], className: [], period: [], category: [] };
    else if (url.pathname === '/api/admin/teachers') data = { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 0 } };

    return route.fulfill({ json: { success: true, data } });
  });
  return { context, page, calls, errors };
}

async function checkNoHorizontalOverflow(page, width) {
  const metrics = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  assert.ok(metrics.content <= metrics.viewport, `${width}px overflow: ${metrics.content}px > ${metrics.viewport}px`);
}

(async () => {
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  try {
    const admin = await setup(browser, 'ADMIN');
    const { page, context, calls, errors } = admin;
    await page.goto(`${origin}/dashboard/siswa`);
    await page.getByRole('heading', { name: 'Database Siswa', exact: true }).waitFor();
    await page.getByRole('link', { name: 'Database Siswa' }).waitFor();
    await page.getByText('Alya Putri').waitFor();

    await page.keyboard.press('Control+k');
    const searchDialog = page.getByRole('dialog', { name: 'Cari' });
    await searchDialog.getByRole('link', { name: 'Database Siswa' }).waitFor();
    await page.keyboard.press('Escape');
    await searchDialog.waitFor({ state: 'hidden' });

    const filterSelects = page.locator('.student-filter-bar select');
    await filterSelects.nth(0).selectOption('grade-1');
    const classFilter = filterSelects.nth(1);
    const classOptions = await classFilter.locator('option').allTextContents();
    assert.ok(classOptions.some(option => option.startsWith('X-1')));
    assert.ok(classOptions.some(option => option.startsWith('X-2')));
    assert.equal(classOptions.some(option => option.startsWith('XI-1')), false);
    await page.getByRole('button', { name: 'Reset filter' }).click();

    await page.getByLabel('Cari nama atau NISN').fill('Alya');
    await page.getByText('Alya Putri').waitFor();
    await page.getByLabel('Cari nama atau NISN').fill('tidak ada');
    await page.getByRole('heading', { name: 'Siswa tidak ditemukan' }).waitFor();
    await page.getByRole('button', { name: 'Reset filter' }).click();
    await page.getByText('Alya Putri').waitFor();

    const addTrigger = page.getByRole('button', { name: 'Tambah siswa' }).first();
    await addTrigger.click();
    const addDialog = page.getByRole('dialog', { name: 'Tambah siswa' });
    await page.keyboard.press('Escape');
    await addDialog.waitFor({ state: 'hidden' });
    assert.equal(await addTrigger.evaluate(element => document.activeElement === element), true, 'closing dialog restores focus to its trigger');
    await addTrigger.click();
    await addDialog.getByLabel('Tingkat baris 1').selectOption('grade-1');
    await addDialog.getByLabel('Kelas baris 1').selectOption('class-1');
    await addDialog.getByLabel('NISN baris 1').fill('123');
    await addDialog.getByLabel('Nama siswa baris 1').fill('Eka Saputra');
    await addDialog.getByRole('button', { name: 'Simpan 1 siswa' }).click();
    await addDialog.getByText('NISN harus 10 angka.').waitFor();
    await addDialog.getByLabel('NISN baris 1').fill('4444444444');
    await addDialog.getByRole('button', { name: 'Tambah baris' }).click();
    await addDialog.getByLabel('NISN baris 2').evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'NISN\tNama Siswa\tTingkat\tKelas\r\n0123456789\t"Fajar Pratama"\tXI\tXI-1\r\n0123456790\tGita Putri\tXI\tKelas salah');
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    });
    assert.equal(await addDialog.getByLabel('NISN baris 2').inputValue(), '0123456789');
    assert.equal(await addDialog.getByLabel('Kelas baris 2').inputValue(), 'class-3');
    await addDialog.getByText('Tidak ditemukan: Kelas salah').waitFor({ state: 'attached' });
    await addDialog.getByRole('button', { name: 'Simpan 3 siswa' }).click();
    await addDialog.getByText('Periksa data di baris 3 sebelum menyimpan.').waitFor();
    await addDialog.getByLabel('Kelas baris 3').selectOption('class-3');
    await addDialog.getByRole('button', { name: 'Simpan 3 siswa' }).click();
    await page.getByText('Eka Saputra').waitFor();
    await page.getByText('Fajar Pratama').waitFor();
    const added = calls.find(call => call.path === '/api/admin/students' && call.method === 'POST');
    assert.deepEqual(JSON.parse(added.body).students.map(row => [row.nisn, row.classroomId]), [
      ['4444444444', 'class-1'], ['0123456789', 'class-3'], ['0123456790', 'class-3'],
    ]);

    await page.getByRole('button', { name: 'Ubah' }).first().click();
    const editDialog = page.getByRole('dialog', { name: 'Ubah data siswa' });
    await editDialog.getByLabel('Kelas').selectOption('class-2');
    await editDialog.getByLabel('Nama siswa').fill('Alya Rahma');
    await editDialog.getByRole('button', { name: 'Simpan perubahan' }).click();
    await page.getByText('Alya Rahma').waitFor();
    assert.ok(calls.some(call => call.path === '/api/admin/students/student-1' && call.method === 'PUT'));

    await page.getByRole('button', { name: 'Hapus' }).first().click();
    const deleteDialog = page.getByRole('dialog', { name: 'Hapus siswa?' });
    await deleteDialog.getByText('Alya Rahma').waitFor();
    await deleteDialog.getByRole('button', { name: 'Hapus siswa' }).click();
    await page.getByRole('rowheader', { name: 'Alya Rahma' }).waitFor({ state: 'detached' });

    await page.getByRole('button', { name: 'Impor Excel' }).first().click();
    const importDialog = page.getByRole('dialog', { name: 'Impor siswa dari Excel' });
    await importDialog.getByLabel('Tingkat').selectOption('grade-1');
    await importDialog.getByLabel('Kelas tujuan').selectOption('class-1');
    const downloadPromise = page.waitForEvent('download');
    await importDialog.getByRole('button', { name: 'Unduh template Excel' }).click();
    assert.equal((await downloadPromise).suggestedFilename(), 'template_siswa_X-1.xlsx');
    await importDialog.locator('input[type="file"]').setInputFiles({ name: 'daftar.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('mock') });
    await importDialog.getByText('2 baris valid').waitFor();
    await importDialog.getByText('Baris 4: NISN harus terdiri dari 10 angka').waitFor();
    await importDialog.getByRole('button', { name: 'Simpan 2 siswa ke kelas' }).click();
    await page.getByText('Citra Lestari').waitFor();
    await page.getByText('Dimas Pratama').waitFor();
    assert.ok(calls.some(call => call.path === '/api/academic/classrooms/class-1/students' && call.method === 'POST'));
    assert.ok(calls.some(call => call.path === '/api/academic/classrooms/class-1/students' && call.method === 'PUT'));

    await page.setViewportSize({ width: 320, height: 800 });
    await addTrigger.click();
    await addDialog.getByRole('table').waitFor();
    await checkNoHorizontalOverflow(page, 320);
    await page.keyboard.press('Escape');
    await addDialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Impor Excel' }).first().click();
    const narrowImportDialog = page.getByRole('dialog', { name: 'Impor siswa dari Excel' });
    await narrowImportDialog.waitFor();
    await checkNoHorizontalOverflow(page, 320);
    await page.keyboard.press('Escape');
    await narrowImportDialog.waitFor({ state: 'hidden' });

    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await checkNoHorizontalOverflow(page, width);
    }

    const teacher = await setup(browser, 'TEACHER');
    await teacher.page.goto(`${origin}/dashboard`);
    assert.equal(await teacher.page.getByRole('link', { name: 'Database Siswa' }).count(), 0);
    await teacher.page.goto(`${origin}/dashboard/siswa`);
    await teacher.page.getByText('Bagian ini hanya tersedia untuk administrator.').waitFor();

    const academic = await setup(browser, 'ADMIN');
    await academic.page.goto(`${origin}/dashboard/kelas-mapel?gradeLevelId=grade-1&classroomId=class-1`);
    await academic.page.getByRole('heading', { name: 'Ujian Kelas X-1' }).waitFor();
    assert.equal(await academic.page.getByRole('heading', { name: 'Daftar Siswa' }).count(), 0);
    assert.equal(await academic.page.getByText('Impor Excel', { exact: true }).count(), 0);

    assert.deepEqual(errors, []);
    assert.deepEqual(teacher.errors, []);
    assert.deepEqual(academic.errors, []);
    await context.close();
    await teacher.context.close();
    await academic.context.close();
    process.stdout.write('students-database: admin CRUD/import, quick search, cascading filters, teacher RBAC, class page cleanup, dialog focus, and 320–1440px overflow checks passed\n');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
