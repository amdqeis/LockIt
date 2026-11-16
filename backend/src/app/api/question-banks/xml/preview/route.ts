import { NextRequest } from "next/server";
import { bankError, bankTeacher } from "@/lib/question-bank";
import { validateBankXml, readBankXmlForm, externalBankMediaCount } from "@/lib/question-bank-xml";
import { successResponse } from "@/lib/response";

export async function POST(req: NextRequest) {
  try {
    await bankTeacher(req);
    const { bytes } = await readBankXmlForm(req);
    const archive = validateBankXml(bytes);
    return successResponse({ title: archive.title, questionCount: archive.questions.length, mediaCount: Object.keys(archive.media).length, externalMediaCount: externalBankMediaCount(archive), warnings: archive.warnings });
  } catch (err) { return bankError(err); }
}
