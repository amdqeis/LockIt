import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";

const enabled = process.env.EDUQUAS_TEMP_DB_TEST === "1" && process.env.DATABASE_URL?.startsWith("postgresql://key@127.0.0.1:15437/") && !!process.env.EDUQUAS_QUESTION_MEDIA_DIR;
test("XML bank roundtrip, atomic import and compatibility on isolated PostgreSQL", { skip: !enabled }, async t => {
  Object.assign(process.env, { NODE_ENV: "test" });
  process.env.JWT_ACCESS_SECRET = "xml-test-access";
  process.env.JWT_REFRESH_SECRET = "xml-test-refresh";
  process.env.STUDENT_SESSION_SECRET = "xml-test-student";
  const [{ prisma }, { generateAccessToken }, exporter, preview, importer, xml, { bankQuestionData }] = await Promise.all([
    import("@/lib/prisma"), import("@/lib/auth"), import("@/app/api/question-banks/[id]/xml/route"), import("./preview/route"), import("./import/route"), import("@/lib/question-bank-xml"), import("@/lib/question-bank"),
  ]);
  const directory = process.env.EDUQUAS_QUESTION_MEDIA_DIR!;
  await mkdir(directory, { recursive: true });
  const teacher = await prisma.teacher.create({ data: { email: `${randomUUID()}@example.invalid`, fullName: "Guru Uji XML", passwordHash: "test-only" } });
  const other = await prisma.teacher.create({ data: { email: `${randomUUID()}@example.invalid`, fullName: "Guru Lain", passwordHash: "test-only" } });
  const headers = (owner = teacher) => ({ Authorization: `Bearer ${generateAccessToken({ teacherId: owner.id, email: owner.email, fullName: owner.fullName, role: owner.role, sessionVersion: owner.sessionVersion })}` });
  const form = (bytes: Uint8Array, subjectId?: string) => { const value = new FormData(); value.append("file", new File([new Uint8Array(bytes)], "bank.xml", { type: "application/xml" })); if (subjectId) value.append("subjectId", subjectId); return value; };
  const request = (body: FormData, owner = teacher) => new NextRequest("http://localhost/api/xml", { method: "POST", headers: headers(owner), body });
  const check = async (response: Response, status: number) => { const body = await response.json(); assert.equal(response.status, status, JSON.stringify(body)); return body.data; };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ZkAAAAASUVORK5CYII=", "base64");
  const grade = await prisma.gradeLevel.create({ data: { name: "X", normalizedName: `xml-${randomUUID()}` } });
  const source = await prisma.subject.create({ data: { name: "Matematika", gradeLevelId: grade.id, normalizedName: `source-${randomUUID()}` } });
  const target = await prisma.subject.create({ data: { name: "Fisika", gradeLevelId: grade.id, normalizedName: `target-${randomUUID()}` } });
  const bank = await prisma.questionBank.create({ data: { title: "Aljabar & Geometri", description: "Arsip XML", subject: source.name, subjectId: source.id, createdBy: teacher.id, updatedBy: teacher.id } });
  const filename = `${randomUUID()}.png`;
  await writeFile(path.join(directory, filename), png);
  const media = await prisma.questionBankMedia.create({ data: { filename, mimeType: "image/png", size: png.length, uploadedBy: teacher.id } });
  const mediaUrl = `/api/question-banks/media/${media.id}`;
  const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "equation", attrs: { latex: "x^2" } }] }] };
  const raw = { type: "multi_select", questionText: "$x^2$", content, imageUrl: mediaUrl, imageAlt: "Grafik", options: [{ id: "AA", label: "AA", text: "0", imageUrl: mediaUrl, imageAlt: "Pilihan nol", content }, { id: "BB", label: "BB", text: "false" }], correctAnswers: ["AA", "BB"], points: 10, hint: "Gunakan pangkat", hintContent: content };
  const samples = [raw, { ...raw, type: "single_choice", correctAnswer: "AA", correctAnswers: null }, { ...raw, type: "latex", correctAnswer: "BB", correctAnswers: null }, { ...raw, type: "short_answer", options: [], correctAnswer: null, correctAnswers: null, content: null, hintContent: null }];
  const records = xml.materializeBankXml({ title: bank.title, questions: samples, media: {}, warnings: [] }, { [mediaUrl]: mediaUrl });
  await prisma.bankQuestion.createMany({ data: records.map((q, orderIndex) => ({ ...bankQuestionData(q), bankId: bank.id, orderIndex })) });
  let bytes: Buffer;
  let importedId: string;
  try {
    const exported = await exporter.GET(new NextRequest("http://localhost/api/export", { headers: headers() }), { params: Promise.resolve({ id: bank.id }) });
    assert.equal(exported.status, 200); bytes = Buffer.from(await exported.arrayBuffer());
    const archive = xml.validateBankXml(bytes);
    await t.test("export validates; import saves all types with new image IDs and no draft", async () => {
      const inspected = await check(await preview.POST(request(form(bytes))), 200);
      assert.equal(inspected.questionCount, 4); assert.equal(inspected.mediaCount, 1); assert.equal(inspected.externalMediaCount, 0);
      const result = await check(await importer.POST(request(form(bytes, target.id))), 201);
      importedId = result.bankId;
      assert.equal(result.draftId, null); assert.equal(result.draftOwnedByCaller, false); assert.equal(result.questionCount, 4);
      const saved = await prisma.questionBank.findUniqueOrThrow({ where: { id: importedId }, include: { questions: { orderBy: { orderIndex: "asc" } }, drafts: true } });
      assert.equal(saved.drafts.length, 0); assert.equal(saved.description, bank.description); assert.equal(saved.subjectId, target.id);
      assert.deepEqual(saved.questions.map(q => q.type), samples.map(q => q.type));
      assert.deepEqual(saved.questions[0].content, content); assert.deepEqual(saved.questions[0].correctAnswers, ["AA", "BB"]);
      assert.equal(saved.questions[3].content, null); assert.equal(saved.questions[3].hintContent, null);
      assert.notEqual(saved.questions[0].imageUrl, mediaUrl);
      const image = await prisma.questionBankMedia.findUniqueOrThrow({ where: { id: saved.questions[0].imageUrl!.split("/").pop() } });
      assert.deepEqual(await readFile(path.join(directory, image.filename)), png);
      assert.equal((saved.questions[0].options as { imageUrl: string }[])[0].imageUrl, saved.questions[0].imageUrl);
      const again = await exporter.GET(new NextRequest("http://localhost/api/export", { headers: headers() }), { params: Promise.resolve({ id: saved.id }) });
      assert.equal(again.status, 200);
      const reexported = xml.validateBankXml(Buffer.from(await again.arrayBuffer()));
      const normalized = xml.materializeBankXml(reexported, { [saved.questions[0].imageUrl!]: mediaUrl });
      assert.deepEqual(normalized.map(bankQuestionData), records.map(bankQuestionData));
    });
    await t.test("duplicate import preserves edits and does not expose unrelated drafts", async () => {
      const q = await prisma.bankQuestion.findFirstOrThrow({ where: { bankId: importedId } });
      await prisma.bankQuestion.update({ where: { id: q.id }, data: { questionText: "Perubahan guru" } });
      await prisma.questionBankDraft.create({ data: { bankId: importedId, createdBy: other.id, updatedBy: other.id, content: { questions: [] } } });
      const result = await check(await importer.POST(request(form(bytes, target.id), other)), 200);
      assert.equal(result.bankId, importedId); assert.equal(result.draftId, null); assert.equal(result.alreadyImported, true);
      assert.equal((await prisma.bankQuestion.findUniqueOrThrow({ where: { id: q.id } })).questionText, "Perubahan guru");
      assert.equal(await prisma.bankQuestion.count({ where: { bankId: importedId } }), 4);
    });
    await t.test("concurrent imports create one bank and one copy of each media", async () => {
      const concurrent = xml.makeBankXml({ ...archive, title: "Concurrent" });
      const before = (await readdir(directory)).length;
      const responses = await Promise.all([teacher, other].map(owner => importer.POST(request(form(concurrent, target.id), owner))));
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
      const results = await Promise.all(responses.map(r => r.json()));
      assert.equal(results[0].data.bankId, results[1].data.bankId);
      assert.equal((await readdir(directory)).length, before + 1);
    });
    await t.test("old draft ownership, empty imported banks and moved destinations", async () => {
      const oldBytes = xml.makeBankXml({ ...archive, title: "Legacy draft" });
      const importKey = createHash("sha256").update(target.id).update(oldBytes).digest("hex");
      const old = await prisma.questionBank.create({ data: { title: "Legacy draft", subject: target.name, subjectId: target.id, importKey, createdBy: teacher.id, updatedBy: teacher.id } });
      const draft = await prisma.questionBankDraft.create({ data: { bankId: old.id, createdBy: teacher.id, updatedBy: teacher.id, content: { questions: [] } } });
      const owner = await check(await importer.POST(request(form(oldBytes, target.id))), 200);
      assert.equal(owner.draftId, draft.id); assert.equal(owner.draftOwnedByCaller, true);
      const stranger = await check(await importer.POST(request(form(oldBytes, target.id), other)), 200);
      assert.equal(stranger.draftOwnedByCaller, false); assert.equal(await prisma.bankQuestion.count({ where: { bankId: old.id } }), 0);
      await prisma.questionBankDraft.delete({ where: { id: draft.id } });
      await check(await importer.POST(request(form(oldBytes, target.id))), 409);
      await prisma.questionBank.update({ where: { id: importedId }, data: { subjectId: source.id } });
      await check(await importer.POST(request(form(bytes, target.id))), 409);
      await prisma.questionBank.update({ where: { id: importedId }, data: { subjectId: target.id } });
    });
    await t.test("export rejects invalid saved questions and missing media; write failures leave no bank", async () => {
      const q = await prisma.bankQuestion.findFirstOrThrow({ where: { bankId: bank.id }, orderBy: { orderIndex: "asc" } });
      await prisma.bankQuestion.update({ where: { id: q.id }, data: { correctAnswers: ["missing"] } });
      try {
        const rejected = await exporter.GET(new NextRequest("http://localhost/api/export", { headers: headers() }), { params: Promise.resolve({ id: bank.id }) });
        const body = await rejected.json(); assert.equal(rejected.status, 400); assert.match(body.error.message, /Soal nomor 1/);
      } finally { await prisma.bankQuestion.update({ where: { id: q.id }, data: { correctAnswers: ["AA", "BB"] } }); }
      await prisma.questionBankMedia.update({ where: { id: media.id }, data: { filename: `${randomUUID()}.png` } });
      try {
        const rejected = await exporter.GET(new NextRequest("http://localhost/api/export", { headers: headers() }), { params: Promise.resolve({ id: bank.id }) });
        const body = await rejected.json(); assert.equal(rejected.status, 400); assert.match(body.error.message, /Soal nomor 1/);
      } finally { await prisma.questionBankMedia.update({ where: { id: media.id }, data: { filename } }); }
      const blocked = path.join(directory, `blocked-${randomUUID()}`);
      await writeFile(blocked, "not a directory");
      const before = await prisma.questionBank.count();
      process.env.EDUQUAS_QUESTION_MEDIA_DIR = blocked;
      try { await check(await importer.POST(request(form(xml.makeBankXml({ ...archive, title: "Write failure" }), target.id))), 500); }
      finally { process.env.EDUQUAS_QUESTION_MEDIA_DIR = directory; await unlink(blocked); }
      assert.equal(await prisma.questionBank.count(), before);
    });
    await t.test("failed transaction removes new files and rolls back bank and media records", async () => {
      const invalid = xml.makeBankXml({ ...archive, title: "Rollback", questions: [{ ...raw, questionText: "Reject XML import" }] });
      const beforeFiles = (await readdir(directory)).length;
      const beforeMedia = await prisma.questionBankMedia.count();
      await prisma.$executeRawUnsafe(`ALTER TABLE bank_questions ADD CONSTRAINT xml_test_reject CHECK (question_text <> 'Reject XML import')`);
      try { await check(await importer.POST(request(form(invalid, target.id))), 500); }
      finally { await prisma.$executeRawUnsafe("ALTER TABLE bank_questions DROP CONSTRAINT xml_test_reject"); }
      assert.equal((await readdir(directory)).length, beforeFiles); assert.equal(await prisma.questionBankMedia.count(), beforeMedia);
      assert.equal(await prisma.questionBank.count({ where: { title: "Rollback", createdBy: teacher.id } }), 0);
    });
    await t.test("rejects archived targets, invalid XML, malformed multipart and unauthenticated callers", async () => {
      await prisma.subject.update({ where: { id: target.id }, data: { isArchived: true } });
      await check(await importer.POST(request(form(bytes, target.id))), 400);
      await prisma.subject.update({ where: { id: target.id }, data: { isArchived: false } });
      await prisma.gradeLevel.update({ where: { id: grade.id }, data: { isArchived: true } });
      await check(await importer.POST(request(form(bytes, target.id))), 400);
      await prisma.gradeLevel.update({ where: { id: grade.id }, data: { isArchived: false } });
      await check(await preview.POST(request(form(Buffer.from('<!DOCTYPE x><exam/>')))), 400);
      await check(await preview.POST(new NextRequest("http://localhost/api/preview", { method: "POST", headers: { ...headers(), "content-type": "multipart/form-data; boundary=broken" }, body: "broken" })), 400);
      await check(await importer.POST(new NextRequest("http://localhost/api/import", { method: "POST", body: form(bytes, target.id) })), 401);
      assert.equal((await exporter.GET(new NextRequest("http://localhost/api/export"), { params: Promise.resolve({ id: bank.id }) })).status, 401);
    });
    if (process.env.EDUQUAS_XML_HTTP_ORIGIN) {
      await t.test("real frontend rewrite and backend middleware accept XML above 10 MB", async () => {
        const origin = process.env.EDUQUAS_XML_HTTP_ORIGIN!;
        // Five valid 2 MB PNG attachments keep the XML below 20 MB after both base64 layers.
        const largePng = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 - png.length)]);
        const media: Record<string, { type: "image/png"; data: string }> = {};
        const qs = Array.from({ length: 5 }, (_, i) => {
          const imageUrl = `/api/question-banks/media/large-${i}`;
          media[imageUrl] = { type: "image/png", data: largePng.toString("base64") };
          return { ...raw, imageUrl, options: raw.options.map(o => ({ ...o, imageUrl })) };
        });
        const large = xml.makeBankXml({ ...archive, title: "Large XML", questions: qs, media });
        assert.ok(large.length > 10 * 1024 * 1024 && large.length <= 20 * 1024 * 1024);
        await check(await fetch(`${origin}/api/question-banks/xml/preview`, { method: "POST", headers: headers(), body: form(large) }), 200);
        const result = await check(await fetch(`${origin}/api/question-banks/xml/import`, { method: "POST", headers: headers(), body: form(large, target.id) }), 201);
        assert.equal(result.questionCount, 5);
        const exported = await fetch(`${origin}/api/question-banks/${result.bankId}/xml`, { headers: headers() });
        assert.equal(exported.status, 200);
        assert.equal(xml.validateBankXml(Buffer.from(await exported.arrayBuffer())).questions.length, 5);
        await check(await fetch(`${origin}/api/question-banks/xml/preview`, { method: "POST", headers: headers(), body: form(Buffer.alloc(20 * 1024 * 1024 + 1)) }), 413);
      });
      await t.test("real browser downloads, imports and renders saved equations and images", async () => {
        const { chromium } = await import("playwright-core");
        const origin = process.env.EDUQUAS_XML_HTTP_ORIGIN!;
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
        try {
          const context = await browser.newContext({ viewport: { width: 390, height: 900 }, acceptDownloads: true, reducedMotion: "reduce" });
          const token = generateAccessToken({ teacherId: teacher.id, email: teacher.email, fullName: teacher.fullName, role: teacher.role, sessionVersion: teacher.sessionVersion });
          await context.addCookies([{ name: "accessToken", value: token, url: origin, httpOnly: true }]);
          const page = await context.newPage();
          page.setDefaultTimeout(20000);
          await page.goto(`${origin}/dashboard/bank-soal?gradeLevelId=${grade.id}&subjectId=${source.id}`);
          const downloading = page.waitForEvent("download");
          await page.getByRole("button", { name: "Ekspor XML", exact: true }).click();
          const download = await downloading;
          const exportedPath = await download.path();
          assert.ok(exportedPath);
          assert.equal(xml.validateBankXml(await readFile(exportedPath)).questions.length, 4);
          await page.locator('input[type=file][accept^=".xml"]').first().setInputFiles(exportedPath);
          const dialog = page.getByRole("dialog", { name: "Preview impor XML" });
          await dialog.waitFor();
          assert.equal(await dialog.getByLabel("Mata pelajaran tujuan").inputValue(), source.id);
          await dialog.getByRole("button", { name: "Impor ke bank" }).click();
          await page.getByText("4 soal berhasil diimpor dan disimpan ke bank.").waitFor();
          await page.getByRole("link", { name: "Lihat bank" }).click();
          await page.getByRole("heading", { name: bank.title, exact: true }).waitFor();
          await page.locator(".katex").first().waitFor();
          await page.waitForFunction(() => Array.from(document.querySelectorAll("img.question-image")).some(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0));
          await page.screenshot({ path: "/tmp/eduquas-xml-real-preview-390.png", fullPage: true });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          await context.close();
        } finally { await browser.close(); }
      });
    }
  } finally {
    const allMedia = await prisma.questionBankMedia.findMany({ where: { uploadedBy: { in: [teacher.id, other.id] } } });
    await prisma.questionBank.deleteMany({ where: { createdBy: { in: [teacher.id, other.id] } } });
    await prisma.questionBankMedia.deleteMany({ where: { id: { in: allMedia.map(m => m.id) } } });
    await Promise.all(allMedia.map(m => unlink(path.join(directory, m.filename))));
    await prisma.subject.deleteMany({ where: { id: { in: [source.id, target.id] } } });
    await prisma.gradeLevel.delete({ where: { id: grade.id } });
    await prisma.teacher.deleteMany({ where: { id: { in: [teacher.id, other.id] } } });
    await prisma.$disconnect();
  }
});
