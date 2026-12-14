CREATE TABLE "question_bank_xml_imports" (
    "id" TEXT NOT NULL,
    "bank_id" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "question_bank_xml_imports_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "question_bank_xml_imports_bank_id_content_hash_key"
    ON "question_bank_xml_imports"("bank_id", "content_hash");

ALTER TABLE "question_bank_xml_imports"
    ADD CONSTRAINT "question_bank_xml_imports_bank_id_fkey"
    FOREIGN KEY ("bank_id") REFERENCES "question_banks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
