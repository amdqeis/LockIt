import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";

const examId = process.argv[2];

async function main() {
  assert.ok(typeof examId === "string" && /^[\da-f-]{36}$/i.test(examId), "Pass the exam UUID to retry its failed grading jobs.");
  const result = await prisma.gradingJob.updateMany({
    where: { status: "failed", student: { examId, status: "submitted" } },
    data: { status: "queued", attempts: 0, claimToken: null, lastError: null, availableAt: new Date() },
  });
  console.log(`Requeued ${result.count} failed grading job(s).`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
