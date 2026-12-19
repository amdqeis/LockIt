import assert from "node:assert/strict";
import test from "node:test";
import type { Question } from "./api";
import {
  clearAttemptDraft,
  draftStorageKey,
  readAttemptDraft,
  reconcileAttemptDraft,
  rememberEditId,
  sanitizeAnswerForQuestion,
  writeAttemptDraft,
  type DraftEdit,
} from "./exam-draft";

const questions: Question[] = [
  {
    id: "q1",
    orderIndex: 1,
    type: "single_choice",
    questionText: "Satu",
    options: [
      { id: "opt-1", label: "A", text: "Pilihan A" },
      { id: "opt-2", label: "AA", text: "Pilihan AA" },
    ],
    points: 10,
  },
  {
    id: "q2",
    orderIndex: 2,
    type: "multi_select",
    questionText: "Dua",
    options: [
      { id: "opt-a", label: "A", text: "Alpha" },
      { id: "opt-b", label: "B", text: "Beta" },
    ],
    points: 10,
  },
  {
    id: "q3",
    orderIndex: 3,
    type: "short_answer",
    questionText: "Tiga",
    options: [],
    points: 10,
  },
];

test("sanitizeAnswerForQuestion enforces option allowlist", () => {
  assert.equal(sanitizeAnswerForQuestion(questions[0], "aa"), "AA");
  assert.equal(sanitizeAnswerForQuestion(questions[0], "Z"), null);
  assert.equal(sanitizeAnswerForQuestion(questions[0], "A,AA"), null);
  assert.equal(sanitizeAnswerForQuestion(questions[1], "b,z,a"), "A,B");
  assert.equal(sanitizeAnswerForQuestion(questions[1], "Z"), null);
  assert.equal(sanitizeAnswerForQuestion(questions[2], "Jawaban bebas"), "Jawaban bebas");
});

test("reconcileAttemptDraft handles lost ack, reload rebase, and version conflict without overwriting", () => {
  const pending = new Map<string, DraftEdit>([
    ["q1", { selectedOption: "AA", baseEditId: null, editId: "e1" }],
    ["q2", { selectedOption: "A,B", baseEditId: "e2-old", editId: "e2-new" }],
    ["q3", { selectedOption: "Draft lokal", baseEditId: null, editId: "e3" }],
  ]);
  const recent = ["e1", "e2-ack", "e2-new", "e3"];
  const serverRevisions = new Map<string, string | null>();
  const serverValues = new Map<string, string>();

  const result = reconcileAttemptDraft({
    questions,
    serverAnswers: [
      { questionId: "q1", selectedOption: "AA", editId: "e1" }, // lost ack exact match -> cleared
      { questionId: "q2", selectedOption: "A", editId: "e2-ack" }, // earlier local ack -> rebased
      { questionId: "q3", selectedOption: "Server menang", editId: "other-device-edit" }, // true conflict -> server wins
    ],
    pending,
    recentEditIds: recent,
    serverRevisions,
    serverValues,
  });

  assert.equal(pending.has("q1"), false);
  assert.equal(pending.get("q2")?.baseEditId, "e2-ack");
  assert.equal(pending.get("q2")?.editId, "e2-new");
  assert.equal(pending.has("q3"), false);
  assert.equal(result.hadConflict, true);
  assert.deepEqual(result.mergedAnswers, {
    q1: "AA",
    q2: "A,B",
    q3: "Server menang",
  });
});

test("draft sessionStorage per attempt isolates attempts and tolerates storage errors", () => {
  const store = new Map<string, string>();
  const globalObj = globalThis as unknown as {
    window?: {
      sessionStorage: {
        getItem: (k: string) => string | null;
        setItem: (k: string, v: string) => void;
        removeItem: (k: string) => void;
      };
    };
  };
  const originalWindow = globalObj.window;
  globalObj.window = {
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };

  try {
    const k1 = draftStorageKey("exam-1", "student-1");
    const k2 = draftStorageKey("exam-1", "student-2");
    assert.notEqual(k1, k2);

    const edits = new Map<string, DraftEdit>([
      ["q1", { selectedOption: "AA", baseEditId: null, editId: "e1" }],
    ]);
    const recent = rememberEditId([], "e1");
    writeAttemptDraft(k1, edits, recent);

    const loaded1 = readAttemptDraft(k1);
    const loaded2 = readAttemptDraft(k2);
    assert.equal(loaded1.edits.get("q1")?.selectedOption, "AA");
    assert.deepEqual(loaded1.recentEditIds, ["e1"]);
    assert.equal(loaded2.edits.size, 0);

    clearAttemptDraft(k1);
    assert.equal(readAttemptDraft(k1).edits.size, 0);

    globalObj.window.sessionStorage.getItem = () => {
      throw new Error("blocked");
    };
    globalObj.window.sessionStorage.setItem = () => {
      throw new Error("blocked");
    };
    assert.doesNotThrow(() => writeAttemptDraft(k1, edits, recent));
    assert.equal(readAttemptDraft(k1).edits.size, 0);
  } finally {
    globalObj.window = originalWindow;
  }
});
