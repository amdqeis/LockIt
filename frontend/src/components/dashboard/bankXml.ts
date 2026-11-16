import { staffApi, staffDownloadWithMetadata } from "@/lib/staff-api";
import type { Bank, Subject } from "./types";

export type Backup = { title: string; questionCount: number; mediaCount: number; externalMediaCount: number; warnings: string[] };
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

export async function readBankXml(file: File): Promise<Backup> {
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error("Pilih XML berukuran 1 byte hingga 20 MB.");
  const body = new FormData(); body.append("file", file);
  return staffApi<Backup>("/api/question-banks/xml/preview", { method: "POST", body });
}
export async function importBankXml(file: File, subject: Subject) {
  const body = new FormData(); body.append("file", file); body.append("subjectId", subject.id);
  return staffApi<{ bankId: string; draftId: string | null; draftOwnedByCaller: boolean; alreadyImported: boolean; questionCount: number; warnings: string[] }>("/api/question-banks/xml/import", { method: "POST", body });
}
