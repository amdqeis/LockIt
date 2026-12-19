import { optionKey, type CanonicalAnswer, type Question } from "./api";

export type DraftEdit = {
  selectedOption: string;
  baseEditId: string | null;
  editId: string;
};

type StoredAttemptDraft = {
  edits?: Record<string, DraftEdit>;
  recentEditIds?: string[];
};

const MAX_RECENT_EDIT_IDS = 120;

export function draftStorageKey(examId: string, studentId: string): string {
  return `eduquas:exam-draft:${examId}:${studentId}`;
}

export function createEditId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function sanitizeAnswerForQuestion(question: Question, rawValue: string): string | null {
  if (question.type === "short_answer") {
    return rawValue.slice(0, 2000);
  }
  const allowed = new Set((question.options || []).map((opt, idx) => optionKey(opt, idx)));
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  const tokens = trimmed
    .toUpperCase()
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (question.type === "multi_select") {
    const valid = [...new Set(tokens.filter((token) => allowed.has(token)))].sort();
    return valid.length > 0 ? valid.join(",") : null;
  }

  return tokens.length === 1 && allowed.has(tokens[0]) ? tokens[0] : null;
}

export function readAttemptDraft(storageKey: string): {
  edits: Map<string, DraftEdit>;
  recentEditIds: string[];
} {
  const edits = new Map<string, DraftEdit>();
  const recentEditIds: string[] = [];
  if (!storageKey || typeof window === "undefined") return { edits, recentEditIds };
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return { edits, recentEditIds };
    const parsed = JSON.parse(raw) as StoredAttemptDraft | null;
    if (!parsed || typeof parsed !== "object") return { edits, recentEditIds };
    if (parsed.edits && typeof parsed.edits === "object" && !Array.isArray(parsed.edits)) {
      for (const [questionId, item] of Object.entries(parsed.edits)) {
        if (
          item &&
          typeof item === "object" &&
          typeof item.selectedOption === "string" &&
          typeof item.editId === "string" &&
          item.editId.trim().length > 0 &&
          (item.baseEditId === null || typeof item.baseEditId === "string")
        ) {
          edits.set(questionId, {
            selectedOption: item.selectedOption,
            baseEditId: item.baseEditId ?? null,
            editId: item.editId,
          });
        }
      }
    }
    if (Array.isArray(parsed.recentEditIds)) {
      for (const id of parsed.recentEditIds) {
        if (typeof id === "string" && id.trim().length > 0) {
          recentEditIds.push(id);
        }
      }
    }
  } catch {
    /* sessionStorage opsional */
  }
  return { edits, recentEditIds: recentEditIds.slice(-MAX_RECENT_EDIT_IDS) };
}

export function writeAttemptDraft(
  storageKey: string,
  pending: Map<string, DraftEdit>,
  recentEditIds: string[],
): void {
  if (!storageKey || typeof window === "undefined") return;
  try {
    if (pending.size === 0 && recentEditIds.length === 0) {
      window.sessionStorage.removeItem(storageKey);
      return;
    }
    const edits: Record<string, DraftEdit> = {};
    for (const [questionId, edit] of pending) {
      edits[questionId] = edit;
    }
    window.sessionStorage.setItem(
      storageKey,
      JSON.stringify({
        edits,
        recentEditIds: recentEditIds.slice(-MAX_RECENT_EDIT_IDS),
      }),
    );
  } catch {
    /* sessionStorage opsional */
  }
}

export function clearAttemptDraft(storageKey: string): void {
  if (!storageKey || typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    /* sessionStorage opsional */
  }
}

export function rememberEditId(recentEditIds: string[], editId: string): string[] {
  if (!editId) return recentEditIds;
  const next = recentEditIds.filter((id) => id !== editId);
  next.push(editId);
  return next.slice(-MAX_RECENT_EDIT_IDS);
}

export function reconcileAttemptDraft(params: {
  questions: Question[];
  serverAnswers: CanonicalAnswer[];
  pending: Map<string, DraftEdit>;
  recentEditIds: string[];
  serverRevisions: Map<string, string | null>;
  serverValues: Map<string, string>;
  partial?: boolean;
}): {
  mergedAnswers: Record<string, string>;
  hadConflict: boolean;
} {
  const {
    questions,
    serverAnswers,
    pending,
    recentEditIds,
    serverRevisions,
    serverValues,
    partial = false,
  } = params;

  const questionById = new Map(questions.map((question) => [question.id, question]));
  const recentSet = new Set(recentEditIds);
  const incomingMap = new Map<string, CanonicalAnswer>();
  for (const ans of serverAnswers) {
    incomingMap.set(ans.questionId, ans);
  }

  if (!partial) {
    serverRevisions.clear();
    serverValues.clear();
  }

  for (const ans of serverAnswers) {
    const question = questionById.get(ans.questionId);
    if (!question) continue;
    const rawOption = ans.selectedOption ?? "";
    const sanitizedServer = sanitizeAnswerForQuestion(question, rawOption) ?? "";
    serverRevisions.set(ans.questionId, ans.editId ?? null);
    serverValues.set(ans.questionId, sanitizedServer);
  }

  let hadConflict = false;

  for (const [questionId, draft] of [...pending.entries()]) {
    if (partial && !incomingMap.has(questionId)) {
      continue;
    }

    const question = questionById.get(questionId);
    if (!question) {
      pending.delete(questionId);
      continue;
    }

    const sanitizedDraft = sanitizeAnswerForQuestion(question, draft.selectedOption);
    if (sanitizedDraft === null) {
      pending.delete(questionId);
      continue;
    }
    draft.selectedOption = sanitizedDraft;

    const serverEditId = serverRevisions.get(questionId) ?? null;
    const serverOption = serverValues.get(questionId) ?? "";

    if (serverEditId !== null && draft.editId === serverEditId) {
      // Lost ack: server already committed this exact edit.
      pending.delete(questionId);
      continue;
    }

    if (draft.baseEditId === serverEditId) {
      continue;
    }

    if (serverEditId !== null && recentSet.has(serverEditId)) {
      // Lost ack of an earlier edit sent from this attempt followed by a newer local edit.
      draft.baseEditId = serverEditId;
      continue;
    }

    // True version conflict: server state wins; never overwrite on conflict.
    pending.delete(questionId);
    if (sanitizedDraft !== serverOption) {
      hadConflict = true;
    }
  }

  const mergedAnswers: Record<string, string> = {};
  for (const [questionId, value] of serverValues) {
    if (value) mergedAnswers[questionId] = value;
  }
  for (const [questionId, draft] of pending) {
    mergedAnswers[questionId] = draft.selectedOption;
  }

  return { mergedAnswers, hadConflict };
}
