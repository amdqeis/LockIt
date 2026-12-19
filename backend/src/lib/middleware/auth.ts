import { NextRequest } from "next/server";
import { verifyAccessToken, verifyStudentSessionToken, hashStudentToken, TeacherJwtPayload, StudentTokenPayload } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { findBrowserIdentity } from "@/lib/browser-identity";
import { UnauthorizedError, ForbiddenError, AppError } from "@/lib/errors";

export async function authenticateTeacher(req: NextRequest): Promise<TeacherJwtPayload> {
  const authHeader = req.headers.get("authorization");
  let token: string | null = null;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7);
  } else {
    token = req.cookies.get("accessToken")?.value ?? null;
  }

  if (!token) {
    throw new UnauthorizedError("Token autentikasi tidak ditemukan. Silakan login.");
  }

  const payload = verifyAccessToken(token);
  if (!payload) {
    throw new UnauthorizedError("Token tidak valid atau telah kedaluwarsa.");
  }

  const teacher = await prisma.teacher.findUnique({
    where: { id: payload.teacherId },
    select: { id: true, email: true, fullName: true, role: true, isActive: true, sessionVersion: true },
  });

  if (!teacher || !teacher.isActive) {
    throw new UnauthorizedError("Akun guru tidak aktif atau tidak ditemukan.");
  }

  if (!payload.sessionVersion || teacher.sessionVersion !== payload.sessionVersion) {
    throw new UnauthorizedError("Sesi telah dibatalkan atau dipulihkan. Silakan login kembali.");
  }

  return {
    ...payload,
    role: teacher.role,
    sessionVersion: teacher.sessionVersion,
  };
}

// ─── RBAC GUARD ──────────────────────────────────────────────────────────────
// Role diambil dari JWT (di-sign server) — tidak bisa ditamper client.
// Tidak butuh DB lookup tambahan sehingga latency guard ini minimal.

export function assertTeacherExamAccess(teacher: TeacherJwtPayload, exam: { teacherId: string }): void {
  if (process.env.EDUQUAS_STRICT_EXAM_OWNERSHIP === "1" && teacher.role !== "ADMIN" && exam.teacherId !== teacher.teacherId) {
    throw new ForbiddenError("Anda tidak memiliki akses ke ujian ini.");
  }
}

export async function requireAdmin(req: NextRequest): Promise<TeacherJwtPayload> {
  const payload = await authenticateTeacher(req);
  if (payload.role !== "ADMIN") {
    throw new ForbiddenError("Akses hanya untuk Administrator.");
  }
  return payload;
}

// ─────────────────────────────────────────────────────────────────────────────

export interface AuthenticateStudentOptions {
  skipSubmittedCheck?: boolean;
}

export async function authenticateStudent(
  req: NextRequest,
  options?: AuthenticateStudentOptions
): Promise<{ student: any; payload: StudentTokenPayload }> {
  const cookieToken = req.cookies.get("studentSession")?.value;
  const headerToken = req.headers.get("x-student-session");
  const token = cookieToken || headerToken;

  if (!token) {
    throw new UnauthorizedError("Sesi ujian peserta tidak ditemukan. Silakan join ulang.");
  }

  const payload = verifyStudentSessionToken(token);
  if (!payload) {
    throw new UnauthorizedError("Sesi ujian tidak valid atau kedaluwarsa.");
  }

  // LOW-04: Lookup menggunakan hash — JWT asli tidak pernah digunakan untuk query DB
  const tokenHash = hashStudentToken(token);
  const student = await prisma.student.findFirst({
    where: {
      id: payload.studentId,
      sessionTokenHash: tokenHash,
    },
    include: { exam: true },
  });

  if (!student) {
    // Bisa berarti: student tidak ada, atau token sudah digantikan oleh login baru
    throw new UnauthorizedError("Sesi tidak valid atau telah digantikan oleh sesi baru.");
  }

  const browser = await findBrowserIdentity(req);
  if (student.browserIdentityId && (!browser || browser.id !== student.browserIdentityId)) {
      throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi NISN ini terikat ke browser lain. Minta persetujuan pengawas untuk berpindah.", 409);
  }
  if (!student.browserIdentityId && browser) {
    await prisma.student.updateMany({ where: { id: student.id, browserIdentityId: null, sessionTokenHash: tokenHash }, data: { browserIdentityId: browser.id, browserHeartbeatAt: new Date() } });
    const claimed = await prisma.student.findUnique({ where: { id: student.id }, select: { browserIdentityId: true } });
    if (claimed?.browserIdentityId !== browser.id) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi NISN ini sedang digunakan di browser lain.", 409);
    const lease = await prisma.studentBrowserLease.upsert({ where: { nisn: student.nisn }, create: { nisn: student.nisn, ownerBrowserId: browser.id, studentId: student.id, lastHeartbeatAt: new Date() }, update: {} });
    if (lease.ownerBrowserId !== browser.id) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi NISN ini sedang digunakan di browser lain.", 409);
    await prisma.studentBrowserLease.update({ where: { nisn: student.nisn }, data: { studentId: student.id, lastHeartbeatAt: new Date() } });
    student.browserIdentityId = browser.id;
  }
  if (browser && student.browserIdentityId) {
    const lease = await prisma.studentBrowserLease.findUnique({ where: { nisn: student.nisn }, select: { ownerBrowserId: true } })
      ?? await prisma.studentBrowserLease.upsert({ where: { nisn: student.nisn }, create: { nisn: student.nisn, ownerBrowserId: student.browserIdentityId, studentId: student.id, lastHeartbeatAt: new Date() }, update: {}, select: { ownerBrowserId: true } });
    if (lease.ownerBrowserId !== browser.id) throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi NISN ini telah dipindahkan ke browser lain.", 409);
  }

  // Guard: Tolak token jika siswa sudah menyelesaikan & mengumpulkan ujian (403)
  if (!options?.skipSubmittedCheck && student.status === "submitted") {
    throw new AppError(
      "ALREADY_SUBMITTED",
      "Ujian ini sudah dikumpulkan. Anda tidak dapat mengakses sesi ujian kembali.",
      403
    );
  }

  return { student, payload };
}
