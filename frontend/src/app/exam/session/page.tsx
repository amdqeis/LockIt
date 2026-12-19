"use client";

import { MotionButton } from "@/components/MotionButton";
import { motion, useReducedMotion } from "framer-motion";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { io, type Socket } from "socket.io-client";
import {
  api,
  post,
  ApiError,
  socketOrigin,
  type CanonicalAnswer,
  type ExamSession,
  type Question,
  type Waiting,
} from "@/lib/api";
import {
  clearAttemptDraft,
  createEditId,
  draftStorageKey,
  readAttemptDraft,
  reconcileAttemptDraft,
  rememberEditId,
  sanitizeAnswerForQuestion,
  writeAttemptDraft,
  type DraftEdit,
} from "@/lib/exam-draft";
import { Dialog } from "@/components/Dialog";
import Image from "next/image";
import { useExamProctoring } from "@/lib/useExamProctoring";
import { ExamSessionSkeleton } from "@/components/skeletons";
import { ExamWorkspace } from "@/components/ExamWorkspace";

function clock(seconds: number) {
  const value = Math.max(0, seconds);
  return `${String(Math.floor(value / 3600)).padStart(2, "0")}:${String(
    Math.floor((value % 3600) / 60)
  ).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
}

function ArrowIcon({ back = false }: { back?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={back ? "M19 12H5m0 0 6-6m-6 6 6 6" : "M5 12h14m0 0-6-6m6 6-6 6"} />
    </svg>
  );
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  return /Mac|iPhone|iPad/i.test(uaPlatform || navigator.platform || "");
}

function ExamLockScreen({ offline }: { offline: boolean }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    headingRef.current?.focus();
    return () => {
      activeRef.current = false;
      if (dialog.open) dialog.close();
      document.body.style.overflow = overflow;
      if (previous?.isConnected && !previous.closest("dialog:not([open])")) previous.focus();
      else document.getElementById("exam-title")?.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="exam-lock-screen"
      role="alertdialog"
      aria-labelledby="exam-lock-title"
      aria-describedby="exam-lock-description"
      onCancel={(event) => event.preventDefault()}
      onClose={() => {
        if (activeRef.current && dialogRef.current && !dialogRef.current.open) {
          try {
            dialogRef.current.showModal();
          } catch {
            /* Keep locked dialog open */
          }
        }
      }}
    >
      <div className="exam-lock-content">
        <svg
          aria-hidden="true"
          width="32"
          height="32"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
        <h2 id="exam-lock-title" ref={headingRef} tabIndex={-1}>
          Ujian terkunci
        </h2>
        <p id="exam-lock-description">Hubungi pengawas untuk membuka kunci. Waktu ujian tetap berjalan.</p>
        {offline && (
          <p className="exam-lock-offline" role="status">
            Koneksi terputus. Menunggu koneksi kembali.
          </p>
        )}
      </div>
    </dialog>
  );
}

type Heartbeat = {
  isLocked: boolean;
  isExamActive: boolean;
  serverTime: string;
  violationCount?: number;
  violationCycleCount?: number;
  recoveryRequired?: boolean;
  warning: { id: string; message: string } | null;
};

type Incident = {
  incidentId: string;
  eventType: "screenshot";
  metadata: {
    source: "keyboard_shortcut";
    shortcut: "print_screen" | "windows_snipping" | "macos_capture";
  };
};

export default function ExamSessionPage() {
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [session, setSession] = useState<ExamSession | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const [offline, setOffline] = useState(false);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");
  const [saveError, setSaveError] = useState("");
  const [notice, setNotice] = useState("");
  const [warning, setWarning] = useState<{ id: string; message: string } | null>(null);
  const [tickPerf, setTickPerf] = useState(() => (typeof performance !== "undefined" ? performance.now() : 0));
  const [clockBase, setClockBase] = useState<{ serverMs: number; perfMs: number } | null>(null);
  const [index, setIndex] = useState(0);
  const [flagged, setFlagged] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<0 | 1 | 2>(0);
  const [submitting, setSubmitting] = useState(false);

  // Status siklus pelanggaran & pemulihan
  const [violationCycleCount, setViolationCycleCount] = useState(0);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [firstCycleAcknowledged, setFirstCycleAcknowledged] = useState(false);
  const [recoveryError, setRecoveryError] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [duplicateTab, setDuplicateTab] = useState(false);
  const [tabLockReady, setTabLockReady] = useState(false);

  const pending = useRef(new Map<string, DraftEdit>());
  const recentEditIds = useRef<string[]>([]);
  const serverRevisions = useRef(new Map<string, string | null>());
  const serverValues = useRef(new Map<string, string>());
  const questionsRef = useRef<Question[]>([]);
  const draftOwner = useRef("");
  const draftLoadedOwner = useRef("");
  const batchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inflightBatch = useRef<Promise<boolean> | null>(null);
  const flushRequested = useRef(false);
  const flushBatchRef = useRef<() => Promise<boolean>>(async () => true);
  const submittingRef = useRef(false);
  const lockedRef = useRef(false);
  const recoveryRequiredRef = useRef(false);
  const needsPrepRef = useRef(false);
  const finishedRef = useRef(false);
  const duplicateTabRef = useRef(false);
  const pendingIncident = useRef<Incident | null>(null);
  const pendingIncidentOwner = useRef("");
  const incidentSendingRef = useRef(false);
  const sendIncidentRef = useRef<() => Promise<void>>(async () => {});
  const answerRevision = useRef(0);
  const socket = useRef<Socket | null>(null);
  const syncRef = useRef<() => Promise<void>>(async () => {});
  const flagOwner = useRef("");
  const lastPrintScreenAtRef = useRef(0);
  const flushedEndingRef = useRef(false);

  const updateServerClock = useCallback((serverIso: string) => {
    const serverMs = Date.parse(serverIso);
    if (!Number.isFinite(serverMs)) return;
    const perfMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    setClockBase({ serverMs, perfMs });
    setTickPerf(perfMs);
  }, []);

  const setLock = useCallback((value: boolean) => {
    lockedRef.current = value;
    if (value) setConfirm(0);
    setLocked(value);
  }, []);

  const setRecovery = useCallback((value: boolean) => {
    recoveryRequiredRef.current = value;
    if (value) setConfirm(0);
    setRecoveryRequired(value);
  }, []);

  const clearAttemptStorage = useCallback(() => {
    if (draftOwner.current) clearAttemptDraft(draftOwner.current);
    try {
      if (flagOwner.current) localStorage.removeItem(flagOwner.current);
    } catch {
      /* Storage opsional */
    }
  }, []);

  const checkReceiptAndRedirect = useCallback(async (studentIdHint?: string): Promise<boolean> => {
    try {
      const receipt = await api<{ studentId: string; status: string }>("/api/exam-session/receipt");
      if (receipt?.status === "submitted") {
        clearAttemptStorage();
        const sid = receipt.studentId || studentIdHint || "";
        router.replace(sid ? `/exam/done?studentId=${encodeURIComponent(sid)}` : "/exam/done");
        return true;
      }
    } catch {
      /* Belum ada bukti pengumpulan */
    }
    return false;
  }, [clearAttemptStorage, router]);

  const onRecoveryRequired = useCallback((required: boolean, cycleCount: number) => {
    setRecovery(required);
    setViolationCycleCount(cycleCount);
  }, [setRecovery]);

  const proctoring = useExamProctoring(session, locked, setLock, onRecoveryRequired);

  const sync = useCallback(async () => {
    try {
      const state = await api<Waiting>("/api/exam-session/waiting");
      setWaiting(state);
      updateServerClock(state.exam.serverTime);
      setOffline(false);

      const recovery = state.student.recoveryRequired ?? state.recoveryRequired;
      const cycle = state.student.violationCycleCount ?? state.violationCycleCount;
      if (recovery !== undefined) setRecovery(recovery);
      if (cycle !== undefined) setViolationCycleCount(cycle);

      const storageKey = `eduquas:exam-flags:${state.exam.id}:${state.student.id}`;
      if (flagOwner.current !== storageKey) {
        flagOwner.current = storageKey;
        try {
          const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
          setFlagged(Array.isArray(saved) ? saved.filter((v): v is string => typeof v === "string") : []);
        } catch {
          setFlagged([]);
        }
      }

      const nextDraftOwner = draftStorageKey(state.exam.id, state.student.id);
      draftOwner.current = nextDraftOwner;
      if (draftLoadedOwner.current !== nextDraftOwner) {
        draftLoadedOwner.current = nextDraftOwner;
        const stored = readAttemptDraft(nextDraftOwner);
        stored.edits.forEach((edit, questionId) => {
          if (!pending.current.has(questionId)) {
            pending.current.set(questionId, edit);
          }
        });
        for (const id of stored.recentEditIds) {
          recentEditIds.current = rememberEditId(recentEditIds.current, id);
        }
      }

      if (state.student.status === "submitted") {
        clearAttemptStorage();
        router.replace(`/exam/done?studentId=${encodeURIComponent(state.student.id)}`);
        return;
      }

      if (
        ["ended", "archived"].includes(state.exam.status) ||
        (state.exam.endTime && Date.parse(state.exam.endTime) <= Date.parse(state.exam.serverTime))
      ) {
        setNotice("Waktu ujian telah berakhir. Menunggu konfirmasi dari server.");
        setError("");
        return;
      }
      if (!["active", "disconnected"].includes(state.student.status)) {
        clearAttemptStorage();
        router.replace("/");
        return;
      }

      const incidentOwner = `eduquas:pending-screenshot:${state.exam.id}:${state.student.id}`;
      if (pendingIncidentOwner.current !== incidentOwner) {
        pendingIncidentOwner.current = incidentOwner;
        try {
          const saved = JSON.parse(localStorage.getItem(incidentOwner) || "null") as Incident | null;
          pendingIncident.current =
            saved?.eventType === "screenshot" &&
            typeof saved.incidentId === "string" &&
            saved.metadata?.source === "keyboard_shortcut" &&
            ["print_screen", "windows_snipping", "macos_capture"].includes(saved.metadata.shortcut)
              ? saved
              : null;
        } catch {
          pendingIncident.current = null;
        }
      }

      setLock(state.student.isLocked || !!pendingIncident.current);
      if (pendingIncident.current) void sendIncidentRef.current();

      if (!state.student.isLocked && !pendingIncident.current && !recovery) {
        const first = await api<ExamSession>("/api/exam-session?limit=200&offset=0");
        const all = [...first.questions];
        while (all.length < first.totalQuestions) {
          const next = await api<ExamSession>(`/api/exam-session?limit=200&offset=${all.length}`);
          if (!next.questions.length) throw new Error("Soal belum berhasil dimuat seluruhnya.");
          all.push(...next.questions);
        }

        questionsRef.current = all;
        const { mergedAnswers, hadConflict } = reconcileAttemptDraft({
          questions: all,
          serverAnswers: first.answers,
          pending: pending.current,
          recentEditIds: recentEditIds.current,
          serverRevisions: serverRevisions.current,
          serverValues: serverValues.current,
          partial: false,
        });
        writeAttemptDraft(draftOwner.current, pending.current, recentEditIds.current);
        setAnswers(mergedAnswers);
        setQuestions(all);
        setSession(first);
        updateServerClock(first.serverTime);

        const sessionRecovery = first.student.recoveryRequired ?? first.recoveryRequired;
        const sessionCycle = first.student.violationCycleCount ?? first.violationCycleCount;
        if (sessionRecovery !== undefined) setRecovery(sessionRecovery);
        if (sessionCycle !== undefined) setViolationCycleCount(sessionCycle);

        if (hadConflict) {
          setNotice("Sebagian jawaban diselaraskan dengan versi terbaru dari server.");
        }
        if (pending.current.size > 0 && !first.student.isLocked && !sessionRecovery && !submittingRef.current) {
          setSaveState("saving");
          void flushBatchRef.current();
        } else if (pending.current.size === 0 && !inflightBatch.current) {
          setSaveState("saved");
        }
      }
      setError("");
    } catch (err) {
      if (err instanceof ApiError && ["ALREADY_SUBMITTED", "EXAM_TIME_EXPIRED"].includes(err.code)) {
        clearAttemptStorage();
        router.replace("/exam/done");
        return;
      }
      if (err instanceof ApiError && err.code === "STUDENT_LOCKED") setLock(true);
      else if (err instanceof ApiError && err.code === "RECOVERY_REQUIRED") {
        recoveryRequiredRef.current = true;
        setRecoveryRequired(true);
      } else {
        if (!(err instanceof ApiError && (err.status === 401 || err.status === 403))) setOffline(true);
        setError(err instanceof Error ? err.message : "Sesi belum dapat dimuat.");
      }
    } finally {
      setLoading(false);
    }
  }, [clearAttemptStorage, router, setLock, setRecovery]);

  useEffect(() => {
    syncRef.current = sync;
  }, [sync]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void sync();
    }, 0);
    return () => clearTimeout(timer);
  }, [sync]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof performance !== "undefined") setTickPerf(performance.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const applyConflictPayload = useCallback((serverAnswers: CanonicalAnswer[]) => {
    const { mergedAnswers, hadConflict } = reconcileAttemptDraft({
      questions: questionsRef.current,
      serverAnswers,
      pending: pending.current,
      recentEditIds: recentEditIds.current,
      serverRevisions: serverRevisions.current,
      serverValues: serverValues.current,
      partial: true,
    });
    writeAttemptDraft(draftOwner.current, pending.current, recentEditIds.current);
    setAnswers((current) => {
      const next = { ...current };
      for (const row of serverAnswers) {
        if (pending.current.has(row.questionId)) {
          next[row.questionId] = pending.current.get(row.questionId)!.selectedOption;
        } else if (mergedAnswers[row.questionId]) {
          next[row.questionId] = mergedAnswers[row.questionId];
        } else {
          delete next[row.questionId];
        }
      }
      return next;
    });
    if (hadConflict) {
      setNotice("Sebagian jawaban diselaraskan dengan versi terbaru dari server.");
    }
  }, []);

  const flushBatch = useCallback(async (options?: { allowDuringSubmit?: boolean; maxPendingRemaining?: number }): Promise<boolean> => {
    if (inflightBatch.current) {
      flushRequested.current = true;
      return inflightBatch.current;
    }

    const allowDuringSubmit = options?.allowDuringSubmit === true;
    const maxPendingRemaining = options?.maxPendingRemaining;

    const runner = (async () => {
      let conflictRetries = 0;
      while (true) {
        flushRequested.current = false;
        if (lockedRef.current || recoveryRequiredRef.current || (!allowDuringSubmit && submittingRef.current)) {
          return false;
        }
        if (typeof maxPendingRemaining === "number" && pending.current.size <= maxPendingRemaining) {
          return true;
        }

        const batchEntries = [...pending.current.entries()].slice(0, 50);
        if (batchEntries.length === 0) {
          setSaveState("saved");
          return true;
        }

        setSaveState("saving");
        const edits = batchEntries.map(([questionId, draft]) => ({
          questionId,
          selectedOption: draft.selectedOption.trim() ? draft.selectedOption : null,
          baseEditId: draft.baseEditId,
          editId: draft.editId,
        }));

        try {
          const response = await post<{ answers: CanonicalAnswer[] }>("/api/exam-session/answer", { edits });
          const rows = Array.isArray(response?.answers) ? response.answers : [];
          for (const row of rows) {
            const canonicalValue = row.selectedOption ?? "";
            const canonicalEditId = row.editId ?? null;
            serverRevisions.current.set(row.questionId, canonicalEditId);
            serverValues.current.set(row.questionId, canonicalValue);
            const currentPending = pending.current.get(row.questionId);
            if (currentPending) {
              if (currentPending.editId === canonicalEditId || canonicalEditId === null) {
                pending.current.delete(row.questionId);
              } else {
                currentPending.baseEditId = canonicalEditId;
              }
            }
          }
          writeAttemptDraft(draftOwner.current, pending.current, recentEditIds.current);
          answerRevision.current += 1;
          setSaveError("");

          if (pending.current.size === 0 && !flushRequested.current) {
            setSaveState("saved");
            return true;
          }
        } catch (err) {
          if (err instanceof ApiError) {
            if (err.code === "STUDENT_LOCKED") {
              setLock(true);
              setSaveError("");
              return false;
            }
            if (err.code === "RECOVERY_REQUIRED") {
              setRecovery(true);
              setSaveError("");
              return false;
            }
            if (err.code === "ALREADY_SUBMITTED" || err.code === "EXAM_TIME_EXPIRED") {
              if (!(await checkReceiptAndRedirect())) {
                void syncRef.current();
              }
              return false;
            }
            if (err.code === "SESSION_ACTIVE_ELSEWHERE") {
              setSaveError(err.message);
              setSaveState("error");
              void syncRef.current();
              return false;
            }
            if (err.status === 409 && (err.code === "ANSWER_VERSION_CONFLICT" || err.details?.reload)) {
              if (Array.isArray(err.details?.answers) && conflictRetries < 2) {
                conflictRetries += 1;
                applyConflictPayload(err.details.answers);
                if (pending.current.size === 0) {
                  setSaveError("");
                  setSaveState("saved");
                  return true;
                }
                continue;
              }
              setSaveError(err.message);
              setSaveState("error");
              void syncRef.current();
              return false;
            }
          }
          setSaveError(err instanceof Error ? err.message : "Jawaban belum tersimpan.");
          setSaveState("error");
          return false;
        }
      }
    })();

    inflightBatch.current = runner;
    try {
      return await runner;
    } finally {
      if (inflightBatch.current === runner) {
        inflightBatch.current = null;
      }
    }
  }, [applyConflictPayload, checkReceiptAndRedirect, setLock, setRecovery]);

  useEffect(() => {
    flushBatchRef.current = flushBatch;
  }, [flushBatch]);

  function changeAnswer(id: string, value: string) {
    if (lockedRef.current || recoveryRequiredRef.current || submittingRef.current) return;
    const question = questionsRef.current.find((item) => item.id === id);
    if (!question) return;
    const clean = sanitizeAnswerForQuestion(question, value);
    if (clean === null) return;

    answerRevision.current += 1;
    setAnswers((current) => ({ ...current, [id]: clean }));
    const editId = createEditId();
    recentEditIds.current = rememberEditId(recentEditIds.current, editId);
    const existingPending = pending.current.get(id);
    const baseEditId = existingPending ? existingPending.baseEditId : (serverRevisions.current.get(id) ?? null);
    pending.current.set(id, {
      selectedOption: clean,
      baseEditId,
      editId,
    });
    writeAttemptDraft(draftOwner.current, pending.current, recentEditIds.current);
    setSaveState("saving");
    setSaveError("");
    if (batchTimer.current) clearTimeout(batchTimer.current);
    batchTimer.current = setTimeout(() => {
      batchTimer.current = null;
      void flushBatch();
    }, 450);
  }

  function toggleFlag(id: string) {
    if (
      lockedRef.current ||
      recoveryRequiredRef.current ||
      needsPrepRef.current ||
      finishedRef.current ||
      duplicateTabRef.current
    ) {
      return;
    }
    const next = flagged.includes(id) ? flagged.filter((value) => value !== id) : [...flagged, id];
    setFlagged(next);
    try {
      if (flagOwner.current) localStorage.setItem(flagOwner.current, JSON.stringify(next));
    } catch {
      /* Simpan flags dalam memori */
    }
  }

  function navigateToQuestion(nextIndex: number) {
    if (
      lockedRef.current ||
      recoveryRequiredRef.current ||
      needsPrepRef.current ||
      finishedRef.current ||
      duplicateTabRef.current
    ) {
      return;
    }
    const question = questions[nextIndex];
    if (!question) return;
    setIndex(nextIndex);
    requestAnimationFrame(() => {
      const target = document.getElementById(`question-item-${question.id}`);
      target?.focus({ preventScroll: true });
      if (session?.exam.settings.display_mode === "all_at_once") {
        target?.scrollIntoView({ behavior: reduceMotion ? "instant" : "smooth", block: "start" });
      }
    });
  }

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (pending.current.size || inflightBatch.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const onOnline = () => {
      void syncRef.current().then(() => {
        if (!lockedRef.current && !recoveryRequiredRef.current) void flushBatch();
      });
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        void syncRef.current();
        if (socket.current && !socket.current.connected) socket.current.connect();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("online", onOnline);
      if (batchTimer.current) {
        clearTimeout(batchTimer.current);
        batchTimer.current = null;
      }
    };
  }, [flushBatch]);

  // Socket menerima event; HTTP memperbarui kehadiran dan status sesi.
  useEffect(() => {
    if (!waiting?.student.id || !tabLockReady || duplicateTab) return;
    const channel = io(`${socketOrigin()}/student-session`, {
      withCredentials: true,
      reconnection: true,
    });
    socket.current = channel;

    let heartbeatBusy = false;
    let lastHeartbeat = 0;
    let stopped = false;
    const heartbeat = async () => {
      if (stopped || heartbeatBusy || duplicateTabRef.current || Date.now() - lastHeartbeat < 2000) return;
      heartbeatBusy = true;
      lastHeartbeat = Date.now();
      try {
        const result = await post<Heartbeat>("/api/exam-session/heartbeat");
        setOffline(false);
        updateServerClock(result.serverTime);

        if (result.recoveryRequired !== undefined) {
          setRecovery(result.recoveryRequired);
        }
        if (result.violationCycleCount !== undefined) {
          setViolationCycleCount(result.violationCycleCount);
          if (result.violationCycleCount === 0) setFirstCycleAcknowledged(false);
        }

        const wasLocked = lockedRef.current;
        if (pendingIncident.current) {
          setLock(true);
          void sendIncidentRef.current();
        } else {
          setLock(result.isLocked);
        }
        if (result.warning) setWarning(result.warning);
        if (!result.isExamActive || (wasLocked && !result.isLocked && !pendingIncident.current)) {
          await syncRef.current();
          if (!result.isLocked && !result.recoveryRequired) void flushBatch();
        }
      } catch (err) {
        if (err instanceof ApiError && ["ALREADY_SUBMITTED", "EXAM_TIME_EXPIRED"].includes(err.code)) void syncRef.current();
        else if (!(err instanceof ApiError && err.code === "HEARTBEAT_RETRY")) setOffline(true);
      } finally { heartbeatBusy = false; }
    };

    channel.on("connect", () => {
      void heartbeat();
      void syncRef.current().then(() => {
        if (!lockedRef.current && !recoveryRequiredRef.current) void flushBatch();
      });
    });

    channel.on("student_locked", () => setLock(true));
    channel.on("student_unlocked", () => {
      if (!pendingIncident.current) setLock(false);
      setRecovery(false);
      void syncRef.current().then(() => {
        if (!lockedRef.current && !recoveryRequiredRef.current) void flushBatch();
      });
    });
    channel.on("student_recovered", (data: { studentId: string; recoveredCycleCount: number }) => {
      if (data.studentId === waiting.student.id) {
        setRecovery(false);
        void flushBatch();
      }
    });
    channel.on("violation_policy_updated", (data: { examId: string; violationPolicy?: Record<string, unknown> }) => {
      if (data?.examId === waiting.exam.id && data.violationPolicy) {
        setSession((prev) =>
          prev ? { ...prev, exam: { ...prev.exam, violationPolicy: data.violationPolicy! } } : prev
        );
      }
    });
    channel.on("teacher_warning", (event: { id?: string; warningId?: string; message?: string }) => {
      if (event.message) setWarning({ id: event.id || event.warningId || "", message: event.message });
    });
    channel.on("exam_ended", () => {
      void flushBatch().finally(() => {
        void syncRef.current();
      });
    });
    channel.on("exam_time_updated", () => {
      void syncRef.current();
    });
    channel.on("session_unavailable", () => {
      void syncRef.current();
    });

    void heartbeat();
    let timer: ReturnType<typeof setTimeout>;
    const scheduleHeartbeat = () => {
      timer = setTimeout(async () => {
        await heartbeat();
        if (!stopped) scheduleHeartbeat();
      }, 12000 + Math.random() * 4000);
    };
    scheduleHeartbeat();

    const onFocusOrOnline = () => {
      void heartbeat();
    };
    window.addEventListener("focus", onFocusOrOnline);
    window.addEventListener("online", onFocusOrOnline);

    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocusOrOnline);
      window.removeEventListener("online", onFocusOrOnline);
      channel.disconnect();
      socket.current = null;
    };
  }, [waiting?.student.id, setLock, setRecovery, flushBatch]);

  const sendIncident = useCallback(async () => {
    const incident = pendingIncident.current;
    if (!incident || incidentSendingRef.current) return;
    incidentSendingRef.current = true;
    try {
      const result = await post<{ isLocked: boolean }>("/api/proctoring/event", incident);
      if (pendingIncident.current?.incidentId === incident.incidentId) {
        pendingIncident.current = null;
        try {
          if (pendingIncidentOwner.current) localStorage.removeItem(pendingIncidentOwner.current);
        } catch {
          /* Storage opsional */
        }
      }
      setLock(result.isLocked);
      setNotice(
        result.isLocked
          ? "Shortcut screenshot terdeteksi. Hubungi pengawas untuk membuka kunci."
          : "Status sesi telah diperbarui."
      );
      void syncRef.current();
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        if (pendingIncident.current?.incidentId === incident.incidentId) {
          pendingIncident.current = null;
          try {
            if (pendingIncidentOwner.current) localStorage.removeItem(pendingIncidentOwner.current);
          } catch {
            /* Storage opsional */
          }
        }
        void syncRef.current();
      } else if (pendingIncident.current?.incidentId === incident.incidentId) {
        setNotice("Sesi dijeda sementara. Menunggu koneksi untuk mengirim status kepada pengawas.");
      }
    } finally {
      incidentSendingRef.current = false;
    }
  }, [setLock]);

  useEffect(() => {
    sendIncidentRef.current = sendIncident;
  }, [sendIncident]);

  useEffect(() => {
    if (!session || duplicateTab) return;
    const triggerScreenshotIncident = (shortcut: Incident["metadata"]["shortcut"]) => {
      pendingIncident.current = {
        incidentId: crypto.randomUUID(),
        eventType: "screenshot",
        metadata: { source: "keyboard_shortcut", shortcut },
      };
      try {
        if (pendingIncidentOwner.current)
          localStorage.setItem(pendingIncidentOwner.current, JSON.stringify(pendingIncident.current));
      } catch {
        /* Fallback memori */
      }
      setLock(true);
      void sendIncident();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted) return;
      const isMac = isMacPlatform();
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (mod && ["KeyP", "KeyS", "KeyU"].includes(event.code)) {
        event.preventDefault();
      }
      if (
        event.repeat ||
        lockedRef.current ||
        session.exam.violationPolicy.detect_screenshot === false
      ) {
        return;
      }
      let shortcut: Incident["metadata"]["shortcut"] | null = null;
      if (event.code === "PrintScreen" || event.key === "PrintScreen") {
        lastPrintScreenAtRef.current = Date.now();
        shortcut = "print_screen";
      } else if (!isMac && event.metaKey && event.shiftKey && event.code === "KeyS") {
        shortcut = "windows_snipping";
      } else if (isMac && event.metaKey && event.shiftKey && ["Digit3", "Digit4", "Digit5"].includes(event.code)) {
        shortcut = "macos_capture";
      }
      if (!shortcut) return;
      event.preventDefault();
      triggerScreenshotIncident(shortcut);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (
        !event.isTrusted ||
        lockedRef.current ||
        session.exam.violationPolicy.detect_screenshot === false
      ) {
        return;
      }
      if (event.code === "PrintScreen" || event.key === "PrintScreen") {
        const nowMs = Date.now();
        if (nowMs - lastPrintScreenAtRef.current < 250) return;
        lastPrintScreenAtRef.current = nowMs;
        triggerScreenshotIncident("print_screen");
      }
    };
    const blockContentAction = (event: Event) => {
      event.preventDefault();
    };
    const retry = () => {
      void sendIncident();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    document.addEventListener("copy", blockContentAction);
    document.addEventListener("cut", blockContentAction);
    document.addEventListener("paste", blockContentAction);
    document.addEventListener("contextmenu", blockContentAction);
    document.addEventListener("dragstart", blockContentAction);
    window.addEventListener("online", retry);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("copy", blockContentAction);
      document.removeEventListener("cut", blockContentAction);
      document.removeEventListener("paste", blockContentAction);
      document.removeEventListener("contextmenu", blockContentAction);
      document.removeEventListener("dragstart", blockContentAction);
      window.removeEventListener("online", retry);
    };
  }, [session, duplicateTab, sendIncident, setLock]);

  async function handleRecover() {
    if (recovering) return;
    setRecovering(true);
    setRecoveryError("");
    try {
      const result = await proctoring.recover(violationCycleCount);
      if (!result.success) {
        setRecoveryError(result.message || "Pemulihan belum berhasil.");
      } else {
        setRecovery(false);
        if (result.isLocked) {
          setLock(true);
        }
        await syncRef.current();
        if (!lockedRef.current && !recoveryRequiredRef.current) {
          void flushBatch();
        }
      }
    } catch (err) {
      setRecoveryError(err instanceof Error ? err.message : "Pemulihan belum berhasil.");
    } finally {
      setRecovering(false);
    }
  }

  async function submit() {
    if (submittingRef.current || lockedRef.current || recoveryRequiredRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      if (batchTimer.current) {
        clearTimeout(batchTimer.current);
        batchTimer.current = null;
      }
      if (inflightBatch.current) {
        await inflightBatch.current;
      }
      if (lockedRef.current || recoveryRequiredRef.current) {
        setConfirm(0);
        return;
      }
      while (pending.current.size > 50) {
        if (!(await flushBatch({ allowDuringSubmit: true, maxPendingRemaining: 50 }))) {
          setConfirm(0);
          setSaveState("error");
          setSaveError("Jawaban belum tersimpan. Periksa koneksi dan coba lagi.");
          return;
        }
      }
      if (lockedRef.current || recoveryRequiredRef.current) {
        setConfirm(0);
        return;
      }

      const finalEdits = [...pending.current.entries()].map(([questionId, draft]) => ({
        questionId,
        selectedOption: draft.selectedOption.trim() ? draft.selectedOption : null,
        baseEditId: draft.baseEditId,
        editId: draft.editId,
      }));

      await post(
        "/api/exam-session/submit",
        finalEdits.length > 0 ? { edits: finalEdits } : undefined,
      );
      pending.current.clear();
      clearAttemptStorage();
      router.replace(`/exam/done?studentId=${encodeURIComponent(waiting?.student.id || "")}`);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "STUDENT_LOCKED") {
          setLock(true);
          setConfirm(0);
          return;
        }
        if (err.code === "RECOVERY_REQUIRED") {
          setRecovery(true);
          setConfirm(0);
          return;
        }
        if (err.status === 409 && (err.code === "ANSWER_VERSION_CONFLICT" || err.details?.reload)) {
          if (Array.isArray(err.details?.answers)) {
            applyConflictPayload(err.details.answers);
          } else {
            await syncRef.current();
          }
          setNotice("Sebagian jawaban diselaraskan dengan versi terbaru dari server. Periksa sebelum mengumpulkan.");
          setConfirm(0);
          return;
        }
        if (["ALREADY_SUBMITTED", "EXAM_TIME_EXPIRED", "NETWORK_ERROR"].includes(err.code) || err.status >= 500) {
          if (await checkReceiptAndRedirect(waiting?.student.id)) {
            return;
          }
        }
      }
      setNotice(err instanceof Error ? err.message : "Jawaban belum dapat dikumpulkan.");
      setConfirm(0);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const end = waiting?.exam.endTime ? Date.parse(waiting.exam.endTime) : null;
  const currentServerMs = clockBase
    ? clockBase.serverMs + Math.max(0, tickPerf - clockBase.perfMs)
    : null;
  const remaining = end && currentServerMs !== null ? Math.max(0, Math.floor((end - currentServerMs) / 1000)) : null;
  const finished =
    !!waiting &&
    (["ended", "archived"].includes(waiting.exam.status) ||
      (!!end && end <= Date.parse(waiting.exam.serverTime)) ||
      remaining === 0);

  useEffect(() => {
    finishedRef.current = finished;
    duplicateTabRef.current = duplicateTab;
  }, [finished, duplicateTab]);

  useEffect(() => {
    if (remaining !== null && remaining <= 5 && !flushedEndingRef.current && pending.current.size > 0) {
      flushedEndingRef.current = true;
      void flushBatch();
    }
    if (remaining === 0) {
      void flushBatch();
      const timer = setTimeout(() => {
        void syncRef.current();
      }, 1200);
      return () => clearTimeout(timer);
    }
  }, [remaining, flushBatch]);

  useEffect(() => {
    if (loading || session?.exam.settings.display_mode !== "all_at_once" || !questions.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const vis = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (!vis) return;
        const next = questions.findIndex((q) => `question-item-${q.id}` === vis.target.id);
        if (next >= 0) setIndex(next);
      },
      { rootMargin: "-10% 0px -65% 0px", threshold: 0 }
    );
    questions.forEach((q) => {
      const element = document.getElementById(`question-item-${q.id}`);
      if (element) observer.observe(element);
    });
    return () => observer.disconnect();
  }, [loading, session?.exam.settings.display_mode, questions]);

  if (loading)
    return (
      <>
        <ExamSessionSkeleton />
        {locked && <ExamLockScreen offline={offline} />}
      </>
    );

  if (!waiting)
    return (
      <>
        <main className="state-page">
          <h1>Sesi belum tersedia</h1>
          <p role="alert">{error || "Periksa koneksi atau kembali ke halaman masuk."}</p>
          <MotionButton className="secondary-button" onClick={() => void sync()}>
            Coba lagi
          </MotionButton>
          <MotionButton className="text-button" onClick={() => router.push("/")}>
            Kembali
          </MotionButton>
        </main>
        {locked && <ExamLockScreen offline={offline} />}
      </>
    );

  const answeredCount = questions.filter(
    (question) => (answers[question.id] || "").trim().length > 0
  ).length;
  const markedCount = questions.filter((question) => flagged.includes(question.id)).length;

  // Evaluasi overlay:
  // 1. Kunci pengawas (locked) punya prioritas tertinggi
  // 2. Jika proctoring.needsPreparation (redirect/refresh belum fullscreen): tampilkan layar persiapan
  // 3. Status recoveryRequired dari server menentukan layar pemulihan; jumlah pelanggaran tetap disimpan.
  // 4. Jika violationCycleCount === 1 dan belum diakui: modal peringatan siklus 1
  const showBlackout = !locked && recoveryRequired;
  const showCycleOneWarning = !locked && !showBlackout && violationCycleCount === 1 && !firstCycleAcknowledged;
  const showPreparation = !locked && !showBlackout && !showCycleOneWarning && proctoring.needsPreparation;
  const hideWorkspace = showBlackout || showPreparation || duplicateTab;
  const confirmOpen = !locked && confirm !== 0 && !showBlackout && !showPreparation && !showCycleOneWarning && !finished && !duplicateTab;

  if (duplicateTab) {
    return (
      <main className="state-page" role="alert">
        <h1>Sesi terbuka di tab lain</h1>
        <p>Ujian hanya dapat dikerjakan pada satu tab atau jendela browser dalam satu waktu. Tutup tab ini dan lanjutkan pada tab ujian sebelumnya.</p>
      </main>
    );
  }

  return (
    <motion.main
      className="exam-page"
      initial={reduceMotion ? false : { opacity: 0.75 }}
      animate={{ opacity: 1 }}
      transition={{ duration: reduceMotion ? 0 : 0.32 }}
    >
      <div className="exam-topbar">
        <Image className="exam-logo" src="/eduquas-logo.png" width={176} height={42} alt="EduQuas" priority />
        {proctoring.fullscreenEnabled && !proctoring.fullscreen && !proctoring.compatibilityMode && (
          <MotionButton className="text-button" onClick={() => void proctoring.enterFullscreen()}>
            Aktifkan layar penuh
          </MotionButton>
        )}
      </div>

      {proctoring.error && (
        <p className="notice" role="status">
          {proctoring.error}
        </p>
      )}

      <header className="exam-header">
        <div className="exam-title">
          <h1 id="exam-title" tabIndex={-1}>
            {waiting.exam.title}
          </h1>
          {session?.exam.description && <p>{session.exam.description}</p>}
        </div>
        <div className="exam-person">
          <span>Peserta</span>
          <strong>{waiting.student.name}</strong>
          <span>NISN {waiting.student.nisn}</span>
        </div>
        <div className="timer">
          <span>Sisa waktu</span>
          <strong
            aria-label={
              remaining === null ? "Waktu belum tersedia" : `Sisa waktu ${remaining} detik`
            }
          >
            {remaining === null ? "--:--:--" : clock(remaining)}
          </strong>
        </div>
      </header>

      <div className="exam-status" role="status">
        <span>{offline ? "Koneksi terputus" : "Terhubung"}</span>
        <span>
          {locked
            ? "Sesi terkunci sementara"
            : saveState === "saving"
            ? "Menyimpan jawaban…"
            : saveState === "error"
            ? "Ada jawaban yang belum tersimpan"
            : "Jawaban tersimpan"}
        </span>
        {saveState === "error" && (
          <MotionButton className="text-button" onClick={() => void flushBatch()}>
            Coba simpan lagi
          </MotionButton>
        )}
      </div>

      {saveError && (
        <p className="error" role="alert">
          {saveError}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}{" "}
          <MotionButton className="text-button" onClick={() => void sync()}>
            Coba lagi
          </MotionButton>
        </p>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}

      {warning && (
        <div className="warning" role="alert">
          <strong>Peringatan pengawas</strong>
          <p>{warning.message}</p>
          <MotionButton
            className="text-button"
            onClick={() => {
              if (warning.id) void post(`/api/exam-session/warning/${encodeURIComponent(warning.id)}/read`);
              setWarning(null);
            }}
          >
            Saya mengerti
          </MotionButton>
        </div>
      )}

      {questions.length > 0 && (
        <ExamWorkspace
          mode="taking"
          questions={questions}
          currentIndex={index}
          onSelectIndex={navigateToQuestion}
          displayMode={session?.exam.settings.display_mode ?? "one_by_one"}
          answers={answers}
          onChangeAnswer={changeAnswer}
          flagged={flagged}
          onToggleFlag={toggleFlag}
          disabled={locked || finished || showBlackout || showPreparation || submitting}
          onOpenSubmit={() => setConfirm(1)}
        />
      )}

      {/* Dialog Konfirmasi Submit */}
      <Dialog
        open={confirmOpen}
        title={confirm === 1 ? "Periksa sebelum mengumpulkan" : "Yakin ingin mengumpulkan?"}
        onClose={() => {
          if (!submitting) setConfirm(0);
        }}
      >
        <p>
          {questions.length - answeredCount > 0
            ? `Masih ada ${questions.length - answeredCount} soal belum diisi.`
            : "Semua soal sudah diisi."}{" "}
          {markedCount > 0 && `${markedCount} soal ditandai untuk diperiksa.`}
        </p>
        <p>
          {confirm === 1
            ? "Periksa kembali jawaban Anda sebelum melanjutkan."
            : "Setelah dikumpulkan, jawaban tidak dapat diubah."}
        </p>
        <div className="dialog-actions">
          <MotionButton
            className="secondary-button"
            disabled={submitting}
            onClick={() => setConfirm(0)}
          >
            Kembali ke soal
          </MotionButton>
          {confirm === 1 ? (
            <MotionButton className="primary-button" onClick={() => setConfirm(2)}>
              Lanjutkan pengumpulan
              <ArrowIcon />
            </MotionButton>
          ) : (
            <MotionButton
              className="primary-button"
              disabled={submitting}
              onClick={() => void submit()}
            >
              {submitting ? "Mengumpulkan…" : "Ya, kumpulkan"}
              <ArrowIcon />
            </MotionButton>
          )}
        </div>
      </Dialog>

      {/* Layar Persiapan Fullscreen */}
      {showPreparation && (
        <section className="exam-prep-screen" role="region" aria-label="Persiapan ujian">
          <div className="exam-prep-content">
            <h2>Persiapan Layar Ujian</h2>
            <p>
              Ujian ini mewajibkan mode layar penuh. Klik tombol di bawah untuk mengaktifkan layar penuh dan
              melanjutkan pengerjaan.
            </p>
            <MotionButton
              className="primary-button"
              onClick={() => void proctoring.enterFullscreen()}
            >
              Aktifkan Layar Penuh & Lanjutkan
            </MotionButton>
          </div>
        </section>
      )}

      {/* Siklus 1: Peringatan Jeda */}
      {showCycleOneWarning && (
        <div className="exam-cycle-warning" role="alertdialog" aria-labelledby="cycle-warn-title">
          <div className="exam-cycle-box">
            <h2 id="cycle-warn-title">Peringatan Pengawasan</h2>
            <p>
              Aktivitas meninggalkan layar ujian terdeteksi. Ini adalah peringatan pertama. Kejadian
              berikutnya akan menghentikan pengerjaan hingga pemulihan divalidasi. Waktu ujian tetap berjalan.
            </p>
            <MotionButton
              className="primary-button"
              onClick={() => setFirstCycleAcknowledged(true)}
            >
              Saya Mengerti & Lanjutkan
            </MotionButton>
          </div>
        </div>
      )}

      {/* Siklus 2+: Layar Hitam Pemulihan */}
      {showBlackout && (
        <section
          className="exam-blackout-screen"
          role="region"
          aria-label="Layar pemulihan sesi"
        >
          <div className="exam-blackout-content">
            <h2>Pengerjaan Dijeda</h2>
            <p>
              Aktivitas meninggalkan layar ujian terdeteksi kembali. Pengerjaan soal ditutup sementara.
              Pastikan jendela ujian aktif, fokus, dan kembali ke mode layar penuh untuk memulihkan sesi.
            </p>
            {recoveryError && (
              <p style={{ color: "#fca5a5", fontSize: 14 }}>{recoveryError}</p>
            )}
            <MotionButton
              className="primary-button"
              disabled={recovering}
              onClick={() => void handleRecover()}
            >
              {recovering
                ? "Memvalidasi pemulihan…"
                : proctoring.compatibilityMode
                ? "Kembali ke ujian"
                : "Pulihkan Sesi & Masuk Layar Penuh"}
            </MotionButton>
          </div>
        </section>
      )}

      {/* Kunci Pengawas */}
      {locked && <ExamLockScreen offline={offline} />}
    </motion.main>
  );
}
