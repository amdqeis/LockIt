import { ValidationError } from "@/lib/errors";

export function readQuestionSelection(settings: unknown) {
  if (!settings || typeof settings !== "object" || !("question_selection" in settings)) return null;
  const selection = settings.question_selection;
  if (!selection || typeof selection !== "object" || !("mode" in selection)) return null;
  const count = "count" in selection ? selection.count : undefined;
  return {
    mode: selection.mode,
    count: typeof count === "number" && Number.isInteger(count) ? count : null,
  };
}

export function examQuestionCount(settings: unknown, candidateCount: number): number {
  const selection = readQuestionSelection(settings);
  if (selection?.mode !== "random_per_student" || selection.count === null) return candidateCount;
  return Math.min(candidateCount, Math.max(1, selection.count));
}

export function validateQuestionSelectionCount(settings: unknown, candidateCount: number) {
  const selection = readQuestionSelection(settings);
  if (!selection || selection.count === null) return;
  if (selection.mode === "random_once" && selection.count !== candidateCount) {
    throw new ValidationError("Jumlah soal pada paket acak harus sesuai jumlah butir yang diujikan. Pilih ulang paket soal.");
  }
  if (selection.mode === "random_per_student" && selection.count > candidateCount) {
    throw new ValidationError("Jumlah soal tidak boleh melebihi jumlah kandidat soal yang tersedia.");
  }
}
