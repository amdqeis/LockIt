import { NextResponse, type NextRequest } from "next/server";

function privateRedirect(target: string, request: NextRequest) {
  const response = NextResponse.redirect(new URL(target, request.url));
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/") {
    // 1. Jika sudah login sebagai guru/admin, langsung forward ke dashboard
    const hasTeacherSession = request.cookies.get("hasTeacherSession")?.value === "1";
    if (hasTeacherSession) {
      return privateRedirect("/dashboard", request);
    }

    // 2. Jika siswa di tengah melakukan ujian, langsung forward ke pengerjaan ujian
    const studentSession = request.cookies.get("studentSession")?.value;
    const studentBrowser = request.cookies.get("studentBrowser")?.value;
    if (studentSession && studentBrowser) {
      try {
        const backendUrl = process.env.INTERNAL_BACKEND_URL || "http://127.0.0.1:3001";
        const response = await fetch(`${backendUrl}/api/exam-session/waiting`, {
          headers: {
            cookie: `studentSession=${encodeURIComponent(studentSession)}; studentBrowser=${encodeURIComponent(studentBrowser)}`,
          },
          cache: "no-store",
          signal: AbortSignal.timeout(1200),
        });

        if (response.ok) {
          const body = await response.json();
          const student = body?.data?.student;
          const exam = body?.data?.exam;
          const isExamEnded = Boolean(exam?.endTime && Date.parse(exam.endTime) <= Date.now());

          if (
            student &&
            exam &&
            ["active", "disconnected"].includes(student.status) &&
            exam.status === "active" &&
            !isExamEnded
          ) {
            return privateRedirect("/exam/session", request);
          }
        }
      } catch {
        // Fallback jika backend internal tidak dapat dihubungi dari edge middleware
      }
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/"],
};

