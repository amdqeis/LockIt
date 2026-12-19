"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, post, type ExamSession } from "./api";

export type ProctoringEventType =
  | "window_blur"
  | "tab_switch"
  | "fullscreen_exit"
  | "fullscreen_denied"
  | "devtools"
  | "right_click"
  | "reconnect"
  | "split_screen";

export type ProctoringEventItem = {
  incidentId: string;
  eventType: ProctoringEventType;
  timestamp?: string;
  metadata: Record<string, unknown>;
};

type ProctoringResponse = {
  isLocked: boolean;
  violationCount?: number;
  violationCycleCount?: number;
  recoveryRequired?: boolean;
  autoEnded?: boolean;
};

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
  removeEventListener?: (type: "release", listener: () => void) => void;
};

const VALID_STORED_EVENTS: ProctoringEventType[] = [
  "window_blur",
  "tab_switch",
  "fullscreen_exit",
  "fullscreen_denied",
  "devtools",
  "right_click",
  "reconnect",
  "split_screen",
];

const PROCTOR_BATCH_LIMIT = 25;
const BRIEF_BLUR_GRACE_MS = 1500;
const SLEEP_GAP_THRESHOLD_MS = 8000;
const SLEEP_COOLDOWN_MS = 5000;

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  return /Mac|iPhone|iPad/i.test(uaPlatform || navigator.platform || "");
}

function isFullscreenApiSupported(): boolean {
  if (typeof document === "undefined") return true;
  return Boolean(document.fullscreenEnabled && typeof document.documentElement.requestFullscreen === "function");
}

function detectSplitScreenGeometry(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (window.screen.availWidth < 768) return false;
  if (document.fullscreenElement) return false;
  const widthRatio = window.outerWidth / Math.max(1, window.screen.availWidth);
  return widthRatio <= 0.7;
}

export function useExamProctoring(
  session: ExamSession | null,
  locked: boolean,
  onLock: (value: boolean) => void,
  onRecoveryRequired?: (required: boolean, cycleCount: number) => void,
  paused = false
) {
  const initialFullscreen = typeof document !== "undefined" && Boolean(document.fullscreenElement);
  const [fullscreen, setFullscreen] = useState(initialFullscreen);
  const [compatibilityMode, setCompatibilityMode] = useState(() => !isFullscreenApiSupported());
  const [error, setError] = useState("");
  const [splitScreenIndicated, setSplitScreenIndicated] = useState(false);

  const queue = useRef<ProctoringEventItem[]>([]);
  const queueOwner = useRef("");
  const sending = useRef(false);
  const retryAttempt = useRef(0);
  const nextRetryAt = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockedRef = useRef(locked);
  const pausedRef = useRef(paused);
  const compatibilityModeRef = useRef(compatibilityMode);
  const wasFullscreen = useRef(initialFullscreen);
  const lastCycleCountRef = useRef(0);

  const pendingSignals = useRef<Set<"fullscreen_exit" | "tab_switch" | "window_blur">>(new Set());
  const coalescingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const briefBlurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSplitScreenRef = useRef(false);
  const sleepCooldownUntilRef = useRef(0);
  const windowBlurredRef = useRef(false);
  const tabHiddenRef = useRef(false);
  const lastSplitEventAtRef = useRef(0);
  const recordEventRef = useRef<(eventType: ProctoringEventType, metadata: Record<string, unknown>) => void>(() => {});

  useEffect(() => {
    lockedRef.current = locked;
  }, [locked]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    compatibilityModeRef.current = compatibilityMode;
  }, [compatibilityMode]);

  const saveQueue = useCallback(() => {
    if (!queueOwner.current) return;
    try {
      if (queue.current.length) {
        localStorage.setItem(queueOwner.current, JSON.stringify(queue.current));
      } else {
        localStorage.removeItem(queueOwner.current);
      }
    } catch {
      /* Penyimpanan lokal opsional */
    }
  }, []);

  const applyResponse = useCallback(
    (result: ProctoringResponse) => {
      if (result.violationCycleCount !== undefined) {
        lastCycleCountRef.current = result.violationCycleCount;
      }
      if (result.isLocked) {
        lockedRef.current = true;
        onLock(true);
      }
      if (result.recoveryRequired !== undefined && onRecoveryRequired) {
        onRecoveryRequired(
          result.recoveryRequired,
          result.violationCycleCount ?? lastCycleCountRef.current
        );
      }
    },
    [onLock, onRecoveryRequired]
  );

  const flush = useCallback(async (force = false) => {
    if (sending.current || pausedRef.current) return;
    if (!force && Date.now() < nextRetryAt.current) return;
    sending.current = true;
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    const owner = queueOwner.current;
    try {
      while (owner && owner === queueOwner.current && queue.current.length && !pausedRef.current) {
        const useBatch = queue.current.length > 1;
        const batch = useBatch ? queue.current.slice(0, PROCTOR_BATCH_LIMIT) : [queue.current[0]];
        try {
          const result = useBatch
            ? await post<ProctoringResponse>("/api/proctoring/events/batch", { events: batch })
            : await post<ProctoringResponse>("/api/proctoring/event", batch[0]);
          if (owner !== queueOwner.current) break;
          queue.current.splice(0, batch.length);
          saveQueue();
          retryAttempt.current = 0;
          nextRetryAt.current = 0;
          applyResponse(result);
        } catch (err) {
          if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
            if (useBatch && err.status === 400) {
              // Isolate any malformed item without discarding the entire backlog batch.
              queue.current.shift();
              saveQueue();
              continue;
            }
            // Drop permanently rejected 4xx items so later valid events are not head-of-line blocked.
            queue.current.splice(0, batch.length);
            saveQueue();
            retryAttempt.current = 0;
            nextRetryAt.current = 0;
            continue;
          }
          retryAttempt.current += 1;
          const retryAfterSeconds =
            err instanceof ApiError && err.status === 429 && typeof err.details?.retryAfter === "number"
              ? err.details.retryAfter
              : 0;
          const expMs = Math.min(30_000, 1000 * 2 ** Math.min(retryAttempt.current - 1, 5));
          const delayMs = Math.max(retryAfterSeconds * 1000, expMs) + Math.floor(Math.random() * 500);
          nextRetryAt.current = Date.now() + delayMs;
          if (!retryTimer.current && queue.current.length && !pausedRef.current) {
            retryTimer.current = setTimeout(() => {
              retryTimer.current = null;
              void flush();
            }, delayMs);
          }
          break;
        }
      }
    } finally {
      sending.current = false;
    }
  }, [applyResponse, saveQueue]);

  const policy = session?.exam.violationPolicy;
  const focusLossEnabled = policy?.detect_focus_loss ?? policy?.detect_tab_switch ?? true;
  const tabSwitchEnabled = policy?.detect_tab_switch ?? true;
  const toolsEnabled = policy?.detect_devtools ?? true;
  const fullscreenEnabled = policy?.detect_fullscreen_exit ?? true;
  const splitScreenEnabled = policy?.detect_split_screen ?? true;

  const examId = session?.exam.id;
  const studentId = session?.student.id;

  const enterFullscreen = useCallback(async (): Promise<boolean> => {
    try {
      if (!isFullscreenApiSupported()) {
        setCompatibilityMode(true);
        compatibilityModeRef.current = true;
        if (queueOwner.current && !lockedRef.current) {
          queue.current.push({
            incidentId: crypto.randomUUID(),
            eventType: "fullscreen_denied",
            timestamp: new Date().toISOString(),
            metadata: { source: "compatibility_mode", reason: "api_unsupported" },
          });
          saveQueue();
          void flush();
        }
        return true;
      }
      await document.documentElement.requestFullscreen();
      setFullscreen(true);
      wasFullscreen.current = true;
      setError("");
      return true;
    } catch (err) {
      setError("Gagal masuk mode layar penuh. Pastikan izin browser aktif lalu klik tombol kembali.");
      if (queueOwner.current && !lockedRef.current) {
        queue.current.push({
          incidentId: crypto.randomUUID(),
          eventType: "fullscreen_denied",
          timestamp: new Date().toISOString(),
          metadata: {
            source: "fullscreen_rejected",
            reason: err instanceof Error ? err.message : "api_rejected",
          },
        });
        saveQueue();
        void flush();
      }
      return false;
    }
  }, [flush, saveQueue]);

  // Pantau geometri jendela untuk indikasi split screen & kirim event transisi
  useEffect(() => {
    if (!splitScreenEnabled || paused) return;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const checkGeometry = (fromResize: boolean) => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const indicated = detectSplitScreenGeometry();
        const wasSplit = isSplitScreenRef.current;
        isSplitScreenRef.current = indicated;
        setSplitScreenIndicated(indicated);
        const now = Date.now();
        if (
          fromResize &&
          !wasSplit &&
          indicated &&
          !lockedRef.current &&
          !pausedRef.current &&
          now >= sleepCooldownUntilRef.current &&
          now - lastSplitEventAtRef.current >= 3000
        ) {
          lastSplitEventAtRef.current = now;
          recordEventRef.current("split_screen", {
            source: "window_resize",
            widthRatio: Number((window.outerWidth / Math.max(1, window.screen.availWidth)).toFixed(2)),
          });
        }
      }, 250);
    };

    const onResize = () => checkGeometry(true);
    window.addEventListener("resize", onResize);
    checkGeometry(false);
    return () => {
      window.removeEventListener("resize", onResize);
      if (resizeTimer) clearTimeout(resizeTimer);
    };
  }, [splitScreenEnabled, paused]);

  // Screen Wake Lock API: cegah layar mati saat siswa membaca soal panjang
  useEffect(() => {
    if (!examId || !studentId || locked || paused) return;
    const nav = navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> } };
    if (!nav.wakeLock) return;

    let active = true;
    let sentinel: WakeLockSentinelLike | null = null;
    let pending = false;
    let generation = 0;

    const handleReleased = () => {
      sentinel = null;
    };

    const releaseCurrent = () => {
      const previous = sentinel;
      sentinel = null;
      if (previous) {
        previous.removeEventListener?.("release", handleReleased);
        void previous.release().catch(() => {});
      }
    };

    const requestWakeLock = async () => {
      if (!active || document.hidden || pending || (sentinel && !sentinel.released)) return;
      pending = true;
      const requestedGeneration = generation;
      try {
        const acquired = await nav.wakeLock!.request("screen");
        if (!active || document.hidden || requestedGeneration !== generation) {
          await acquired.release().catch(() => {});
        } else {
          sentinel = acquired;
          acquired.addEventListener?.("release", handleReleased);
        }
      } catch {
        /* Wake lock opsional; bergantung dukungan OS/browser */
      } finally {
        pending = false;
        if (active && !document.hidden && requestedGeneration !== generation) void requestWakeLock();
      }
    };

    void requestWakeLock();

    const onVisibility = () => {
      if (document.hidden) {
        generation += 1;
        releaseCurrent();
      } else {
        void requestWakeLock();
      }
    };
    const onInteract = () => {
      if (!document.hidden && (!sentinel || sentinel.released)) void requestWakeLock();
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onInteract, { passive: true });
    return () => {
      active = false;
      generation += 1;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onInteract);
      releaseCurrent();
    };
  }, [examId, studentId, locked, paused]);

  useEffect(() => {
    if (!examId || !studentId || paused) return;
    const owner = `eduquas:pending-events:${examId}:${studentId}`;
    if (queueOwner.current !== owner) {
      queueOwner.current = owner;
      retryAttempt.current = 0;
      nextRetryAt.current = 0;
      try {
        const saved: unknown = JSON.parse(localStorage.getItem(owner) || "[]");
        queue.current = Array.isArray(saved)
          ? saved
              .filter(
                (item): item is ProctoringEventItem =>
                  !!item &&
                  typeof item === "object" &&
                  typeof item.incidentId === "string" &&
                  VALID_STORED_EVENTS.includes(item.eventType) &&
                  !!item.metadata &&
                  typeof item.metadata === "object"
              )
              .slice(0, 200)
          : [];
      } catch {
        queue.current = [];
      }
    }

    if (paused) return;
    void flush(true);

    const record = (eventType: ProctoringEventType, metadata: Record<string, unknown>) => {
      if (lockedRef.current || pausedRef.current) return;
      queue.current.push({
        incidentId: crypto.randomUUID(),
        eventType,
        timestamp: new Date().toISOString(),
        metadata,
      });
      if (queue.current.length > 200) queue.current = queue.current.slice(-200);
      saveQueue();
      void flush();
    };
    recordEventRef.current = record;

    const resolveCoalescedEvent = (signals: ("fullscreen_exit" | "tab_switch" | "window_blur")[]) => {
      let chosenType: "fullscreen_exit" | "tab_switch" | "window_blur";
      if (signals.includes("fullscreen_exit")) {
        chosenType = "fullscreen_exit";
      } else if (signals.includes("tab_switch")) {
        chosenType = "tab_switch";
      } else {
        chosenType = "window_blur";
      }

      const metadata: Record<string, unknown> = {
        coalescedSignals: signals,
        source: "proctoring_incident",
      };
      if (isSplitScreenRef.current) {
        metadata.splitScreenIndication = true;
      }
      return { chosenType, metadata };
    };

    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    let recentFullscreenExitAt = 0;

    const flushPendingSignalsKeepalive = () => {
      if (coalescingTimer.current) {
        clearTimeout(coalescingTimer.current);
        coalescingTimer.current = null;
      }
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
      if (hiddenTimer) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      const signals = Array.from(pendingSignals.current);
      pendingSignals.current.clear();
      if (!signals.length || lockedRef.current || pausedRef.current) return;

      const { chosenType, metadata } = resolveCoalescedEvent(signals);
      const item: ProctoringEventItem = {
        incidentId: crypto.randomUUID(),
        eventType: chosenType,
        timestamp: new Date().toISOString(),
        metadata,
      };
      queue.current.push(item);
      if (queue.current.length > 200) queue.current = queue.current.slice(-200);
      saveQueue();

      try {
        void fetch("/api/proctoring/event", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          keepalive: true,
          body: JSON.stringify(item),
        });
      } catch {
        /* Tetap tersimpan di localStorage untuk dikirim ulang saat kembali */
      }
    };

    const scheduleCoalescedViolation = () => {
      if (coalescingTimer.current) clearTimeout(coalescingTimer.current);
      coalescingTimer.current = setTimeout(() => {
        const signals = Array.from(pendingSignals.current);
        pendingSignals.current.clear();
        coalescingTimer.current = null;
        if (!signals.length || lockedRef.current || pausedRef.current) return;
        const { chosenType, metadata } = resolveCoalescedEvent(signals);
        record(chosenType, metadata);
      }, 350);
    };

    const clearPendingTimers = () => {
      if (coalescingTimer.current) {
        clearTimeout(coalescingTimer.current);
        coalescingTimer.current = null;
      }
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
      if (hiddenTimer) {
        clearTimeout(hiddenTimer);
        hiddenTimer = null;
      }
      recentFullscreenExitAt = 0;
      pendingSignals.current.clear();
    };

    let lastTick = Date.now();
    const markDeviceSleep = (reason: string) => {
      sleepCooldownUntilRef.current = Date.now() + SLEEP_COOLDOWN_MS;
      clearPendingTimers();
      windowBlurredRef.current = false;
      tabHiddenRef.current = false;
      if (typeof console !== "undefined") {
        console.debug("[Proctoring] Sleep/idle cooldown triggered", reason);
      }
    };

    const sleepTickTimer = window.setInterval(() => {
      const now = Date.now();
      if (now - lastTick > SLEEP_GAP_THRESHOLD_MS) {
        markDeviceSleep("timer_gap");
      }
      lastTick = now;
    }, 2000);

    const inSleepCooldown = () => Date.now() < sleepCooldownUntilRef.current;

    const scheduleHidden = () => {
      if (hiddenTimer || !tabSwitchEnabled) return;
      if (pendingSignals.current.has("fullscreen_exit") || Date.now() - recentFullscreenExitAt < 800) {
        pendingSignals.current.add("tab_switch");
        if (windowBlurredRef.current && focusLossEnabled) {
          pendingSignals.current.add("window_blur");
        }
        if (pendingSignals.current.has("fullscreen_exit")) {
          scheduleCoalescedViolation();
        } else {
          pendingSignals.current.clear();
        }
        return;
      }
      hiddenTimer = setTimeout(() => {
        hiddenTimer = null;
        if (!document.hidden || inSleepCooldown() || pausedRef.current) return;
        pendingSignals.current.add("tab_switch");
        if (windowBlurredRef.current && focusLossEnabled) {
          pendingSignals.current.add("window_blur");
        }
        scheduleCoalescedViolation();
      }, BRIEF_BLUR_GRACE_MS);
    };

    const onBlur = () => {
      if (inSleepCooldown() || pausedRef.current) return;
      windowBlurredRef.current = true;
      if (document.hidden) {
        if (!tabHiddenRef.current) {
          tabHiddenRef.current = true;
          scheduleHidden();
        }
        return;
      }
      if (!focusLossEnabled) return;
      if (pendingSignals.current.has("fullscreen_exit") || Date.now() - recentFullscreenExitAt < 800) {
        if (pendingSignals.current.has("fullscreen_exit")) {
          pendingSignals.current.add("window_blur");
          scheduleCoalescedViolation();
        }
        return;
      }
      if (briefBlurTimer.current) clearTimeout(briefBlurTimer.current);
      briefBlurTimer.current = setTimeout(() => {
        briefBlurTimer.current = null;
        if (windowBlurredRef.current && !document.hasFocus() && !inSleepCooldown() && !pausedRef.current) {
          pendingSignals.current.add("window_blur");
          scheduleCoalescedViolation();
        }
      }, BRIEF_BLUR_GRACE_MS);
    };

    const onFocus = () => {
      windowBlurredRef.current = false;
      recentFullscreenExitAt = 0;
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
      if (!document.hidden) {
        tabHiddenRef.current = false;
      }
    };

    const visibility = () => {
      if (inSleepCooldown() || pausedRef.current) return;
      if (document.hidden) {
        tabHiddenRef.current = true;
        scheduleHidden();
      } else {
        tabHiddenRef.current = false;
        recentFullscreenExitAt = 0;
        if (hiddenTimer) clearTimeout(hiddenTimer);
        hiddenTimer = null;
        if (document.hasFocus()) windowBlurredRef.current = false;
      }
    };

    const key = (event: KeyboardEvent) => {
      if (!toolsEnabled || !event.isTrusted || event.repeat || pausedRef.current) return;
      const mac = isMacPlatform();
      const isDevToolsShortcut =
        event.key === "F12" ||
        event.code === "F12" ||
        ((mac ? event.metaKey && event.altKey : event.ctrlKey && event.shiftKey) &&
          ["KeyI", "KeyJ", "KeyC", "KeyK"].includes(event.code));
      if (isDevToolsShortcut) {
        event.preventDefault();
        record("devtools", { source: "keyboard_shortcut", code: event.code });
      }
    };

    const fullscreenChange = () => {
      const entered = !!document.fullscreenElement;
      setFullscreen(entered);
      if (
        fullscreenEnabled &&
        wasFullscreen.current &&
        !entered &&
        !compatibilityModeRef.current &&
        !inSleepCooldown()
      ) {
        recentFullscreenExitAt = Date.now();
        if (hiddenTimer) {
          clearTimeout(hiddenTimer);
          hiddenTimer = null;
          if (document.hidden && tabSwitchEnabled) {
            pendingSignals.current.add("tab_switch");
          }
        }
        if (briefBlurTimer.current) {
          clearTimeout(briefBlurTimer.current);
          briefBlurTimer.current = null;
          if (windowBlurredRef.current && focusLossEnabled) {
            pendingSignals.current.add("window_blur");
          }
        }
        pendingSignals.current.add("fullscreen_exit");
        scheduleCoalescedViolation();
      } else if (entered) {
        recentFullscreenExitAt = 0;
      }
      wasFullscreen.current = entered;
    };

    const onFreeze = () => markDeviceSleep("page_freeze");
    const onResume = () => markDeviceSleep("page_resume");
    const onPageHide = () => flushPendingSignalsKeepalive();
    const retryOnline = () => {
      retryAttempt.current = 0;
      nextRetryAt.current = 0;
      void flush(true);
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("fullscreenchange", fullscreenChange);
    document.addEventListener("freeze", onFreeze);
    document.addEventListener("resume", onResume);
    window.addEventListener("keydown", key);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", retryOnline);

    return () => {
      flushPendingSignalsKeepalive();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("fullscreenchange", fullscreenChange);
      document.removeEventListener("freeze", onFreeze);
      document.removeEventListener("resume", onResume);
      window.removeEventListener("keydown", key);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", retryOnline);
      window.clearInterval(sleepTickTimer);
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
      if (hiddenTimer) clearTimeout(hiddenTimer);
      if (coalescingTimer.current) clearTimeout(coalescingTimer.current);
      if (briefBlurTimer.current) clearTimeout(briefBlurTimer.current);
    };
  }, [
    examId,
    studentId,
    paused,
    focusLossEnabled,
    tabSwitchEnabled,
    toolsEnabled,
    fullscreenEnabled,
    splitScreenEnabled,
    flush,
    saveQueue,
  ]);

  const recover = useCallback(
    async (acknowledgedCycleCount: number): Promise<{ success: boolean; isLocked?: boolean; message?: string }> => {
      if (document.hidden || !document.hasFocus()) {
        return {
          success: false,
          message: "Halaman harus aktif dan fokus sebelum pemulihan dapat dijalankan.",
        };
      }

      if (!compatibilityModeRef.current && fullscreenEnabled && !document.fullscreenElement) {
        const entered = await enterFullscreen();
        if (!entered || !document.fullscreenElement) {
          return {
            success: false,
            message: "Mode layar penuh wajib diaktifkan sebelum melanjutkan ujian.",
          };
        }
      }

      if (document.hidden || !document.hasFocus()) {
        return {
          success: false,
          message: "Halaman harus tetap fokus setelah masuk layar penuh.",
        };
      }

      try {
        const res = await post<{
          success: boolean;
          isLocked: boolean;
          violationCount: number;
          violationCycleCount: number;
          recoveredCycleCount: number;
          recoveryRequired: boolean;
        }>("/api/exam-session/recover", { acknowledgedCycleCount });

        if (res.recoveryRequired) {
          return {
            success: false,
            message: "Terdapat kejadian pelanggaran baru yang belum dipulihkan.",
          };
        }

        return { success: true, isLocked: res.isLocked };
      } catch (err) {
        return {
          success: false,
          message: err instanceof Error ? err.message : "Pemulihan sesi belum dapat dijalankan.",
        };
      }
    },
    [fullscreenEnabled, enterFullscreen]
  );

  const needsPreparation = fullscreenEnabled && !fullscreen && !compatibilityMode;

  return {
    fullscreen,
    fullscreenEnabled,
    compatibilityMode,
    needsPreparation,
    splitScreenIndicated,
    enterFullscreen,
    recover,
    error,
  };
}
