import { NextRequest, NextResponse } from "next/server";
import { errorResponse } from "@/lib/response";
import { handleExamSubmit } from "@/services/exam-submission";

function finalizeSubmissionResponse(response: NextResponse) {
  response.cookies.set("studentSession", "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function POST(req: NextRequest) {
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return errorResponse("INVALID_BODY", "Gagal membaca request body", 400);
  }

  const result = await handleExamSubmit({
    rawBody,
    studentSessionToken: req.cookies.get("studentSession")?.value,
    studentBrowserToken: req.cookies.get("studentBrowser")?.value,
    buildFallbackRequest: () => req,
  });

  const response = NextResponse.json(result.body, {
    status: result.status,
    headers: { "Cache-Control": "private, no-store" },
  });
  return result.status === 200 ? finalizeSubmissionResponse(response) : response;
}
