import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { AppError } from "@/lib/errors";
import { draftContentSchema, questionSchema } from "@/lib/question-bank";
import { parseXmlQuestionBank } from "@/services/question-parser";

export const MAX_XML_SIZE = 20 * 1024 * 1024;
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const managedPath = /^(?:\/api\/question-banks\/media\/[a-z0-9-]+|\/uploads\/exams\/[a-z0-9-]+\/[a-z0-9._-]+)$/i;
const attachmentSchema = z.object({ type: z.enum(["image/png", "image/jpeg", "image/webp"]), data: z.string().min(1).max(3 * 1024 * 1024) });
const archiveSchema = z.object({ title: z.string().trim().min(1).max(200), description: z.string().max(500).nullable().optional(), questions: z.array(z.unknown()).min(1).max(200), media: z.record(attachmentSchema).default({}), warnings: z.array(z.string().max(300)).max(10).default([]) });
export type BankXml = z.infer<typeof archiveSchema>;

function imageMatches(bytes: Buffer, type: string): boolean {
  if (!bytes.length || bytes.length > MAX_IMAGE_SIZE) return false;
  if (type === "image/png") return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}
export function decodeAttachment(type: string, data: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) throw new AppError("INVALID_IMAGE", "Data gambar dalam XML tidak valid", 400);
  const bytes = Buffer.from(data, "base64");
  if (!imageMatches(bytes, type)) throw new AppError("INVALID_IMAGE", "Gambar dalam XML harus berupa PNG, JPEG, atau WebP maksimal 2 MB", 400);
  return bytes;
}
function mappedQuestions(archive: BankXml, media: Record<string, string>) {
  return archive.questions.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("VALIDATION_ERROR", `Soal nomor ${index + 1}: data soal tidak valid`, 400);
    const question = value as Record<string, unknown>;
    const mapImage = (image: unknown) => {
      if (!image) return null;
      if (typeof image !== "string") throw new AppError("VALIDATION_ERROR", `Soal nomor ${index + 1}: alamat gambar tidak valid`, 400);
      if (managedPath.test(image) && !media[image]) throw new AppError("VALIDATION_ERROR", `Soal nomor ${index + 1}: gambar yang dikelola EduQuas tidak tersedia dalam XML`, 400);
      return media[image] || image;
    };
    if (!Array.isArray(question.options)) throw new AppError("VALIDATION_ERROR", `Soal nomor ${index + 1}: pilihan jawaban tidak valid`, 400);
    return { ...question, sourceQuestionId: undefined, imageUrl: mapImage(question.imageUrl), options: question.options.map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("VALIDATION_ERROR", `Soal nomor ${index + 1}: pilihan jawaban tidak valid`, 400);
      const option = value as Record<string, unknown>;
      return { ...option, imageUrl: mapImage(option.imageUrl) };
    }) };
  });
}
export async function readBankXmlForm(req: Request) {
  if (Number(req.headers.get("content-length") || 0) > MAX_XML_SIZE + 64 * 1024) {
    throw new AppError("INVALID_XML", "Ukuran XML maksimal 20 MB", 413);
  }
  let form: FormData;
  try { form = await req.formData(); }
  catch { throw new AppError("INVALID_XML", "Unggahan XML tidak lengkap atau multipart tidak valid. Pilih ulang file XML.", 400); }
  const file = form.get("file");
  if (file instanceof File && file.size > MAX_XML_SIZE) {
    throw new AppError("INVALID_XML", "Ukuran XML maksimal 20 MB", 413);
  }
  if (!(file instanceof File) || !file.size) {
    throw new AppError("INVALID_XML", "Pilih XML berukuran 1 byte hingga 20 MB", 400);
  }
  return { form, bytes: Buffer.from(await file.arrayBuffer()) };
}

function xmlValidationError(err: unknown): never {
  if (!(err instanceof z.ZodError)) throw err;
  const issue = err.issues[0];
  const path = issue.path;
  const location = path[0] === "questions" && typeof path[1] === "number"
    ? `Soal nomor ${path[1] + 1}${path.length > 2 ? ` (${path.slice(2).join(".")})` : ""}`
    : path.join(".") || "Isi bank soal";
  throw new AppError("INVALID_XML", `${location}: ${issue.message}`, 400);
}

export function externalBankMediaCount(archive: BankXml): number {
  const urls = new Set<string>();
  for (const value of archive.questions) {
    const q = value as { imageUrl?: string; options: { imageUrl?: string }[] };
    for (const url of [q.imageUrl, ...q.options.map(o => o.imageUrl)]) {
      if (url && /^https?:\/\//i.test(url)) urls.add(url);
    }
  }
  return urls.size;
}

function validateArchive(raw: unknown): BankXml {
  try {
    const archive = archiveSchema.parse(raw);
    const placeholder: Record<string, string> = Object.create(null);
    for (const [url, attachment] of Object.entries(archive.media)) {
      if (!managedPath.test(url)) throw new AppError("INVALID_XML", "Alamat media dalam XML tidak didukung", 400);
      try { decodeAttachment(attachment.type, attachment.data); }
      catch (err) { throw new AppError("INVALID_IMAGE", `Media ${url}: ${(err as Error).message}`, 400); }
      placeholder[url] = "/api/question-banks/media/00000000-0000-4000-8000-000000000000";
    }
    materializeBankXml(archive, placeholder);
    return archive;
  } catch (err) { return xmlValidationError(err); }
}

export function validateBankXml(xml: Buffer): BankXml {
  if (!xml.length || xml.length > MAX_XML_SIZE) throw new AppError("INVALID_XML", "Ukuran XML maksimal 20 MB", 400);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(xml); }
  catch { throw new AppError("INVALID_XML", "XML harus menggunakan encoding UTF-8", 400); }
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw new AppError("INVALID_XML", "Format XML tidak valid atau mengandung deklarasi entitas", 400);
  const document = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", processEntities: false, parseTagValue: false, parseAttributeValue: false }).parse(text);
  const roots = Object.keys(document).filter(key => !key.startsWith("?"));
  if (roots.length !== 1) throw new AppError("INVALID_XML", "XML harus memiliki tepat satu root bank soal", 400);
  let raw: unknown;
  if (document.exam) {
    const old = parseXmlQuestionBank(text);
    let omittedImages = false;
    const image = (url: string | null | undefined) => {
      if (url && managedPath.test(url)) { omittedImages = true; return null; }
      return url || null;
    };
    const questions = old.questions.map(question => ({ ...question, imageUrl: image(question.imageUrl), type: "single_choice", options: question.options.map(option => ({ ...option, id: option.label, imageUrl: image(option.imageUrl) })) }));
    raw = { title: old.examTitle || "Bank soal impor", questions, media: {}, warnings: omittedImages ? ["Gambar lokal pada XML lama tidak disertakan. Unggah ulang gambar sebelum memakai bank soal."] : [] };
  } else {
    const root = document["eduquas-bank"];
    if (!root || String(root["@_version"]) !== "1" || root.payload?.["@_encoding"] !== "base64-json") throw new AppError("INVALID_XML", "Versi XML EduQuas tidak didukung", 400);
    const encoded = String(root.payload["#text"] || "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new AppError("INVALID_XML", "Isi XML tidak valid", 400);
    try { raw = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
    catch { throw new AppError("INVALID_XML", "Isi XML tidak valid", 400); }
  }
  return validateArchive(raw);
}
export function materializeBankXml(archive: BankXml, media: Record<string, string>) {
  try {
    const questions = z.object({ questions: z.array(questionSchema).min(1).max(200) }).parse({ questions: mappedQuestions(archive, media) }).questions;
    draftContentSchema.parse({ questions });
    return questions;
  } catch (err) { return xmlValidationError(err); }
}
export function makeBankXml(archive: BankXml): Buffer {
  const validated = validateArchive(archive);
  const payload = Buffer.from(JSON.stringify(validated), "utf8").toString("base64");
  const xml = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><eduquas-bank version="1"><payload encoding="base64-json">${payload}</payload></eduquas-bank>`, "utf8");
  if (xml.length > MAX_XML_SIZE) throw new AppError("XML_TOO_LARGE", "Bank terlalu besar untuk satu XML; batas ekspor adalah 20 MB", 400);
  return xml;
}
