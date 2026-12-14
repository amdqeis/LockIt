-- CreateEnum
CREATE TYPE "GradingStatus" AS ENUM ('queued', 'processing', 'completed', 'failed');

-- CreateTable
CREATE TABLE "grading_jobs" (
    "student_id" TEXT NOT NULL,
    "status" "GradingStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claim_token" TEXT,
    "last_error" TEXT,
    "completed_at" TIMESTAMPTZ,
    "final_score" DOUBLE PRECISION,
    "total_points" DOUBLE PRECISION,
    "earned_points" DOUBLE PRECISION,
    "correct_count" INTEGER,
    "pending_manual_count" INTEGER,
    "total_questions" INTEGER,

    CONSTRAINT "grading_jobs_pkey" PRIMARY KEY ("student_id")
);

-- CreateIndex
CREATE INDEX "grading_jobs_status_available_at_idx" ON "grading_jobs"("status", "available_at");

-- AddForeignKey
ALTER TABLE "grading_jobs" ADD CONSTRAINT "grading_jobs_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

