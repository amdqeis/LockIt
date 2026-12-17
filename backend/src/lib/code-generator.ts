import crypto from "crypto";
import { prisma } from "@/lib/prisma";

export function generateRandomCode(length: number = 6): string {
  return Array.from({ length }, () => crypto.randomInt(0, 10)).join("");
}

export async function generateUniqueAccessCode(length: number = 6): Promise<string> {
  let attempts = 0;
  while (attempts < 30) {
    const code = generateRandomCode(length);
    const existing = await prisma.exam.findUnique({
      where: { accessCode: code },
    });
    if (!existing) {
      return code;
    }
    attempts++;
  }
  // LOW-01: Jangan diam-diam hasilkan kode yang mungkin tidak unik.
  // Lempar error agar masalah collision terdeteksi dan diinvestigasi.
  throw new Error(
      `[CodeGenerator] Gagal menghasilkan kode unik setelah 30 percobaan (length=${length}). ` +
    "Kemungkinan terlalu banyak ujian aktif atau ada issue DB."
  );
}

