ALTER TABLE "exams" ALTER COLUMN "access_code" DROP NOT NULL;
UPDATE "exams" SET "access_code" = NULL WHERE "status" IN ('ended', 'archived');

DO $$
DECLARE
  exam_row RECORD;
  candidate TEXT;
BEGIN
  FOR exam_row IN SELECT "id" FROM "exams" WHERE "access_code" IS NOT NULL AND "access_code" !~ '^[0-9]{6}$' LOOP
    LOOP
      candidate := lpad(floor(random() * 1000000)::bigint::text, 6, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "exams" WHERE "access_code" = candidate);
    END LOOP;
    UPDATE "exams" SET "access_code" = candidate WHERE "id" = exam_row."id";
  END LOOP;
END $$;

ALTER TABLE "exams" ADD CONSTRAINT "exams_access_code_numeric_check"
  CHECK ("access_code" IS NULL OR "access_code" ~ '^[0-9]{6}$');

CREATE TABLE "classroom_students" (
  "id" TEXT NOT NULL,
  "classroom_id" TEXT NOT NULL,
  "nisn" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "classroom_students_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "classroom_students_classroom_id_nisn_key" ON "classroom_students"("classroom_id", "nisn");
CREATE INDEX "classroom_students_nisn_idx" ON "classroom_students"("nisn");
ALTER TABLE "classroom_students" ADD CONSTRAINT "classroom_students_classroom_id_fkey"
  FOREIGN KEY ("classroom_id") REFERENCES "classrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "students" ADD COLUMN "browser_identity_id" TEXT;
ALTER TABLE "students" ADD COLUMN "browser_heartbeat_at" TIMESTAMPTZ;
ALTER TABLE "students" ADD COLUMN "takeover_browser_id" TEXT;
ALTER TABLE "students" ADD COLUMN "takeover_requested_at" TIMESTAMPTZ;
ALTER TABLE "students" ADD COLUMN "takeover_approved_until" TIMESTAMPTZ;

CREATE TABLE "student_browser_leases" (
  "nisn" TEXT NOT NULL,
  "owner_browser_id" TEXT NOT NULL,
  "student_id" TEXT,
  "last_heartbeat_at" TIMESTAMPTZ NOT NULL,
  "transfer_browser_id" TEXT,
  "transfer_requested_at" TIMESTAMPTZ,
  "transfer_approved_until" TIMESTAMPTZ,
  "updated_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "student_browser_leases_pkey" PRIMARY KEY ("nisn")
);
CREATE INDEX "student_browser_leases_student_id_idx" ON "student_browser_leases"("student_id");

WITH latest_browser AS (
  SELECT DISTINCT ON ("student_id") "student_id", "browser_id"
  FROM "browser_students"
  ORDER BY "student_id", "linked_at" DESC, "browser_id"
)
UPDATE "students" AS s
SET "browser_identity_id" = b."browser_id", "browser_heartbeat_at" = CURRENT_TIMESTAMP
FROM latest_browser AS b
WHERE b."student_id" = s."id"
  AND s."status" IN ('waiting', 'accepted', 'active', 'disconnected');

WITH latest_active AS (
  SELECT DISTINCT ON (s."nisn") s."nisn", s."browser_identity_id", s."id", COALESCE(s."browser_heartbeat_at", CURRENT_TIMESTAMP) AS heartbeat
  FROM "students" AS s
  WHERE s."browser_identity_id" IS NOT NULL
    AND s."status" IN ('waiting', 'accepted', 'active', 'disconnected')
  ORDER BY s."nisn", s."browser_heartbeat_at" DESC NULLS LAST, s."joined_at" DESC
)
INSERT INTO "student_browser_leases" ("nisn", "owner_browser_id", "student_id", "last_heartbeat_at", "updated_at")
SELECT "nisn", "browser_identity_id", "id", "heartbeat", CURRENT_TIMESTAMP FROM latest_active
ON CONFLICT ("nisn") DO NOTHING;
