import { createHash, randomUUID } from "crypto";
import { mkdir, open, unlink } from "fs/promises";
import path from "path";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { AppError } from "@/lib/errors";
import { bankError, bankQuestionData, bankTeacher } from "@/lib/question-bank";
import { questionBankMediaDirectory } from "@/lib/question-bank-media";
import { decodeAttachment, externalBankMediaCount, materializeBankXml, readBankXmlForm, validateBankXml } from "@/lib/question-bank-xml";
import { successResponse } from "@/lib/response";

type Context = { params: Promise<{ id: string }> };
export async function POST(req: NextRequest, { params }: Context) {
  const written: string[] = [];
  let committed = false;
  try {
    const teacher = await bankTeacher(req);
    const { id } = await params;
    const { bytes, form } = await readBankXmlForm(req);
    const expectedRevision = Number(form.get("revision"));
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new AppError("VALIDATION_ERROR", "Pratinjau impor sudah kedaluwarsa. Pilih ulang file XML.", 400);
    const archive = validateBankXml(bytes);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const existingImport = await prisma.questionBankXmlImport.findUnique({ where: { bankId_contentHash: { bankId: id, contentHash } } });
    if (existingImport) return successResponse({ alreadyImported: true, questionCount: 0 });
    const bank = await prisma.questionBank.findUnique({ where: { id }, include: { subjectFolder: { include: { gradeLevel: true } }, _count: { select: { questions: true } } } });
    if (!bank) throw new AppError("NOT_FOUND", "Bank soal tidak ditemukan", 404);
    if (bank.revision !== expectedRevision) throw new AppError("CONFLICT", "Bank soal berubah setelah pratinjau. Pilih ulang file XML.", 409);
    if (!bank.subjectFolder?.gradeLevelId || bank.subjectFolder.isArchived || bank.subjectFolder.gradeLevel?.isArchived) throw new AppError("VALIDATION_ERROR", "Bank harus berada pada mata pelajaran dan tingkat yang aktif.", 400);
    if (bank._count.questions + archive.questions.length > 200) throw new AppError("VALIDATION_ERROR", "Impor akan melebihi batas 200 soal dalam satu bank.", 400);
    if (externalBankMediaCount(archive)) archive.warnings.push("Gambar eksternal tetap membutuhkan jaringan.");
    const mediaMap: Record<string, string> = Object.create(null);
    const uploads: { id: string; filename: string; mimeType: string; size: number; uploadedBy: string }[] = [];
    const directory = questionBankMediaDirectory();
    for (const [oldUrl, attachment] of Object.entries(archive.media)) {
      const content = decodeAttachment(attachment.type, attachment.data);
      const mediaId = randomUUID();
      const filename = `${randomUUID()}.${attachment.type === "image/png" ? "png" : attachment.type === "image/jpeg" ? "jpg" : "webp"}`;
      await mkdir(directory, { recursive: true });
      const target = path.join(directory, filename);
      const handle = await open(target, "wx");
      written.push(target);
      try { await handle.writeFile(content); } finally { await handle.close(); }
      mediaMap[oldUrl] = `/api/question-banks/media/${mediaId}`;
      uploads.push({ id: mediaId, filename, mimeType: attachment.type, size: content.length, uploadedBy: teacher.teacherId });
    }
    const questions = materializeBankXml(archive, mediaMap);
    await prisma.$transaction(async tx => {
      const locked = await tx.questionBank.updateMany({ where: { id, revision: expectedRevision }, data: { revision: { increment: 1 }, updatedBy: teacher.teacherId } });
      if (!locked.count) throw new AppError("CONFLICT", "Bank soal berubah setelah pratinjau. Pilih ulang file XML.", 409);
      await tx.questionBankXmlImport.create({ data: { bankId: id, contentHash } });
      if (uploads.length) await tx.questionBankMedia.createMany({ data: uploads });
      const last = await tx.bankQuestion.aggregate({ where: { bankId: id }, _max: { orderIndex: true } });
      const start = (last._max.orderIndex ?? -1) + 1;
      await tx.bankQuestion.createMany({ data: questions.map((question, index) => ({ ...bankQuestionData(question), bankId: id, orderIndex: start + index })) });
    });
    committed = true;
    return successResponse({ alreadyImported: false, questionCount: questions.length, warnings: archive.warnings }, 201);
  } catch (err) {
    if (!committed) await Promise.all(written.map(file => unlink(file).catch(() => {})));
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return successResponse({ alreadyImported: true, questionCount: 0 });
    return bankError(err);
  }
}
