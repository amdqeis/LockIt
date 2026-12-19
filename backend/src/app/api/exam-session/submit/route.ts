import { NextRequest, NextResponse } from "next/server";
import { errorResponse } from "@/lib/response";
import { handleExamSubmit } from "@/services/exam-submission";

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

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { "Cache-Control": "private, no-store" },
  });
}
