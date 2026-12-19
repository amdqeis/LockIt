import { z } from "zod";

type SelectionResult = { ok: true; value: string | null } | { ok: false; message: string };

export const BATCH_ANSWER_MAX_EDITS = 50;

const ALLOWED_STUDENT_OPTION_KEYS = ["id", "label", "key", "text", "content", "imageUrl", "imageAlt"] as const;

export function sanitizeOptionForStudent(option: unknown): unknown {
  if (typeof option === "string") return option;
  if (!option || typeof option !== "object" || Array.isArray(option)) return option;
  const raw = option as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const key of ALLOWED_STUDENT_OPTION_KEYS) {
    if (raw[key] !== undefined) clean[key] = raw[key];
  }
  return clean;
}

export function sanitizeQuestionOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map(sanitizeOptionForStudent);
}

const selectedOptionSchema = z
  .string()
  .trim()
  .max(2000, "Jawaban terlalu panjang (maks. 2000 karakter)")
  .nullable()
  .optional();

export const legacyAnswerSchema = z.object({
  questionId: z.string().uuid("ID soal tidak valid"),
  selectedOption: selectedOptionSchema,
});

export const batchAnswerEditSchema = z
  .object({
    questionId: z.string().uuid("ID soal tidak valid"),
    selectedOption: selectedOptionSchema,
    baseEditId: z.string().trim().min(1, "baseEditId tidak valid").max(128).nullable().optional(),
    editId: z.string().trim().min(1, "ID edit wajib diisi").max(128),
  })
  .refine((edit) => !edit.baseEditId || edit.baseEditId !== edit.editId, {
    message: "editId harus berbeda dari baseEditId",
    path: ["editId"],
  });

export const batchAnswerSchema = z.object({
  edits: z
    .array(batchAnswerEditSchema)
    .min(1, "Minimal 1 perubahan jawaban")
    .max(BATCH_ANSWER_MAX_EDITS, `Maksimal ${BATCH_ANSWER_MAX_EDITS} perubahan per batch`),
});

export const submitBodySchema = z.object({
  edits: z
    .array(batchAnswerEditSchema)
    .max(BATCH_ANSWER_MAX_EDITS, `Maksimal ${BATCH_ANSWER_MAX_EDITS} perubahan per batch`)
    .optional(),
});

export type BatchAnswerEditInput = z.infer<typeof batchAnswerEditSchema>;

export type PreparedAnswerEdit = {
  questionId: string;
  selectedOption: string | null;
  baseEditId: string | null;
  editId: string;
};

export type CanonicalAnswerRow = {
  questionId: string;
  selectedOption: string | null;
  editId: string | null;
  savedAt: string;
};

export type AnswerConflict = {
  questionId: string;
  expectedBaseEditId: string | null;
  currentEditId: string | null;
  selectedOption: string | null;
  reason: "stale_revision" | "edit_id_mismatch";
};

function getChoiceKeys(options: unknown[]) {
  return options.map((option, index) => {
    const fallback = String.fromCharCode(65 + index);
    if (typeof option === "string") return { id: fallback, label: fallback };
    const item = option && typeof option === "object" ? option as Record<string, unknown> : {};
    const id = String(item.id || item.label || fallback).trim().toUpperCase();
    const label = String(item.label || item.id || fallback).trim().toUpperCase();
    return { id, label };
  });
}

/** Bank keys use IDs. Saved answers use labels, with IDs supported for older answers. */
export function toChoiceLabels(options: unknown[], value: string, source: "id" | "label"): string {
  const choices = getChoiceKeys(options);
  const alias = source === "id" ? "label" : "id";
  return value.split(",")
    .map(part => part.trim().toUpperCase())
    .filter(Boolean)
    .map(token => {
      const choice = choices.find(option => option[source] === token) ?? choices.find(option => option[alias] === token);
      return choice?.label ?? token;
    })
    .join(",");
}

/** Canonicalise the existing comma-separated wire format using the question's own options. */
export function validateChoiceAnswer(options: unknown, selectedOption: string | null | undefined, multi: boolean): SelectionResult {
  const raw = selectedOption?.trim().toUpperCase() || "";
  if (!raw) return { ok: true, value: null };
  if (!Array.isArray(options)) return { ok: false, message: "Pilihan soal tidak tersedia." };
  const choices = getChoiceKeys(options);
  if (choices.some(choice => [choice.id, choice.label].some(key => key.includes(",") && key === raw))) {
    return { ok: false, message: "ID pilihan soal mengandung koma dan tidak dapat disimpan. Hubungi pengawas." };
  }
  const tokens = raw.split(",").map(part => part.trim());
  if (tokens.some(token => !token) || (!multi && tokens.length !== 1)) return { ok: false, message: "Pilihan jawaban tidak valid." };
  const values: string[] = [];
  for (const token of tokens) {
    // Browser answers use labels. Resolve IDs only as a fallback for older clients.
    const labels = choices.filter(choice => choice.label === token);
    const matches = labels.length ? labels : choices.filter(choice => choice.id === token);
    if (matches.length !== 1) return { ok: false, message: "Pilihan jawaban tidak sesuai dengan soal." };
    const canonical = matches[0].label;
    if (!canonical || canonical.includes(",")) return { ok: false, message: "ID pilihan soal mengandung koma dan tidak dapat disimpan. Hubungi pengawas." };
    values.push(canonical);
  }
  return { ok: true, value: [...new Set(values)].sort().join(",") };
}

export function normalizeAnswerSelection(
  question: { type: string; options: unknown },
  selectedOption: string | null | undefined,
): SelectionResult {
  if (!selectedOption || selectedOption.trim().length === 0) {
    return { ok: true, value: null };
  }
  if (question.type === "short_answer") {
    return { ok: true, value: selectedOption.trim() };
  }
  return validateChoiceAnswer(question.options, selectedOption, question.type === "multi_select");
}
