import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { hashStudentToken, verifyStudentSessionToken } from "@/lib/auth";
import { hashBrowserToken } from "@/lib/browser-identity";
import { AppError, UnauthorizedError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { authenticateStudent } from "@/lib/middleware/auth";
import { prisma } from "@/lib/prisma";
import {
  normalizeAnswerSelection,
  submitBodySchema,
  type AnswerConflict,
  type BatchAnswerEditInput,
  type CanonicalAnswerRow,
  type PreparedAnswerEdit,
} from "@/lib/student-answer";
import { parseStudentAssignment } from "@/lib/student-assignment";
import { isExamEnded } from "@/lib/proctoring-events";

// Autosave, manual submit and automatic collection serialize on the participant row.
export async function lockExamStudent(tx: Prisma.TransactionClient, studentId: string) {
  await tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId} FOR UPDATE`;
}

export const receiptJobSelect = {
  status: true, finalScore: true, pendingManualCount: true,
} satisfies Prisma.GradingJobSelect;

type Collected = {
  id: string;
  name: string;
  examId: string;
  title: string;
  settings: unknown;
  examStatus: string;
  examEndTime: Date | null;
  submittedAt: Date;
};

// The normal browser path verifies the binding and records the submission in one round trip.
// UPDATE locks the same student row as autosave. PostgreSQL rechecks its predicates after concurrent updates.
export function boundExamSessionFromTokens(token?: string, browserToken?: string) {
  if (!token || !browserToken) return null;
  const payload = verifyStudentSessionToken(token);
  if (!payload) return null;
  return { ...payload, tokenHash: hashStudentToken(token), browserHash: hashBrowserToken(browserToken) };
}

export function boundExamSession(req: NextRequest) {
  return boundExamSessionFromTokens(
    req.cookies.get("studentSession")?.value,
    req.cookies.get("studentBrowser")?.value,
  );
}

export async function collectBoundExamStudent(req: NextRequest) {
  const session = boundExamSession(req);
  if (!session) return null;
  const [collected] = await prisma.$queryRaw<Collected[]>`
    WITH locked AS MATERIALIZED (
      SELECT s.id, s.exam_id
      FROM students s
      JOIN exams e ON e.id = s.exam_id
      JOIN browser_identities b ON b.id = s.browser_identity_id
      JOIN student_browser_leases l ON l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = b.id
      WHERE s.id = ${session.studentId} AND s.exam_id = ${session.examId} AND s.nisn = ${session.nisn}
        AND s.session_token_hash = ${session.tokenHash} AND s.status IN ('active', 'disconnected')
        AND NOT s.is_locked AND NOT s.recovery_required
        AND e.status = 'active'
        AND b.token_hash = ${session.browserHash} AND b.expires_at > clock_timestamp()
      FOR UPDATE OF s
    ), collected AS (
      UPDATE students s SET status = 'submitted', submitted_at = clock_timestamp()
      FROM locked l
      JOIN exams e ON e.id = l.exam_id
      WHERE s.id = l.id
        AND e.status = 'active'
        AND (e.end_time IS NULL OR e.end_time > clock_timestamp())
      RETURNING s.id, s.name, s.exam_id AS "examId", e.title, e.settings, e.status AS "examStatus", e.end_time AS "examEndTime", s.submitted_at AS "submittedAt"
    ), queued AS (
      INSERT INTO grading_jobs (student_id) SELECT id FROM collected ON CONFLICT (student_id) DO NOTHING
    )
    SELECT * FROM collected
  `;
  return collected ?? null;
}

export function submissionReceipt(
  student: {
    id: string;
    name: string;
    submittedAt: Date | null;
    exam: { title: string; settings: unknown; status?: string; endTime?: Date | string | null };
  },
  job: Prisma.GradingJobGetPayload<{ select: typeof receiptJobSelect }> | null,
) {
  const settings = student.exam.settings && typeof student.exam.settings === "object"
    ? student.exam.settings as Record<string, unknown> : {};
  const showScoreToStudent = settings.show_score_to_student !== false;
  const examEnded = student.exam.status !== undefined
    ? isExamEnded({ status: student.exam.status, endTime: student.exam.endTime ?? null })
    : false;
  return {
    message: "Ujian berhasil dikumpulkan. Terima kasih telah mengerjakan!",
    studentId: student.id,
    studentName: student.name,
    status: "submitted" as const,
    exam: { title: student.exam.title },
    submittedAt: student.submittedAt?.toISOString() ?? null,
    showScoreToStudent,
    allowAnswerReview: settings.allow_answer_review === true,
    canReview: settings.allow_answer_review === true && examEnded && (!job || job.status === "completed"),
    gradingStatus: job?.status ?? "completed",
    score: showScoreToStudent && job?.status === "completed" ? job.finalScore : null,
    ...(showScoreToStudent && job?.status === "completed" ? { pendingManualCount: job.pendingManualCount ?? 0 } : {}),
  };
}

type QuestionMeta = {
  id: string;
  examId: string;
  type: string;
  options: unknown;
};

type QuestionMetaSnapshot = {
  expiresAt: number;
  byId: Map<string, QuestionMeta>;
};

type LatestExamMetaSnapshot = {
  revision: number;
  expiresAt: number;
  byId: Map<string, QuestionMeta>;
};

const questionMetaCache = new Map<string, QuestionMetaSnapshot>();
const questionMetaInflight = new Map<string, Promise<Map<string, QuestionMeta>>>();
const latestExamMetaCache = new Map<string, LatestExamMetaSnapshot>();
const latestExamMetaInflight = new Map<string, Promise<{ revision: number; byId: Map<string, QuestionMeta> } | null>>();

function rememberLatestExamMeta(examId: string, examRevision: number, byId: Map<string, QuestionMeta>) {
  if (byId.size > 2000) return;
  const existing = latestExamMetaCache.get(examId);
  if (existing && existing.revision > examRevision && existing.expiresAt > Date.now()) {
    return;
  }
  if (latestExamMetaCache.size >= 16 && !latestExamMetaCache.has(examId)) {
    const oldest = latestExamMetaCache.keys().next().value;
    if (oldest !== undefined) latestExamMetaCache.delete(oldest);
  }
  latestExamMetaCache.set(examId, { revision: examRevision, expiresAt: Date.now() + 300_000, byId });
}

export function invalidateLatestExamQuestionMeta(examId: string) {
  latestExamMetaCache.delete(examId);
}

async function readLatestExamQuestionMeta(
  examId: string,
): Promise<{ revision: number; byId: Map<string, QuestionMeta> } | null> {
  const existing = latestExamMetaCache.get(examId);
  if (existing && existing.expiresAt > Date.now()) {
    return { revision: existing.revision, byId: existing.byId };
  }
  latestExamMetaCache.delete(examId);

  const examDelegate = (prisma as unknown as {
    exam?: {
      findUnique?: (args: {
        where: { id: string };
        select: {
          revision: true;
          questions: { select: { id: true; examId: true; type: true; options: true } };
        };
      }) => Promise<{ revision: number; questions: QuestionMeta[] } | null>;
    };
  }).exam;
  if (typeof examDelegate?.findUnique !== "function") {
    return null;
  }

  const inflight = latestExamMetaInflight.get(examId);
  if (inflight) return inflight;

  const fetchPromise = examDelegate.findUnique({
    where: { id: examId },
    select: {
      revision: true,
      questions: { select: { id: true, examId: true, type: true, options: true } },
    },
  }).then((exam) => {
    if (!exam) return null;
    const byId = new Map(exam.questions.map((row) => [row.id, row]));
    if (byId.size <= 2000) {
      if (questionMetaCache.size >= 16) {
        const oldest = questionMetaCache.keys().next().value;
        if (oldest !== undefined) questionMetaCache.delete(oldest);
      }
      questionMetaCache.set(`${examId}:${exam.revision}`, { expiresAt: Date.now() + 300_000, byId });
      rememberLatestExamMeta(examId, exam.revision, byId);
    }
    return { revision: exam.revision, byId };
  }).finally(() => {
    latestExamMetaInflight.delete(examId);
  });

  latestExamMetaInflight.set(examId, fetchPromise);
  return fetchPromise;
}

async function loadExamQuestionMetaMap(
  examId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<Map<string, QuestionMeta>> {
  const rows = await db.question.findMany({
    where: { examId },
    select: { id: true, examId: true, type: true, options: true },
  });
  return new Map(rows.map((row) => [row.id, row]));
}

async function readCachedExamQuestionMeta(
  examId: string,
  examRevision: number,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<Map<string, QuestionMeta>> {
  const key = `${examId}:${examRevision}`;
  const existing = questionMetaCache.get(key);
  if (existing && existing.expiresAt > Date.now()) {
    rememberLatestExamMeta(examId, examRevision, existing.byId);
    return existing.byId;
  }
  questionMetaCache.delete(key);

  if (db === prisma) {
    const inflight = questionMetaInflight.get(key);
    if (inflight) return inflight;
  }

  const fetchPromise = loadExamQuestionMetaMap(examId, db).then((byId) => {
    if (byId.size <= 2000) {
      if (questionMetaCache.size >= 16) {
        const oldest = questionMetaCache.keys().next().value;
        if (oldest !== undefined) questionMetaCache.delete(oldest);
      }
      questionMetaCache.set(key, { expiresAt: Date.now() + 300_000, byId });
      rememberLatestExamMeta(examId, examRevision, byId);
    }
    return byId;
  }).finally(() => {
    if (db === prisma) questionMetaInflight.delete(key);
  });

  if (db === prisma) {
    questionMetaInflight.set(key, fetchPromise);
  }
  return fetchPromise;
}

export async function prepareBoundSubmitBatchEdits(
  examId: string,
  rawEdits: BatchAnswerEditInput[],
): Promise<
  | { eligible: true; examRevision: number | null; preparedEdits: PreparedAnswerEdit[] }
  | { eligible: false }
> {
  if (rawEdits.length === 0) {
    return { eligible: true, examRevision: null, preparedEdits: [] };
  }

  const seenQuestionIds = new Set<string>();
  for (const edit of rawEdits) {
    if (seenQuestionIds.has(edit.questionId)) {
      return { eligible: false };
    }
    seenQuestionIds.add(edit.questionId);
  }

  const meta = await readLatestExamQuestionMeta(examId);
  if (!meta) {
    return { eligible: false };
  }

  const preparedEdits: PreparedAnswerEdit[] = [];
  for (const edit of rawEdits) {
    const question = meta.byId.get(edit.questionId);
    if (!question || question.examId !== examId) {
      invalidateLatestExamQuestionMeta(examId);
      return { eligible: false };
    }
    const selection = normalizeAnswerSelection(question, edit.selectedOption);
    if (!selection.ok) {
      return { eligible: false };
    }
    preparedEdits.push({
      questionId: edit.questionId,
      selectedOption: selection.value,
      baseEditId: edit.baseEditId ?? null,
      editId: edit.editId,
    });
  }

  return { eligible: true, examRevision: meta.revision, preparedEdits };
}

export type BoundSubmitBatchResult =
  | {
      outcome: "submitted" | "replayed";
      studentId: string;
      studentName: string;
      examId: string;
      receipt: ReturnType<typeof submissionReceipt>;
    }
  | {
      outcome: "fallback";
    };

type BoundSubmitRequest = {
  session: NonNullable<ReturnType<typeof boundExamSession>>;
  examRevision: number | null;
  preparedEdits: PreparedAnswerEdit[];
};

type SqlBatchRow = {
  idx: number;
  outcome: "submitted" | "replayed" | "fallback";
  revisionMismatch: boolean;
  studentId: string | null;
  studentName: string | null;
  examId: string | null;
  examTitle: string | null;
  examSettings: unknown;
  submittedAt: Date | null;
  examStatus: string | null;
  examEndTime: Date | null;
  gradingStatus: string | null;
  finalScore: number | null;
  pendingManualCount: number | null;
};

type PendingSubmitItem = {
  request: BoundSubmitRequest;
  resolve: (result: BoundSubmitBatchResult) => void;
};

const SUBMIT_BATCH_MAX_STUDENTS = 80;
const SUBMIT_BATCH_MAX_EDITS = 512;
const SUBMIT_BATCH_WAIT_MS = 10;

const pendingSubmitQueue: PendingSubmitItem[] = [];
let submitFlushTimer: NodeJS.Timeout | null = null;
let submitFlushInFlight = false;

async function executeBoundSubmitBatchSql(
  items: PendingSubmitItem[],
  deferGradingForBacklog: boolean,
): Promise<BoundSubmitBatchResult[]> {
  const payload = items.map((item, idx) => ({
    idx,
    student_id: item.request.session.studentId,
    exam_id: item.request.session.examId,
    nisn: item.request.session.nisn,
    token_hash: item.request.session.tokenHash,
    browser_hash: item.request.session.browserHash,
    exam_revision: item.request.examRevision,
    edits: item.request.preparedEdits.map((edit) => ({
      id: randomUUID(),
      question_id: edit.questionId,
      selected_option: edit.selectedOption,
      base_edit_id: edit.baseEditId,
      edit_id: edit.editId,
    })),
  }));

  const lockedStudentIds = [...new Set(items.map((item) => item.request.session.studentId))].sort();
  const rows = await prisma.$transaction(async (tx) => {
    // Acquire ordered participant row locks first so the CTE statement gets a fresh READ COMMITTED snapshot after any concurrent autosave commits.
    await tx.$queryRaw`
      SELECT id FROM students WHERE id IN (${Prisma.join(lockedStudentIds)}) ORDER BY id FOR UPDATE
    `;

    return tx.$queryRaw<SqlBatchRow[]>`
    WITH batch_req AS MATERIALIZED (
      SELECT
        x.idx,
        x.student_id,
        x.exam_id,
        x.nisn,
        x.token_hash,
        x.browser_hash,
        x.exam_revision,
        x.edits,
        jsonb_array_length(x.edits) AS edit_count
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(
        idx int,
        student_id text,
        exam_id text,
        nisn text,
        token_hash text,
        browser_hash text,
        exam_revision int,
        edits jsonb
      )
    ),
    locked AS MATERIALIZED (
      SELECT
        r.idx,
        r.student_id,
        r.exam_id,
        r.exam_revision,
        r.edits,
        r.edit_count,
        s.name AS student_name,
        s.status::text AS student_status,
        s.is_locked,
        s.recovery_required,
        s.assigned_questions,
        s.submitted_at AS existing_submitted_at,
        e.title AS exam_title,
        e.settings AS exam_settings,
        e.status::text AS exam_status,
        e.end_time AS exam_end_time,
        e.revision AS current_exam_revision
      FROM batch_req r
      JOIN students s ON s.id = r.student_id
      JOIN exams e ON e.id = s.exam_id
      JOIN browser_identities b ON b.id = s.browser_identity_id
      JOIN student_browser_leases l ON l.nisn = s.nisn AND l.student_id = s.id AND l.owner_browser_id = b.id
      WHERE s.exam_id = r.exam_id
        AND s.nisn = r.nisn
        AND s.session_token_hash = r.token_hash
        AND b.token_hash = r.browser_hash
        AND b.expires_at > clock_timestamp()
        AND s.status IN ('active', 'disconnected', 'submitted')
    ),
    ts AS MATERIALIZED (
      SELECT clock_timestamp() AS now_ts
    ),
    req_edits AS MATERIALIZED (
      SELECT
        l.idx,
        l.student_id,
        ed.id AS new_answer_id,
        ed.question_id,
        ed.selected_option,
        ed.base_edit_id,
        ed.edit_id,
        a.selected_option AS cur_selected_option,
        a.edit_id AS cur_edit_id,
        a.answered_at AS cur_answered_at,
        CASE
          WHEN jsonb_typeof(l.assigned_questions) = 'object'
           AND jsonb_typeof(l.assigned_questions->'questionIds') = 'array'
          THEN (
            NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(l.assigned_questions->'questionIds') q0(elem)
              WHERE jsonb_typeof(q0.elem) = 'string'
            )
            OR EXISTS (
              SELECT 1
              FROM jsonb_array_elements(l.assigned_questions->'questionIds') q(elem)
              WHERE jsonb_typeof(q.elem) = 'string'
                AND (q.elem #>> '{}') = ed.question_id
            )
          )
          ELSE true
        END AS is_assigned
      FROM locked l
      CROSS JOIN LATERAL jsonb_to_recordset(l.edits) AS ed(
        id text,
        question_id text,
        selected_option text,
        base_edit_id text,
        edit_id text
      )
      LEFT JOIN answers a
        ON a.student_id = l.student_id
       AND a.question_id = ed.question_id
    ),
    edit_checks AS MATERIALIZED (
      SELECT
        re.idx,
        BOOL_AND(re.is_assigned) AS all_assigned,
        BOOL_AND(
          (re.cur_edit_id IS NOT NULL AND re.cur_edit_id = re.edit_id AND re.cur_selected_option IS NOT DISTINCT FROM re.selected_option)
          OR
          (re.cur_edit_id IS DISTINCT FROM re.edit_id AND re.cur_edit_id IS NOT DISTINCT FROM re.base_edit_id)
        ) AS all_versions_ok,
        BOOL_AND(
          re.cur_edit_id IS NOT NULL
          AND re.cur_edit_id = re.edit_id
          AND re.cur_selected_option IS NOT DISTINCT FROM re.selected_option
        ) AS all_replayed
      FROM req_edits re
      GROUP BY re.idx
    ),
    eligible_submit AS MATERIALIZED (
      SELECT l.*
      FROM locked l
      CROSS JOIN ts
      LEFT JOIN edit_checks ec ON ec.idx = l.idx
      WHERE l.student_status IN ('active', 'disconnected')
        AND NOT l.is_locked
        AND NOT l.recovery_required
        AND l.exam_status = 'active'
        AND (l.exam_end_time IS NULL OR l.exam_end_time > ts.now_ts)
        AND (l.edit_count = 0 OR (
          l.current_exam_revision = l.exam_revision
          AND COALESCE(ec.all_assigned, false)
          AND COALESCE(ec.all_versions_ok, false)
        ))
    ),
    eligible_replay AS MATERIALIZED (
      SELECT l.*
      FROM locked l
      LEFT JOIN edit_checks ec ON ec.idx = l.idx
      WHERE l.student_status = 'submitted'
        AND (l.edit_count = 0 OR (
          l.current_exam_revision = l.exam_revision
          AND COALESCE(ec.all_replayed, false)
        ))
    ),
    upserted_answers AS (
      INSERT INTO answers (id, student_id, question_id, selected_option, edit_id, answered_at, updated_at)
      SELECT
        re.new_answer_id,
        re.student_id,
        re.question_id,
        re.selected_option,
        re.edit_id,
        COALESCE(re.cur_answered_at, CASE WHEN re.selected_option IS NOT NULL THEN ts.now_ts ELSE NULL END),
        ts.now_ts
      FROM eligible_submit es
      CROSS JOIN ts
      JOIN req_edits re ON re.idx = es.idx
      WHERE re.cur_edit_id IS DISTINCT FROM re.edit_id
      ON CONFLICT (student_id, question_id) DO UPDATE SET
        selected_option = EXCLUDED.selected_option,
        edit_id = EXCLUDED.edit_id,
        answered_at = COALESCE(answers.answered_at, EXCLUDED.answered_at),
        updated_at = EXCLUDED.updated_at
      RETURNING student_id
    ),
    updated_students AS (
      UPDATE students s
      SET status = 'submitted', submitted_at = ts.now_ts
      FROM eligible_submit es
      CROSS JOIN ts
      WHERE s.id = es.student_id
      RETURNING
        es.idx,
        s.id,
        s.name,
        s.exam_id AS "examId",
        es.exam_title AS title,
        es.exam_settings AS settings,
        es.exam_status AS "examStatus",
        es.exam_end_time AS "examEndTime",
        s.submitted_at AS "submittedAt"
    ),
    enqueued_jobs AS (
      INSERT INTO grading_jobs (student_id, available_at)
      SELECT
        us.id,
        CASE WHEN ${deferGradingForBacklog} THEN ts.now_ts + interval '2 seconds' ELSE ts.now_ts END
      FROM updated_students us
      CROSS JOIN ts
      ON CONFLICT (student_id) DO NOTHING
      RETURNING student_id
    )
    SELECT
      r.idx,
      CASE
        WHEN us.id IS NOT NULL THEN 'submitted'
        WHEN er.student_id IS NOT NULL THEN 'replayed'
        ELSE 'fallback'
      END AS outcome,
      (l.idx IS NOT NULL AND r.edit_count > 0 AND l.current_exam_revision IS DISTINCT FROM r.exam_revision) AS "revisionMismatch",
      COALESCE(us.id, er.student_id) AS "studentId",
      COALESCE(us.name, er.student_name) AS "studentName",
      COALESCE(us."examId", er.exam_id) AS "examId",
      COALESCE(us.title, er.exam_title) AS "examTitle",
      COALESCE(us.settings, er.exam_settings) AS "examSettings",
      COALESCE(us."submittedAt", er.existing_submitted_at) AS "submittedAt",
      COALESCE(us."examStatus", er.exam_status) AS "examStatus",
      COALESCE(us."examEndTime", er.exam_end_time) AS "examEndTime",
      CASE
        WHEN us.id IS NOT NULL THEN COALESCE(j_pre.status::text, 'queued')
        ELSE j_rep.status::text
      END AS "gradingStatus",
      CASE
        WHEN us.id IS NOT NULL THEN j_pre.final_score
        ELSE j_rep.final_score
      END AS "finalScore",
      CASE
        WHEN us.id IS NOT NULL THEN j_pre.pending_manual_count
        ELSE j_rep.pending_manual_count
      END AS "pendingManualCount",
      (SELECT count(*)::int FROM upserted_answers) AS "_upsertedCount",
      (SELECT count(*)::int FROM enqueued_jobs) AS "_enqueuedCount"
    FROM batch_req r
    LEFT JOIN locked l ON l.idx = r.idx
    LEFT JOIN updated_students us ON us.idx = r.idx
    LEFT JOIN grading_jobs j_pre ON j_pre.student_id = us.id
    LEFT JOIN eligible_replay er ON er.idx = r.idx
    LEFT JOIN grading_jobs j_rep ON j_rep.student_id = er.student_id
    ORDER BY r.idx
  `;
  }, { maxWait: 15_000, timeout: 15_000 });

  if (!Array.isArray(rows) || rows.length !== items.length) {
    return items.map(() => ({ outcome: "fallback" }));
  }

  return rows.map((row, idx) => {
    if (row.revisionMismatch) {
      invalidateLatestExamQuestionMeta(items[idx].request.session.examId);
    }
    if ((row.outcome === "submitted" || row.outcome === "replayed") && row.studentId && row.examId && row.examTitle !== null) {
      const receipt = submissionReceipt(
        {
          id: row.studentId,
          name: row.studentName ?? "",
          submittedAt: row.submittedAt,
          exam: {
            title: row.examTitle,
            settings: row.examSettings,
            status: row.examStatus ?? "active",
            endTime: row.examEndTime,
          },
        },
        row.gradingStatus
          ? {
              status: row.gradingStatus as "queued" | "processing" | "completed" | "failed",
              finalScore: row.finalScore,
              pendingManualCount: row.pendingManualCount,
            }
          : null,
      );
      return {
        outcome: row.outcome,
        studentId: row.studentId,
        studentName: row.studentName ?? "",
        examId: row.examId,
        receipt,
      };
    }
    return { outcome: "fallback" };
  });
}

function takeNextSubmitBatch(): PendingSubmitItem[] {
  const batch: PendingSubmitItem[] = [];
  const seenStudents = new Set<string>();
  let editCount = 0;
  let i = 0;

  while (i < pendingSubmitQueue.length && batch.length < SUBMIT_BATCH_MAX_STUDENTS) {
    const item = pendingSubmitQueue[i];
    const sid = item.request.session.studentId;
    if (seenStudents.has(sid)) {
      i += 1;
      continue;
    }
    const itemEdits = item.request.preparedEdits.length;
    if (batch.length > 0 && editCount + itemEdits > SUBMIT_BATCH_MAX_EDITS) {
      break;
    }
    pendingSubmitQueue.splice(i, 1);
    batch.push(item);
    seenStudents.add(sid);
    editCount += itemEdits;
  }

  return batch;
}

function scheduleSubmitFlush() {
  if (submitFlushInFlight) return;
  if (pendingSubmitQueue.length >= SUBMIT_BATCH_MAX_STUDENTS) {
    if (submitFlushTimer) {
      clearTimeout(submitFlushTimer);
      submitFlushTimer = null;
    }
    void drainSubmitBatches();
    return;
  }
  if (!submitFlushTimer && pendingSubmitQueue.length > 0) {
    submitFlushTimer = setTimeout(() => {
      submitFlushTimer = null;
      void drainSubmitBatches();
    }, SUBMIT_BATCH_WAIT_MS);
  }
}

async function drainSubmitBatches() {
  if (submitFlushInFlight) return;
  submitFlushInFlight = true;
  try {
    while (pendingSubmitQueue.length > 0) {
      const batch = takeNextSubmitBatch();
      if (batch.length === 0) break;
      const deferGradingForBacklog = batch.length >= 8 || pendingSubmitQueue.length > 0;
      let results: BoundSubmitBatchResult[];
      try {
        results = await executeBoundSubmitBatchSql(batch, deferGradingForBacklog);
      } catch {
        results = batch.map(() => ({ outcome: "fallback" }));
      }
      for (let i = 0; i < batch.length; i++) {
        batch[i].resolve(results[i] ?? { outcome: "fallback" });
      }
    }
  } finally {
    submitFlushInFlight = false;
    if (pendingSubmitQueue.length > 0) {
      scheduleSubmitFlush();
    }
  }
}

export function submitBoundExamStudentBatch(request: BoundSubmitRequest): Promise<BoundSubmitBatchResult> {
  return new Promise<BoundSubmitBatchResult>((resolve) => {
    pendingSubmitQueue.push({ request, resolve });
    scheduleSubmitFlush();
  });
}

function notifySubmission(examId: string, studentId: string, studentName: string, submittedAt: string | null) {
  try {
    (globalThis as any).io?.of("/teacher-dashboard").to(`exam:${examId}`).emit("student_submitted", {
      studentId, studentName, status: "submitted", submittedAt,
    });
  } catch {
    // A failed notification does not invalidate a committed submission.
  }
}

export type ExamSubmitInput = {
  rawBody: string;
  studentSessionToken?: string;
  studentBrowserToken?: string;
  buildFallbackRequest: () => NextRequest;
};

export type ExamSubmitHttpResult = {
  status: number;
  body: Record<string, unknown>;
};

function safeSubmitErrorMessage(err: unknown, fallback: string): string {
  if (process.env.NODE_ENV === "production") return fallback;
  return (err instanceof Error ? err.message : String(err)) || fallback;
}

function apiErrorBody(code: string, message: string, details?: unknown) {
  return {
    success: false as const,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export async function handleExamSubmit(input: ExamSubmitInput): Promise<ExamSubmitHttpResult> {
  try {
    let rawEdits: BatchAnswerEditInput[] = [];
    if (input.rawBody.trim().length > 0) {
      let body: unknown;
      try {
        body = JSON.parse(input.rawBody);
      } catch {
        return { status: 400, body: apiErrorBody("INVALID_BODY", "Request body harus berupa JSON") };
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { status: 400, body: apiErrorBody("INVALID_BODY", "Request body harus berupa objek JSON") };
      }
      const parsed = submitBodySchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          body: apiErrorBody("VALIDATION_ERROR", "Data pengumpulan ujian tidak valid", parsed.error.flatten()),
        };
      }
      rawEdits = parsed.data.edits ?? [];
    }

    const bound = boundExamSessionFromTokens(input.studentSessionToken, input.studentBrowserToken);
    if (bound) {
      const batchPrepared = await prepareBoundSubmitBatchEdits(bound.examId, rawEdits);
      if (batchPrepared.eligible) {
        const batched = await submitBoundExamStudentBatch({
          session: bound,
          examRevision: batchPrepared.examRevision,
          preparedEdits: batchPrepared.preparedEdits,
        });
        if (batched.outcome !== "fallback") {
          if (batched.outcome === "submitted") {
            notifySubmission(batched.examId, batched.studentId, batched.studentName, batched.receipt.submittedAt);
          }
          return { status: 200, body: { success: true, data: batched.receipt } };
        }
      }

      const { receipt, changed, examId, studentId, studentName } = await prisma.$transaction(async (tx) => {
        await lockExamStudent(tx, bound.studentId);
        const [current, browser, lease, [{ submittedAt }]] = await Promise.all([
          tx.student.findUnique({
            where: { id: bound.studentId },
            include: {
              exam: { select: { id: true, title: true, settings: true, status: true, endTime: true, revision: true } },
              gradingJob: { select: receiptJobSelect },
            },
          }),
          tx.browserIdentity.findUnique({
            where: { tokenHash: bound.browserHash },
            select: { id: true, expiresAt: true },
          }),
          tx.studentBrowserLease.findUnique({
            where: { nisn: bound.nisn },
            select: { ownerBrowserId: true, studentId: true },
          }),
          tx.$queryRaw<{ submittedAt: Date }[]>`SELECT clock_timestamp() AS "submittedAt"`,
        ]);
        assertBoundLeaseInTx({ bound, current, browser, lease });

        const prepared = await prepareBatchAnswerEdits(current!.examId, rawEdits, current!.exam.revision, tx);

        if (current!.status === "submitted") {
          if (prepared.preparedEdits.length > 0) {
            const replayCheck = await applyBatchAnswerEditsInTx(tx, {
              studentId: current!.id,
              edits: prepared.preparedEdits,
              savedAt: current!.submittedAt ?? new Date(),
              readOnlyCheck: true,
            });
            if (!replayCheck.allReplayed) {
              throw new AppError("ALREADY_SUBMITTED", "Ujian telah selesai dikumpulkan, jawaban baru tidak dapat disimpan.", 403);
            }
          }
          return {
            receipt: submissionReceipt(current!, current!.gradingJob),
            changed: false,
            examId: current!.examId,
            studentId: current!.id,
            studentName: current!.name,
          };
        }

        if (!["active", "disconnected"].includes(current!.status) || current!.exam.status !== "active") {
          throw new AppError("EXAM_NOT_STARTED", "Peserta tidak dapat mengumpulkan pada status ujian ini.", 403);
        }
        if (current!.isLocked) {
          throw new AppError("STUDENT_LOCKED", "Sesi Anda terkunci. Hubungi pengawas.", 403);
        }
        if (current!.recoveryRequired) {
          throw new AppError("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan terlebih dahulu sebelum mengumpulkan.", 403);
        }
        if (current!.exam.endTime && submittedAt >= current!.exam.endTime) {
          throw new AppError("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir.", 403);
        }

        if (prepared.preparedEdits.length > 0) {
          assertAssignedQuestions(current!.assignedQuestions, prepared.uniqueQuestionIds);
          await applyBatchAnswerEditsInTx(tx, {
            studentId: current!.id,
            edits: prepared.preparedEdits,
            savedAt: submittedAt,
          });
        }

        const [, job] = await Promise.all([
          tx.student.update({ where: { id: current!.id }, data: { status: "submitted", submittedAt } }),
          tx.gradingJob.upsert({
            where: { studentId: current!.id },
            create: { studentId: current!.id },
            update: {},
            select: receiptJobSelect,
          }),
        ]);
        return {
          receipt: submissionReceipt({ ...current!, submittedAt }, job),
          changed: true,
          examId: current!.examId,
          studentId: current!.id,
          studentName: current!.name,
        };
      }, { maxWait: 15_000, timeout: 10_000 });

      if (changed) notifySubmission(examId, studentId, studentName, receipt.submittedAt);
      return { status: 200, body: { success: true, data: receipt } };
    }

    const { student } = await authenticateStudent(input.buildFallbackRequest(), { skipSubmittedCheck: true });
    const prepared = rawEdits.length > 0
      ? await prepareBatchAnswerEdits(student.examId, rawEdits, student.exam?.revision)
      : { preparedEdits: [], uniqueQuestionIds: [] };

    const { receipt, changed } = await prisma.$transaction(async (tx) => {
      await lockExamStudent(tx, student.id);
      const current = await tx.student.findUnique({
        where: { id: student.id },
        include: {
          exam: { select: { id: true, title: true, settings: true, status: true, endTime: true } },
          gradingJob: { select: receiptJobSelect },
        },
      });
      await assertStudentLeaseInTx(tx, student, current);

      if (current!.status === "submitted") {
        if (prepared.preparedEdits.length > 0) {
          const replayCheck = await applyBatchAnswerEditsInTx(tx, {
            studentId: current!.id,
            edits: prepared.preparedEdits,
            savedAt: current!.submittedAt ?? new Date(),
            readOnlyCheck: true,
          });
          if (!replayCheck.allReplayed) {
            throw new AppError("ALREADY_SUBMITTED", "Ujian telah selesai dikumpulkan, jawaban baru tidak dapat disimpan.", 403);
          }
        }
        return { receipt: submissionReceipt(current!, current!.gradingJob), changed: false };
      }

      if (!["active", "disconnected"].includes(current!.status) || current!.exam.status !== "active") {
        throw new AppError("EXAM_NOT_STARTED", "Peserta tidak dapat mengumpulkan pada status ujian ini.", 403);
      }
      if (current!.isLocked) {
        throw new AppError("STUDENT_LOCKED", "Sesi Anda terkunci. Hubungi pengawas.", 403);
      }
      if (current!.recoveryRequired) {
        throw new AppError("RECOVERY_REQUIRED", "Sesi memerlukan pemulihan terlebih dahulu sebelum mengumpulkan.", 403);
      }

      const [{ submittedAt }] = await tx.$queryRaw<{ submittedAt: Date }[]>`SELECT clock_timestamp() AS "submittedAt"`;
      if (current!.exam.endTime && submittedAt >= current!.exam.endTime) {
        throw new AppError("EXAM_TIME_EXPIRED", "Waktu ujian telah berakhir.", 403);
      }

      if (prepared.preparedEdits.length > 0) {
        assertAssignedQuestions(current!.assignedQuestions, prepared.uniqueQuestionIds);
        await applyBatchAnswerEditsInTx(tx, {
          studentId: current!.id,
          edits: prepared.preparedEdits,
          savedAt: submittedAt,
        });
      }

      await tx.student.update({ where: { id: current!.id }, data: { status: "submitted", submittedAt } });
      const job = await tx.gradingJob.upsert({
        where: { studentId: current!.id },
        create: { studentId: current!.id },
        update: {},
        select: receiptJobSelect,
      });
      return { receipt: submissionReceipt({ ...current!, submittedAt }, job), changed: true };
    }, { maxWait: 15_000, timeout: 10_000 });

    if (changed) notifySubmission(student.examId, student.id, student.name, receipt.submittedAt);
    return { status: 200, body: { success: true, data: receipt } };
  } catch (err: unknown) {
    if (err instanceof AppError) {
      return { status: err.statusCode, body: apiErrorBody(err.code, err.message, err.details) };
    }
    return { status: 500, body: apiErrorBody("INTERNAL_SERVER_ERROR", safeSubmitErrorMessage(err, "Gagal mengumpulkan ujian")) };
  }
}

export const MAX_SUBMIT_BODY_BYTES = 1024 * 1024; // 1 MiB covers max 50 escaped edits + edit IDs

export const SUBMIT_SECURITY_HEADERS: Record<string, string> = {
  "X-DNS-Prefetch-Control": "on",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ws: wss: ${process.env.NEXT_PUBLIC_API_URL || ""}`,
    "frame-ancestors 'self'",
  ].join("; "),
};

function readCookieFromHeader(cookieHeader: string, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

class SubmitBodyError extends Error {
  constructor(public readonly kind: "PAYLOAD_TOO_LARGE" | "INVALID_BODY") {
    super(kind);
  }
}

function readNodeSubmitBodyText(req: IncomingMessage): Promise<string> {
  const rawContentLength = req.headers["content-length"];
  const lengthHeader = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
  let expectedLength: number | null = null;
  if (lengthHeader !== undefined) {
    const parsedLength = Number(lengthHeader);
    if (!Number.isInteger(parsedLength) || parsedLength < 0) {
      return Promise.reject(new SubmitBodyError("INVALID_BODY"));
    }
    if (parsedLength > MAX_SUBMIT_BODY_BYTES) {
      return Promise.reject(new SubmitBodyError("PAYLOAD_TOO_LARGE"));
    }
    expectedLength = parsedLength;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let streamEnded = false;

    const fail = (kind: "PAYLOAD_TOO_LARGE" | "INVALID_BODY") => {
      if (settled) return;
      settled = true;
      reject(new SubmitBodyError(kind));
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_SUBMIT_BODY_BYTES) {
        req.pause();
        fail("PAYLOAD_TOO_LARGE");
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      streamEnded = true;
      if (settled) return;
      if (!req.complete || (expectedLength !== null && totalBytes !== expectedLength)) {
        fail("INVALID_BODY");
        return;
      }
      settled = true;
      resolve(chunks.length === 0 ? "" : Buffer.concat(chunks, totalBytes).toString("utf8"));
    });

    req.on("aborted", () => fail("INVALID_BODY"));
    req.on("error", () => fail("INVALID_BODY"));
    req.on("close", () => {
      if (!settled && (!streamEnded || !req.complete)) {
        fail("INVALID_BODY");
      }
    });
  });
}

export async function handleSubmitNodeAdapter(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawReqId = req.headers["x-request-id"];
  const headerReqId = Array.isArray(rawReqId) ? rawReqId[0] : rawReqId;
  const requestId = headerReqId && headerReqId.length > 0 ? headerReqId : randomUUID();

  const writeJson = (status: number, body: Record<string, unknown>, closeAfterSend = false) => {
    if (res.writableEnded) return;
    res.writeHead(status, {
      ...SUBMIT_SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Request-ID": requestId,
      ...(closeAfterSend ? { Connection: "close" } : {}),
    });
    res.end(JSON.stringify(body), () => {
      if (closeAfterSend && !req.destroyed) {
        req.destroy();
      }
    });
  };

  let rawBody: string;
  try {
    rawBody = await readNodeSubmitBodyText(req);
  } catch (err) {
    if (err instanceof SubmitBodyError && err.kind === "PAYLOAD_TOO_LARGE") {
      writeJson(
        413,
        apiErrorBody("PAYLOAD_TOO_LARGE", "Ukuran request melebihi batas maksimal"),
        true,
      );
      return;
    }
    writeJson(400, apiErrorBody("INVALID_BODY", "Gagal membaca request body"), true);
    return;
  }

  try {
    const cookieHeader = typeof req.headers.cookie === "string" ? req.headers.cookie : "";
    const studentSessionToken = cookieHeader ? readCookieFromHeader(cookieHeader, "studentSession") : undefined;
    const studentBrowserToken = cookieHeader ? readCookieFromHeader(cookieHeader, "studentBrowser") : undefined;
    const rawXSession = req.headers["x-student-session"];
    const xSession = Array.isArray(rawXSession) ? rawXSession[0] : rawXSession;
    const result = await handleExamSubmit({
      rawBody,
      studentSessionToken,
      studentBrowserToken,
      buildFallbackRequest: () => ({
        cookies: {
          get: (name: string) => {
            if (name === "studentSession" && studentSessionToken) return { value: studentSessionToken };
            if (name === "studentBrowser" && studentBrowserToken) return { value: studentBrowserToken };
            return undefined;
          },
        },
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === "x-student-session") return xSession ?? null;
            if (lower === "x-request-id") return requestId;
            return null;
          },
        },
      } as unknown as NextRequest),
    });
    writeJson(result.status, result.body);
  } catch (err) {
    logger.error("Error in submit node adapter", {
      requestId,
      err: err instanceof Error ? err.name : "UnknownError",
    });
    writeJson(
      500,
      apiErrorBody("INTERNAL_SERVER_ERROR", safeSubmitErrorMessage(err, "Gagal mengumpulkan ujian")),
    );
  }
}

export async function prepareBatchAnswerEdits(
  examId: string,
  rawEdits: BatchAnswerEditInput[],
  examRevision?: number,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{
  preparedEdits: PreparedAnswerEdit[];
  uniqueQuestionIds: string[];
}> {
  const uniqueQuestionIds = [...new Set(rawEdits.map((edit) => edit.questionId))];
  if (uniqueQuestionIds.length === 0) {
    return { preparedEdits: [], uniqueQuestionIds: [] };
  }

  let byId: Map<string, QuestionMeta>;
  if (examRevision !== undefined) {
    byId = await readCachedExamQuestionMeta(examId, examRevision, db);
    if (uniqueQuestionIds.some((id) => !byId.has(id))) {
      questionMetaCache.delete(`${examId}:${examRevision}`);
      byId = await readCachedExamQuestionMeta(examId, examRevision, db);
    }
  } else {
    const questions = await db.question.findMany({
      where: { id: { in: uniqueQuestionIds } },
      select: { id: true, examId: true, type: true, options: true },
    });
    byId = new Map(questions.map((question) => [question.id, question]));
  }
  const preparedEdits: PreparedAnswerEdit[] = [];

  for (const edit of rawEdits) {
    const question = byId.get(edit.questionId);
    if (!question || question.examId !== examId) {
      throw new AppError("QUESTION_NOT_FOUND", "Soal tidak ditemukan pada ujian ini", 404);
    }
    const selection = normalizeAnswerSelection(question, edit.selectedOption);
    if (!selection.ok) {
      throw new AppError("VALIDATION_ERROR", selection.message, 400);
    }
    preparedEdits.push({
      questionId: edit.questionId,
      selectedOption: selection.value,
      baseEditId: edit.baseEditId ?? null,
      editId: edit.editId,
    });
  }

  return { preparedEdits, uniqueQuestionIds };
}

export function assertBoundLeaseInTx(params: {
  bound: NonNullable<ReturnType<typeof boundExamSession>>;
  current: {
    id: string;
    examId: string;
    nisn: string;
    sessionTokenHash: string;
    browserIdentityId: string | null;
  } | null;
  browser: { id: string; expiresAt: Date } | null;
  lease: { ownerBrowserId: string; studentId: string | null } | null;
}) {
  const { bound, current, browser, lease } = params;
  if (
    !current ||
    current.sessionTokenHash !== bound.tokenHash ||
    current.examId !== bound.examId ||
    current.nisn !== bound.nisn
  ) {
    throw new UnauthorizedError("Sesi tidak valid atau telah digantikan oleh sesi baru.");
  }
  if (
    !current.browserIdentityId ||
    !browser ||
    browser.id !== current.browserIdentityId ||
    browser.expiresAt.getTime() <= Date.now() ||
    !lease ||
    lease.ownerBrowserId !== current.browserIdentityId ||
    lease.studentId !== current.id
  ) {
    throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ini telah dipindahkan ke browser lain. Jawaban tidak tersimpan.", 409);
  }
}

export function assertAssignedQuestions(assignedQuestions: unknown, questionIds: string[]) {
  const assignment = parseStudentAssignment(assignedQuestions);
  if (assignment && assignment.questionIds.length > 0) {
    const allowed = new Set(assignment.questionIds);
    if (questionIds.some((id) => !allowed.has(id))) {
      throw new AppError("QUESTION_NOT_ASSIGNED", "Soal tidak termasuk dalam penugasan peserta", 400);
    }
  }
}

export async function assertStudentLeaseInTx(
  tx: Prisma.TransactionClient,
  student: { id: string; nisn: string; sessionTokenHash: string; browserIdentityId: string | null },
  current: { id: string; nisn: string; sessionTokenHash: string; browserIdentityId: string | null } | null,
) {
  if (
    !current ||
    current.sessionTokenHash !== student.sessionTokenHash ||
    current.browserIdentityId !== student.browserIdentityId
  ) {
    throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ini telah dipindahkan ke browser lain. Jawaban tidak tersimpan.", 409);
  }
  if (current.browserIdentityId) {
    const [lease, browser] = await Promise.all([
      tx.studentBrowserLease.findUnique({
        where: { nisn: current.nisn },
        select: { ownerBrowserId: true, studentId: true },
      }),
      tx.browserIdentity.findUnique({
        where: { id: current.browserIdentityId },
        select: { expiresAt: true },
      }),
    ]);
    if (
      !lease ||
      lease.ownerBrowserId !== current.browserIdentityId ||
      lease.studentId !== current.id ||
      !browser ||
      browser.expiresAt.getTime() <= Date.now()
    ) {
      throw new AppError("SESSION_ACTIVE_ELSEWHERE", "Sesi ini telah dipindahkan ke browser lain. Jawaban tidak tersimpan.", 409);
    }
  }
}

export async function applyBatchAnswerEditsInTx(
  tx: Prisma.TransactionClient,
  params: {
    studentId: string;
    edits: PreparedAnswerEdit[];
    savedAt: Date;
    readOnlyCheck?: boolean;
  },
): Promise<{ allReplayed: boolean; answers: CanonicalAnswerRow[]; wroteCount: number }> {
  const { studentId, edits, savedAt, readOnlyCheck = false } = params;
  const uniqueQuestionIds = [...new Set(edits.map((edit) => edit.questionId))];
  if (uniqueQuestionIds.length === 0) {
    return { allReplayed: true, answers: [], wroteCount: 0 };
  }

  const existingRows = await tx.answer.findMany({
    where: { studentId, questionId: { in: uniqueQuestionIds } },
    select: { questionId: true, selectedOption: true, editId: true, answeredAt: true, updatedAt: true },
  });

  type RowState = {
    questionId: string;
    selectedOption: string | null;
    editId: string | null;
    answeredAt: Date | null;
    updatedAt: Date;
  };

  const initialMap = new Map<string, RowState>(existingRows.map((row) => [row.questionId, row]));
  const workingMap = new Map<string, RowState>(existingRows.map((row) => [row.questionId, { ...row }]));
  const writes = new Map<string, { selectedOption: string | null; editId: string; answeredAt: Date | null }>();
  const conflicts: AnswerConflict[] = [];

  for (const edit of edits) {
    const current = workingMap.get(edit.questionId);
    const currentEditId = current?.editId ?? null;
    const currentOption = current?.selectedOption ?? null;

    if (current && currentEditId !== null && currentEditId === edit.editId) {
      if (currentOption === edit.selectedOption) {
        continue;
      }
      conflicts.push({
        questionId: edit.questionId,
        expectedBaseEditId: edit.baseEditId,
        currentEditId,
        selectedOption: currentOption,
        reason: "edit_id_mismatch",
      });
      continue;
    }

    if (currentEditId !== edit.baseEditId) {
      conflicts.push({
        questionId: edit.questionId,
        expectedBaseEditId: edit.baseEditId,
        currentEditId,
        selectedOption: currentOption,
        reason: "stale_revision",
      });
      continue;
    }

    const nextAnsweredAt = current?.answeredAt ?? (edit.selectedOption !== null ? savedAt : null);
    workingMap.set(edit.questionId, {
      questionId: edit.questionId,
      selectedOption: edit.selectedOption,
      editId: edit.editId,
      answeredAt: nextAnsweredAt,
      updatedAt: savedAt,
    });
    writes.set(edit.questionId, {
      selectedOption: edit.selectedOption,
      editId: edit.editId,
      answeredAt: nextAnsweredAt,
    });
  }

  if (conflicts.length > 0) {
    if (readOnlyCheck) {
      return { allReplayed: false, answers: [] as CanonicalAnswerRow[], wroteCount: 0 };
    }
    const serverAnswers: CanonicalAnswerRow[] = uniqueQuestionIds.map((questionId) => {
      const row = initialMap.get(questionId);
      return row
        ? {
            questionId: row.questionId,
            selectedOption: row.selectedOption,
            editId: row.editId,
            savedAt: row.updatedAt.toISOString(),
          }
        : {
            questionId,
            selectedOption: null,
            editId: null,
            savedAt: savedAt.toISOString(),
          };
    });
    throw new AppError(
      "ANSWER_VERSION_CONFLICT",
      "Versi jawaban telah berubah. Muat ulang atau selaraskan jawaban Anda.",
      409,
      { reload: true, conflicts, answers: serverAnswers },
    );
  }

  if (readOnlyCheck) {
    if (writes.size > 0) {
      return { allReplayed: false, answers: [], wroteCount: 0 };
    }
    const answers: CanonicalAnswerRow[] = uniqueQuestionIds.map((questionId) => {
      const row = workingMap.get(questionId)!;
      return {
        questionId: row.questionId,
        selectedOption: row.selectedOption,
        editId: row.editId,
        savedAt: row.updatedAt.toISOString(),
      };
    });
    return { allReplayed: true, answers, wroteCount: 0 };
  }

  if (writes.size > 0) {
    const rows = Array.from(writes, ([questionId, write]) => ({
      id: randomUUID(),
      question_id: questionId,
      selected_option: write.selectedOption,
      edit_id: write.editId,
      answered_at: write.answeredAt,
    }));
    // The participant lock covers both the version checks and the batch write.
    await tx.$executeRaw`
      INSERT INTO answers (id, student_id, question_id, selected_option, edit_id, answered_at, updated_at)
      SELECT edit.id, ${studentId}, edit.question_id, edit.selected_option, edit.edit_id, edit.answered_at, ${savedAt}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS edit(
        id text, question_id text, selected_option text, edit_id text, answered_at timestamptz
      )
      ON CONFLICT (student_id, question_id) DO UPDATE SET
        selected_option = EXCLUDED.selected_option,
        edit_id = EXCLUDED.edit_id,
        answered_at = COALESCE(answers.answered_at, EXCLUDED.answered_at),
        updated_at = EXCLUDED.updated_at
    `;
  }

  const answers: CanonicalAnswerRow[] = uniqueQuestionIds.map((questionId) => {
    const row = workingMap.get(questionId)!;
    return {
      questionId: row.questionId,
      selectedOption: row.selectedOption,
      editId: row.editId,
      savedAt: row.updatedAt.toISOString(),
    };
  });

  return { allReplayed: writes.size === 0, answers, wroteCount: writes.size };
}
