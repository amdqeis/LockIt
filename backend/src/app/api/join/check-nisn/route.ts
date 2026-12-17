import { NextRequest } from "next/server";
import { checkAdmissionIdentity, checkAdmissionNetwork, recordAdmissionFailure } from "@/lib/admission-rate-limit";
import { findBrowserIdentity } from "@/lib/browser-identity";
import { prisma } from "@/lib/prisma";
import { getClientIp } from "@/lib/rate-limit";
import { errorResponse, successResponse } from "@/lib/response";

const noStore = { "Cache-Control": "private, no-store" };

export async function POST(req: NextRequest) {
  try {
    const clientIp = getClientIp(req.headers);
    const networkLimit = checkAdmissionNetwork(clientIp, "check-nisn");
    if (networkLimit) return networkLimit;

    const body = await req.json().catch(() => null);
    const nisn = typeof body?.nisn === "string" ? body.nisn.trim() : "";
    if (!/^\d{10}$/.test(nisn)) {
      return recordAdmissionFailure(clientIp, errorResponse("INVALID_NISN", "NISN harus terdiri dari 10 angka.", 400, undefined, noStore));
    }

    const browser = await findBrowserIdentity(req);
    const identityLimit = checkAdmissionIdentity(
      browser ? `browser:${browser.id}` : `nisn:${clientIp}|${nisn}`,
      "check-nisn"
    );
    if (identityLimit) return identityLimit;

    const student = await prisma.classroomStudent.findFirst({
      where: { nisn, classroom: { isArchived: false, gradeLevel: { isArchived: false } } },
      select: { id: true },
    });
    if (!student) {
      return recordAdmissionFailure(clientIp, errorResponse("NISN_NOT_REGISTERED", "NISN tidak terdaftar di kelas aktif. Periksa kembali NISN Anda atau hubungi guru.", 404, undefined, noStore));
    }

    return successResponse({ registered: true }, 200, noStore);
  } catch {
    return errorResponse("INTERNAL_SERVER_ERROR", "NISN belum dapat diperiksa. Coba lagi.", 500, undefined, noStore);
  }
}
