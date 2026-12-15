import assert from "node:assert/strict";
import test from "node:test";
process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.STUDENT_SESSION_SECRET = "test-student-secret";
const library = import("./question-bank-xml");

const question = { type: "multi_select", questionText: "$x^2$", content: { type: "doc", content: [{ type: "equation", attrs: { latex: "x^2" } }] }, imageAlt: "Grafik", options: [{ id: "AA", label: "AA", text: "Satu" }, { id: "BB", label: "BB", text: "Dua" }], correctAnswers: ["AA", "BB"], points: 10 };
const archive = (questions: unknown[] = [question]) => ({ title: "Aljabar & Geometri", description: "Tingkat X", questions, media: {}, warnings: [] });
const wire = (raw: unknown) => Buffer.from(`<eduquas-bank version="1"><payload encoding="base64-json">${Buffer.from(JSON.stringify(raw)).toString("base64")}</payload></eduquas-bank>`);
const legacy = (options: string, text = "001", points = "10") => Buffer.from(`<exam title="Angka &amp; logika"><question points="${points}"><text>${text}</text><options>${options}</options></question></exam>`);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ZkAAAAASUVORK5CYII=", "base64");

test("bank question validation rejects ambiguous option labels and cross-option ID collisions", async () => {
  const { questionSchema } = await import("./question-bank");
  const options = [{ id: "opt-A", label: "A", text: "Satu" }, { id: "opt-B", label: "B", text: "Dua" }];
  const valid = { ...question, options, correctAnswers: ["opt-A", "opt-B"] };
  assert.equal(questionSchema.safeParse(valid).success, true);
  for (const other of [
    { ...options[1], id: " a " },
    { ...options[1], label: " a " },
    { ...options[1], label: "B,C" },
  ]) {
    const parsed = questionSchema.safeParse({ ...valid, options: [options[0], other], correctAnswers: ["opt-A", other.id] });
    assert.equal(parsed.success, false);
    if (!parsed.success) assert.deepEqual(parsed.error.issues[0].path, ["options", 1]);
  }
});

test("all question types retain structured equations, hints, text and exact answer keys", async () => {
  const { makeBankXml, validateBankXml, materializeBankXml } = await library;
  const questions = [question, ...["single_choice", "latex"].map(type => ({ ...question, type, correctAnswer: "BB", hint: "Gunakan < & >", hintContent: question.content })), { type: "short_answer", questionText: "Jelaskan 日本語", options: [], points: 1, content: null, hintContent: null }];
  const parsed = validateBankXml(makeBankXml(archive(questions)));
  assert.deepEqual(parsed.questions, questions);
  const result = materializeBankXml(parsed, {});
  assert.equal(result[0].correctAnswers?.join(","), "AA,BB");
  assert.equal(result[3].content, null);
  assert.deepEqual(validateBankXml(makeBankXml(parsed)), parsed);
});

test("legacy XML preserves numeric and boolean text, entities, CDATA and one/many questions", async () => {
  const { validateBankXml } = await library;
  const bytes = legacy('<option label="A" correct="true">0</option><option label="B">false</option>');
  const parsed = validateBankXml(bytes);
  const q = parsed.questions[0] as { questionText: string; options: { text: string }[] };
  assert.equal(parsed.title, "Angka & logika");
  assert.equal(q.questionText, "001"); assert.deepEqual(q.options.map(o => o.text), ["0", "false"]);
  const cdata = legacy('<option label="A" correct="true"><![CDATA[<b>nol</b>]]></option><option label="B">&lt;2 &amp; 3&gt;</option>', '<![CDATA[x < 2 & y > 0]]>');
  const decoded = validateBankXml(cdata).questions[0] as typeof q;
  assert.equal(decoded.questionText, "x < 2 & y > 0");
  assert.deepEqual(decoded.options.map(o => o.text), ["<b>nol</b>", "<2 & 3>"]);
  const multi = bytes.toString().replace('</exam>', bytes.toString().match(/<question[\s\S]*<\/question>/)![0] + '</exam>');
  assert.equal(validateBankXml(Buffer.from(multi)).questions.length, 2);
});

test("legacy local image references warn; removing an image-only option is rejected", async () => {
  const { validateBankXml } = await library;
  const xml = Buffer.from('<exam title="Lama"><question><text>Hitung</text><image>/uploads/exams/abc123/gambar.png</image><options><option label="A" correct="true">Satu</option><option label="B">Dua</option></options></question></exam>');
  const parsed = validateBankXml(xml);
  assert.equal(parsed.warnings.length, 1);
  assert.equal((parsed.questions[0] as { imageUrl: string | null }).imageUrl, null);
  assert.throws(() => validateBankXml(legacy('<option label="A" correct="true" image="/uploads/exams/abc123/gambar.png"/><option label="B">Dua</option>')), /Soal nomor 1/);
});

test("legacy keys and points are validated without guessing defaults", async () => {
  const { validateBankXml } = await library;
  const options = '<option label="A" correct="true">Satu</option><option label="B">Dua</option>';
  for (const value of ["0", "-1", "1.5", "101", "abc", "10abc"]) assert.throws(() => validateBankXml(legacy(options, "Hitung", value)), /Poin soal nomor 1/);
  assert.throws(() => validateBankXml(legacy(options.replace(' correct="true"', ''))), /tidak memiliki jawaban benar/);
  assert.throws(() => validateBankXml(legacy(options.replace('label="B"', 'label="B" correct="true"'))), /lebih dari satu/);
});

test("managed question and option images remap while external URLs remain unchanged", async () => {
  const { makeBankXml, validateBankXml, materializeBankXml, externalBankMediaCount } = await library;
  const url = "/uploads/exams/old-bank/image.png";
  const mapped = "/api/question-banks/media/11111111-1111-4111-8111-111111111111";
  const raw = { ...archive([{ ...question, imageUrl: url, options: [{ ...question.options[0], imageUrl: url }, { ...question.options[1], imageUrl: "https://example.invalid/pic.png" }] }]), media: { [url]: { type: "image/png" as const, data: png.toString("base64") } } };
  const result = validateBankXml(makeBankXml(raw));
  const [q] = materializeBankXml(result, { [url]: mapped });
  assert.equal(q.imageUrl, mapped); assert.equal(q.options[0].imageUrl, mapped);
  assert.equal(q.options[1].imageUrl, "https://example.invalid/pic.png");
  assert.equal(externalBankMediaCount(result), 1);
  assert.equal(externalBankMediaCount(archive()), 0);
});

test("both export and import reject invalid questions and missing attachments", async () => {
  const { makeBankXml, validateBankXml } = await library;
  for (const raw of [archive([{ ...question, correctAnswers: ["missing"] }]), archive([{ ...question, imageUrl: "/api/question-banks/media/missing" }])]) {
    assert.throws(() => makeBankXml(raw), /Soal nomor 1/);
    assert.throws(() => validateBankXml(wire(raw)), /Soal nomor 1/);
  }
  assert.throws(() => makeBankXml(archive([])), /questions/);
  assert.throws(() => makeBankXml(archive(Array(201).fill(question))), /questions/);
});

test("rejects broken XML, entity declarations, wrong versions, payloads and encoding", async () => {
  const { validateBankXml } = await library;
  for (const text of ['<!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]><exam>&x;</exam>', '<exam>', '<quiz/>', '<eduquas-bank version="2"/>', '<eduquas-bank version="1"><payload encoding="base64-json">!!!!</payload></eduquas-bank>', '<exam/><exam/>']) {
    assert.throws(() => validateBankXml(Buffer.from(text)));
  }
  assert.throws(() => validateBankXml(Buffer.from([0xff])), /UTF-8/);
  assert.throws(() => validateBankXml(Buffer.alloc(0)), /20 MB/);
  assert.throws(() => validateBankXml(Buffer.alloc(20 * 1024 * 1024 + 1)), /20 MB/);
});

test("rejects forged images, oversized content and incomplete multipart", async () => {
  const { validateBankXml, readBankXmlForm } = await library;
  assert.throws(() => validateBankXml(wire({ ...archive(), media: { "/api/question-banks/media/bad": { type: "image/png", data: Buffer.from("not an image").toString("base64") } } })), /Media.*PNG/);
  assert.throws(() => validateBankXml(wire(archive([{ ...question, content: { text: "x".repeat(4 * 1024 * 1024) } }]))), /Draf terlalu besar/);
  await assert.rejects(() => readBankXmlForm(new Request("http://localhost", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=broken" }, body: "broken" })), /multipart/);
});
