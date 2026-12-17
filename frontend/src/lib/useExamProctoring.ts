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
  metadata: Record<string, unknown>;
};

type ProctoringResponse = {
  isLocked: boolean;
  violationCount?: number;
  violationCycleCount?: number;
  recoveryRequired?: boolean;
};

type WakeLockSentinelLike = {
  released?: boolean;
  release: () => Promise<void>;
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
  return widthRatio <= 0.70;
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

  const flush = useCallback(async () => {
    if (sending.current || pausedRef.current) return;
    sending.current = true;
    const owner = queueOwner.current;
    try {
      while (owner && owner === queueOwner.current && queue.current.length && !pausedRef.current) {
        const item = queue.current[0];
        try {
          const result = await post<ProctoringResponse>("/api/proctoring/event", item);
          if (owner !== queueOwner.current) break;
          queue.current.shift();
          saveQueue();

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
        } catch (err) {
          if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
            // Drop permanently rejected 4xx items so later valid events are not head-of-line blocked.
            queue.current.shift();
            saveQueue();
            continue;
          }
          break;
        }
      }
    } finally {
      sending.current = false;
    }
  }, [onLock, onRecoveryRequired, saveQueue]);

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

    const requestWakeLock = async () => {
      if (!active || document.hidden || (sentinel && !sentinel.released)) return;
      try {
        sentinel = await nav.wakeLock!.request("screen");
      } catch {
        /* Wake lock opsional; bergantung dukungan OS/browser */
      }
    };

    const onVisibility = () => {
      if (!document.hidden) void requestWakeLock();
    };
    const onInteract = () => {
      void requestWakeLock();
    };

    void requestWakeLock();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pointerdown", onInteract, { passive: true });
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointerdown", onInteract);
      void sentinel?.release().catch(() => {});
    };
  }, [examId, studentId, locked, paused]);

  useEffect(() => {
    if (!examId || !studentId || paused) return;
    const owner = `eduquas:pending-events:${examId}:${studentId}`;
    if (queueOwner.current !== owner) {
      queueOwner.current = owner;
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

    void flush();

    const record = (eventType: ProctoringEventType, metadata: Record<string, unknown>) => {
      if (lockedRef.current || pausedRef.current) return;
      queue.current.push({ incidentId: crypto.randomUUID(), eventType, metadata });
      saveQueue();
      void flush();
    };
    recordEventRef.current = record;

    const buildPayloadFromSignals = (signals: Array<"fullscreen_exit" | "tab_switch" | "window_blur">) => {
      let chosenType: "fullscreen_exit" | "tab_switch" | "window_blur";
      if (signals.includes("fullscreen_exit")) {
        chosenType = "fullscreen_exit";
      } else if (signals.includes("tab_switch")) {
        chosenType = "tab_switch";
      } else {
        chosenType = "window_blur";
      }

      const splitNow = splitScreenEnabled && detectSplitScreenGeometry();
      if (splitNow !== isSplitScreenRef.current) {
        isSplitScreenRef.current = splitNow;
        setSplitScreenIndicated(splitNow);
      }

      const metadata: Record<string, unknown> = {
        coalescedSignals: signals,
        source: "proctoring_incident",
      };
      if (splitNow) {
        metadata.splitScreenIndication = true;
      }
      const ext = (window.screen as Screen & { isExtended?: boolean }).isExtended;
      if (ext) {
        metadata.extendedDisplay = true;
      }
      return { chosenType, metadata };
    };

    const flushPendingSignalsKeepalive = () => {
      if (coalescingTimer.current) {
        clearTimeout(coalescingTimer.current);
        coalescingTimer.current = null;
      }
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
      const signals = Array.from(pendingSignals.current);
      pendingSignals.current.clear();
      if (!signals.length || lockedRef.current || pausedRef.current) return;
      const { chosenType, metadata } = buildPayloadFromSignals(signals);
      const item: ProctoringEventItem = {
        incidentId: crypto.randomUUID(),
        eventType: chosenType,
        metadata,
      };
      queue.current.push(item);
      saveQueue();
      try {
        void fetch("/api/proctoring/event", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(item),
          keepalive: true,
        });
      } catch {
        /* Fallback ke antrean localStorage */
      }
    };

    const scheduleCoalescedViolation = () => {
      if (coalescingTimer.current) clearTimeout(coalescingTimer.current);
      coalescingTimer.current = setTimeout(() => {
        const signals = Array.from(pendingSignals.current);
        pendingSignals.current.clear();
        coalescingTimer.current = null;
        if (!signals.length || lockedRef.current || pausedRef.current) return;
        const { chosenType, metadata } = buildPayloadFromSignals(signals);
        record(chosenType, metadata);
      }, 350);
    };

    const cancelPendingViolationTimers = () => {
      if (coalescingTimer.current) {
        clearTimeout(coalescingTimer.current);
        coalescingTimer.current = null;
      }
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
      pendingSignals.current.clear();
    };

    let lastTick = Date.now();
    const markDeviceSleep = (reason: "clock_jump" | "page_freeze" | "page_resume", gapMs?: number) => {
      const now = Date.now();
      const inCooldown = now < sleepCooldownUntilRef.current;
      sleepCooldownUntilRef.current = now + SLEEP_COOLDOWN_MS;
      cancelPendingViolationTimers();
      if (!inCooldown && !lockedRef.current && !pausedRef.current) {
        record("reconnect", {
          source: "device_sleep_resume",
          reason,
          ...(gapMs !== undefined ? { gapMs } : {}),
        });
      }
    };

    const sleepTickTimer = window.setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      if (gap > SLEEP_GAP_THRESHOLD_MS) {
        markDeviceSleep("clock_jump", gap);
      }
    }, 1000);

    windowBlurredRef.current = typeof document !== "undefined" ? !document.hasFocus() : false;
    tabHiddenRef.current = typeof document !== "undefined" ? document.hidden : false;
    wasFullscreen.current = typeof document !== "undefined" ? Boolean(document.fullscreenElement) : false;

    const inSleepCooldown = () => Date.now() < sleepCooldownUntilRef.current;

    const onBlur = () => {
      if (inSleepCooldown()) return;
      windowBlurredRef.current = true;
      if (document.hidden) {
        if (tabSwitchEnabled && !tabHiddenRef.current) {
          tabHiddenRef.current = true;
          pendingSignals.current.add("tab_switch");
          scheduleCoalescedViolation();
        }
        return;
      }
      if (!focusLossEnabled) return;
      if (briefBlurTimer.current) clearTimeout(briefBlurTimer.current);
      briefBlurTimer.current = setTimeout(() => {
        briefBlurTimer.current = null;
        if (inSleepCooldown() || !windowBlurredRef.current || document.hidden || pausedRef.current) return;
        pendingSignals.current.add("window_blur");
        scheduleCoalescedViolation();
      }, BRIEF_BLUR_GRACE_MS);
    };

    const onFocus = () => {
      windowBlurredRef.current = false;
      if (briefBlurTimer.current) {
        clearTimeout(briefBlurTimer.current);
        briefBlurTimer.current = null;
      }
    };

    const visibility = () => {
      if (document.hidden) {
        if (inSleepCooldown()) return;
        tabHiddenRef.current = true;
        if (briefBlurTimer.current) {
          clearTimeout(briefBlurTimer.current);
          briefBlurTimer.current = null;
        }
        if (tabSwitchEnabled) {
          pendingSignals.current.add("tab_switch");
          if (windowBlurredRef.current && focusLossEnabled) {
            pendingSignals.current.add("window_blur");
          }
          scheduleCoalescedViolation();
        }
      } else {
        tabHiddenRef.current = false;
        if (document.hasFocus()) windowBlurredRef.current = false;
      }
    };

    const key = (event: KeyboardEvent) => {
      if (!toolsEnabled || !event.isTrusted || event.repeat) return;
      const mac = isMacPlatform();
      const isDevToolsShortcut =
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
        pendingSignals.current.add("fullscreen_exit");
        scheduleCoalescedViolation();
      }
      wasFullscreen.current = entered;
    };

    const onFreeze = () => markDeviceSleep("page_freeze");
    const onResume = () => markDeviceSleep("page_resume");
    const onPageHide = () => flushPendingSignalsKeepalive();
    const retry = () => {
      void flush();
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("fullscreenchange", fullscreenChange);
    document.addEventListener("freeze", onFreeze);
    document.addEventListener("resume", onResume);
    window.addEventListener("keydown", key);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", retry);

    const timer = window.setInterval(retry, 5000);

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
      window.removeEventListener("online", retry);
      window.clearInterval(timer);
      window.clearInterval(sleepTickTimer);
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
