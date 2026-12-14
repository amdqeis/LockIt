import { staffApi, staffDownloadWithMetadata } from "@/lib/staff-api";
import type { Bank } from "./types";

export type Backup = { title: string; questionCount: number; mediaCount: number; externalMediaCount: number; warnings: string[]; bank: { id: string; title: string; revision: number; subjectId: string; gradeLevelId: string; subject: string; grade: string }; totalQuestionCount: number };
export async function exportBankXml(bank: Bank) {
  const { blob, headers } = await staffDownloadWithMetadata(`/api/question-banks/${encodeURIComponent(bank.id)}/xml`);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${bank.title.replace(/[^a-z0-9_-]/gi, "_") || "bank-soal"}.xml`;
  document.body.appendChild(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return Number(headers.get("X-Eduquas-External-Media") || 0) > 0;
}

export async function readBankXml(file: File, bankId: string): Promise<Backup> {
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error("Pilih XML berukuran 1 byte hingga 20 MB.");
  const body = new FormData(); body.append("file", file);
  return staffApi<Backup>(`/api/question-banks/${encodeURIComponent(bankId)}/xml/preview`, { method: "POST", body });
}
export async function importBankXml(file: File, bankId: string, revision: number) {
  const body = new FormData(); body.append("file", file); body.append("revision", String(revision));
  return staffApi<{ alreadyImported: boolean; questionCount: number; warnings?: string[] }>(`/api/question-banks/${encodeURIComponent(bankId)}/xml/import`, { method: "POST", body });
}
