import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AppError } from "@/lib/errors";
import { bankError, bankTeacher } from "@/lib/question-bank";
import { externalBankMediaCount, readBankXmlForm, validateBankXml } from "@/lib/question-bank-xml";
import { successResponse } from "@/lib/response";

type Context = { params: Promise<{ id: string }> };
export async function POST(req: NextRequest, { params }: Context) {
  try {
    await bankTeacher(req);
    const { id } = await params;
    const { bytes } = await readBankXmlForm(req);
    const archive = validateBankXml(bytes);
    const bank = await prisma.questionBank.findUnique({ where: { id }, include: { subjectFolder: { include: { gradeLevel: true } }, _count: { select: { questions: true } } } });
    if (!bank) throw new AppError("NOT_FOUND", "Bank soal tidak ditemukan", 404);
    if (!bank.subjectFolder?.gradeLevelId || bank.subjectFolder.isArchived || bank.subjectFolder.gradeLevel?.isArchived) throw new AppError("VALIDATION_ERROR", "Bank harus berada pada mata pelajaran dan tingkat yang aktif.", 400);
    if (bank._count.questions + archive.questions.length > 200) throw new AppError("VALIDATION_ERROR", "Impor akan melebihi batas 200 soal dalam satu bank.", 400);
    return successResponse({ title: archive.title, questionCount: archive.questions.length, mediaCount: Object.keys(archive.media).length, externalMediaCount: externalBankMediaCount(archive), warnings: archive.warnings, bank: { id: bank.id, title: bank.title, revision: bank.revision, subjectId: bank.subjectFolder.id, gradeLevelId: bank.subjectFolder.gradeLevelId!, subject: bank.subjectFolder.name, grade: bank.subjectFolder.gradeLevel!.name }, totalQuestionCount: bank._count.questions });
  } catch (err) { return bankError(err); }
}
