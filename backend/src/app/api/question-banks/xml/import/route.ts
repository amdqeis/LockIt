import { randomUUID, createHash } from "crypto";
import { mkdir, open, unlink } from "fs/promises";
import path from "path";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { bankError, bankTeacher, bankQuestionData } from "@/lib/question-bank";
import { AppError } from "@/lib/errors";
import { questionBankMediaDirectory } from "@/lib/question-bank-media";
import { decodeAttachment, materializeBankXml, readBankXmlForm, validateBankXml, externalBankMediaCount } from "@/lib/question-bank-xml";
import { successResponse } from "@/lib/response";

export async function POST(req: NextRequest) {
  const written: string[] = [];
  let committed = false;
  const cleanup = () => Promise.all(written.map(file => unlink(file).catch(() => {})));
  try {
    const teacher = await bankTeacher(req);
    const { form, bytes } = await readBankXmlForm(req);
    const subjectId = z.string().uuid("Pilih mata pelajaran tujuan yang valid.").parse(form.get("subjectId"));
    const assertSubject = (subject: { gradeLevelId: string | null; isArchived: boolean; gradeLevel: { isArchived: boolean } | null } | null) => {
      if (!subject) throw new AppError("NOT_FOUND", "Mata pelajaran tidak ditemukan", 404);
      if (!subject.gradeLevelId || !subject.gradeLevel || subject.isArchived || subject.gradeLevel.isArchived) {
        throw new AppError("VALIDATION_ERROR", "Pilih mata pelajaran dan tingkat yang aktif.", 400);
      }
    };
    assertSubject(await prisma.subject.findUnique({ where: { id: subjectId }, include: { gradeLevel: true } }));
    const archive = validateBankXml(bytes);
    const warnings = [...archive.warnings];
    if (externalBankMediaCount(archive)) warnings.push("Gambar eksternal tetap membutuhkan jaringan.");
    const importKey = createHash("sha256").update(subjectId).update(bytes).digest("hex");
    const findExisting = () => prisma.questionBank.findUnique({ where: { importKey }, include: { _count: { select: { questions: true } }, drafts: { where: { committedAt: null }, orderBy: { createdAt: "asc" }, take: 1 } } });
    const existingResult = (bank: NonNullable<Awaited<ReturnType<typeof findExisting>>>) => {
      if (bank.subjectId !== subjectId) throw new AppError("CONFLICT", "Bank dari XML ini sudah dipindahkan ke mata pelajaran lain. Buka bank tersebut untuk memeriksa lokasinya.", 409);
      const draft = bank._count.questions ? null : bank.drafts[0];
      if (!bank._count.questions && !draft) throw new AppError("CONFLICT", "Bank dari XML ini kosong dan tidak memiliki draf pemulihan. Periksa bank tersebut sebelum mengimpor ulang.", 409);
      return { bankId: bank.id, draftId: draft?.id || null, draftOwnedByCaller: draft?.createdBy === teacher.teacherId, alreadyImported: true, questionCount: bank._count.questions, warnings };
    };
    const previous = await findExisting();
    if (previous) return successResponse(existingResult(previous));
    const dir = questionBankMediaDirectory();
    const mediaMap: Record<string, string> = Object.create(null);
    const uploads: { id: string; filename: string; mimeType: string; size: number; uploadedBy: string }[] = [];
    for (const [oldUrl, attachment] of Object.entries(archive.media)) {
      const content = decodeAttachment(attachment.type, attachment.data);
      const id = randomUUID();
      const ext = attachment.type === "image/png" ? "png" : attachment.type === "image/jpeg" ? "jpg" : "webp";
      const filename = `${randomUUID()}.${ext}`;
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, filename);
      const handle = await open(target, "wx");
      written.push(target);
      try { await handle.writeFile(content); } finally { await handle.close(); }
      mediaMap[oldUrl] = `/api/question-banks/media/${id}`;
      uploads.push({ id, filename, mimeType: attachment.type, size: content.length, uploadedBy: teacher.teacherId });
    }
    const questions = materializeBankXml(archive, mediaMap);
    try {
      const result = await prisma.$transaction(async tx => {
        const subject = await tx.subject.findUnique({ where: { id: subjectId }, include: { gradeLevel: true } });
        assertSubject(subject);
        if (uploads.length) await tx.questionBankMedia.createMany({ data: uploads });
        const bank = await tx.questionBank.create({ data: { title: archive.title, subject: subject!.name, subjectId, description: archive.description || null, importKey, createdBy: teacher.teacherId, updatedBy: teacher.teacherId } });
        await tx.bankQuestion.createMany({ data: questions.map((q, orderIndex) => ({ ...bankQuestionData(q), bankId: bank.id, orderIndex })) });
        return { bankId: bank.id, draftId: null, draftOwnedByCaller: false, alreadyImported: false, questionCount: questions.length, warnings };
      });
      committed = true;
      return successResponse(result, 201);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const current = await findExisting();
        if (current) {
          await cleanup(); written.length = 0;
          return successResponse(existingResult(current));
        }
      }
      throw err;
    }
  } catch (err) {
    if (!committed) await cleanup();
    return bankError(err);
  }
}
