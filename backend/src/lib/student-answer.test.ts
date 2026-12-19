import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  BATCH_ANSWER_MAX_EDITS,
  batchAnswerSchema,
  normalizeAnswerSelection,
  sanitizeQuestionOptions,
  validateChoiceAnswer,
} from "./student-answer";

const options = [{ id: "a", label: "A" }, { id: "long-id", label: "AA" }, { id: "c", label: "C" }];

test("single choice uses the option's stable label", () => {
  assert.deepEqual(validateChoiceAnswer(options, "long-id", false), { ok: true, value: "AA" });
  assert.deepEqual(validateChoiceAnswer([options[2], options[0], options[1]], "AA", false), { ok: true, value: "AA" });
});

test("multiple selections are validated, deduplicated and saved canonically", () => {
  assert.deepEqual(validateChoiceAnswer(options, "c,aa,A,a", true), { ok: true, value: "A,AA,C" });
  assert.equal(validateChoiceAnswer(options, "A,C", false).ok, false);
  assert.equal(validateChoiceAnswer(options, "Z", true).ok, false);
});

test("visible labels win over another option's ID on existing questions", () => {
  const legacy = [
    { id: "opt-A", label: "A" },
    { id: "A", label: "B" },
    { id: "opt-C", label: "C" },
  ];
  assert.deepEqual(validateChoiceAnswer(legacy, "A,B", true), { ok: true, value: "A,B" });
  assert.deepEqual(validateChoiceAnswer(legacy, "A", false), { ok: true, value: "A" });
  assert.equal(validateChoiceAnswer([...legacy, { id: "opt-D", label: "A" }], "A", false).ok, false);
});

test("ambiguous comma IDs are rejected instead of corrupting answers", () => {
  const result = validateChoiceAnswer([{ id: "A,B", label: "A,B" }], "A,B", true);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /koma/);
});

test("sanitizeQuestionOptions strips correctness fields with option allowlist", () => {
  const sanitized = sanitizeQuestionOptions([
    {
      id: "opt-1",
      label: "A",
      text: "Pilihan A",
      isCorrect: true,
      "@_correct": "true",
      correct: true,
      extraSecret: "hidden",
    },
    "B",
  ]);
  assert.deepEqual(sanitized, [
    { id: "opt-1", label: "A", text: "Pilihan A" },
    "B",
  ]);
});

test("batchAnswerSchema enforces max 50 edits and distinct editId from baseEditId", () => {
  const validEdits = Array.from({ length: BATCH_ANSWER_MAX_EDITS }, (_, i) => ({
    questionId: randomUUID(),
    selectedOption: "A",
    baseEditId: i === 0 ? null : `base-${i}`,
    editId: `edit-${i}`,
  }));
  assert.equal(batchAnswerSchema.safeParse({ edits: validEdits }).success, true);

  const tooMany = [...validEdits, { questionId: randomUUID(), selectedOption: "A", baseEditId: null, editId: "extra" }];
  assert.equal(batchAnswerSchema.safeParse({ edits: tooMany }).success, false);
  assert.equal(batchAnswerSchema.safeParse({ edits: [] }).success, false);
  assert.equal(
    batchAnswerSchema.safeParse({
      edits: [{ questionId: randomUUID(), selectedOption: "A", baseEditId: "same", editId: "same" }],
    }).success,
    false,
  );
});

test("normalizeAnswerSelection trims short_answer without uppercasing", () => {
  assert.deepEqual(
    normalizeAnswerSelection({ type: "short_answer", options: [] }, "  Halo Dunia  "),
    { ok: true, value: "Halo Dunia" },
  );
  assert.deepEqual(
    normalizeAnswerSelection({ type: "short_answer", options: [] }, "   "),
    { ok: true, value: null },
  );
});
