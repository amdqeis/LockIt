import { NextRequest } from "next/server";
import { randomUUID } from "crypto";
import { mkdir, unlink, writeFile } from "fs/promises";
import path from "path";
import { assertTeacherExamAccess, authenticateTeacher } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse, safeErrorMessage } from "@/lib/response";
import { AppError } from "@/lib/errors";
import { questionBankMediaDirectory } from "@/lib/question-bank-media";

const MAX_IMAGE_SIZE = 2 * 1024 * 1024; // 2 MB

function detectVerifiedImage(bytes: Buffer, declaredMime: string): ["image/png" | "image/jpeg" | "image/webp", "png" | "jpg" | "webp"] | null {
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (png && declaredMime === "image/png") return ["image/png", "png"];
  if (jpeg && (declaredMime === "image/jpeg" || declaredMime === "image/jpg")) return ["image/jpeg", "jpg"];
  if (webp && declaredMime === "image/webp") return ["image/webp", "webp"];
  return null;
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const teacher = await authenticateTeacher(req);
    const { id } = await params;

    const exam = await prisma.exam.findUnique({ where: { id } });
    if (!exam) {
      return errorResponse("NOT_FOUND", "Ujian tidak ditemukan", 404);
    }
    assertTeacherExamAccess(teacher, exam);

    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_IMAGE_SIZE + 64 * 1024) {
      return errorResponse("IMAGE_TOO_LARGE", "Ukuran gambar maksimal 2MB", 413);
    }

    const formData = await req.formData();
    const image = formData.get("image");

    if (!(image instanceof File)) {
      return errorResponse("IMAGE_REQUIRED", "File gambar wajib disertakan dalam field 'image'", 400);
    }

    if (image.size === 0 || image.size > MAX_IMAGE_SIZE) {
      return errorResponse("IMAGE_TOO_LARGE", "Ukuran gambar maksimal 2MB", 400);
    }

    const bytes = Buffer.from(await image.arrayBuffer());
    const verified = detectVerifiedImage(bytes, image.type);
    if (!verified) {
      return errorResponse("INVALID_IMAGE_TYPE", "Format gambar harus berupa PNG, JPG, atau WEBP yang valid", 400);
    }

    const [mimeType, ext] = verified;
    const filename = `${randomUUID()}.${ext}`;
    const dir = questionBankMediaDirectory();
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, filename);
    await writeFile(target, bytes, { flag: "wx" });

    try {
      const media = await prisma.questionBankMedia.create({
        data: { filename, mimeType, size: bytes.length, uploadedBy: teacher.teacherId },
      });
      return successResponse({
        id: media.id,
        imageUrl: `/api/question-banks/media/${media.id}`,
        fileName: path.basename(image.name || filename),
        size: bytes.length,
      });
    } catch (dbErr) {
      await unlink(target).catch(() => {});
      throw dbErr;
    }
  } catch (err: any) {
    if (err instanceof AppError) {
      return errorResponse(err.code, err.message, err.statusCode, err.details);
    }
    return errorResponse("INTERNAL_SERVER_ERROR", safeErrorMessage(err, "Gagal mengunggah gambar"), 500);
  }
}
