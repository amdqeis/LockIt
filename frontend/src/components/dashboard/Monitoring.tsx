"use client";
import { MotionButton } from "@/components/MotionButton";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { motion, useReducedMotion } from "framer-motion";
import { io } from "socket.io-client";
import { Dialog } from "@/components/Dialog";
import { socketOrigin } from "@/lib/api";
import { staffApi, staffSend } from "@/lib/staff-api";
import { motionTokens } from "@/lib/motion";
import { ExamListSkeleton, ProctoringSkeleton, SkeletonCircle, SkeletonText } from "@/components/skeletons";
import { ErrorText, Icon, message } from "./Dashboard";
import type { Classroom, Exam, GradeLevel, Student } from "./types";
import { HierarchyBreadcrumb, HierarchyCard, useHierarchyNavigation } from "./HierarchyNavigation";

type Snapshot = {
  exam: {
    id: string;
    title: string;
    className: string | null;
    accessCode: string;
    durationMinutes?: number;
    scheduledStartAt?: string | null;
    status: string;
    startTime: string | null;
    endTime: string | null;
    subjectName?: string | null;
  };
  overview: {
    totalJoined?: number;
    waitingCount: number;
    acceptedCount?: number;
    activeCount: number;
    disconnectedCount?: number;
    submittedCount: number;
    lockedCount: number;
  };
  serverTime: string;
};

type History = {
  events: { id: string; eventType: string; timestamp: string; metadata?: Record<string, unknown> | null }[];
  warnings: { id: string; message: string; sentAt: string }[];
  admissionHistory: { id: string; action: string; reason: string | null; createdAt: string }[];
};

type Action = "accept" | "reject" | "unlock" | "kick" | "warn";
const labels: Record<Action, string> = {
  accept: "Setujui",
  reject: "Tolak",
  unlock: "Buka kunci",
  kick: "Keluarkan",
  warn: "Kirim peringatan",
};

function getGrade(score: number): string {
  if (score >= 95) return "A+";
  if (score >= 90) return "A";
  if (score >= 85) return "A-";
  if (score >= 80) return "B+";
  if (score >= 75) return "B";
  if (score >= 70) return "B-";
  if (score >= 60) return "C";
  return "D";
}

const statusLabels: Record<string, string> = {
  waiting: "Menunggu",
  accepted: "Siap",
  active: "Aktif",
  submitted: "Selesai",
  disconnected: "Terputus",
  rejected: "Ditolak",
  kicked: "Dikeluarkan",
};

const violationLabels: Record<string, string> = {
  fullscreen_exit: "Keluar fullscreen",
  fullscreen_denied: "Fullscreen ditolak",
  window_blur: "Kehilangan fokus jendela",
  tab_switch: "Pindah tab",
  copy_attempt: "Percobaan salin",
  paste_attempt: "Percobaan tempel",
  right_click: "Klik kanan",
  devtools: "Membuka DevTools",
  ip_change: "Perubahan IP",
  screenshot: "Percobaan screenshot",
};

function formatClockDot(iso?: string | null): string {
  if (!iso) return "--.--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--.--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}.${pad(date.getMinutes())}`;
}

function applyClockToBaseDate(baseIso: string | null | undefined, clockText: string, fallbackMs: number): Date | null {
  const match = /^(\d{1,2})[.:](\d{2})$/.exec(clockText.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  const base = baseIso ? new Date(baseIso) : new Date(fallbackMs);
  const date = Number.isNaN(base.getTime()) ? new Date(fallbackMs) : new Date(base.getTime());
  date.setHours(hours, minutes, 0, 0);
  return date;
}

function formatViolationTime(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "Baru saja";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} mnt lalu`;
  return new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

type HierarchicalMonitoringSubject = {
  subjectId: string | null;
  subjectName: string;
  gradeLevelName: string | null;
  totalExams: number;
  activeExams: number;
  exams: Exam[];
};

type HierarchicalMonitoringClassroom = {
  classroomId: string | null;
  className: string;
  gradeLevelId: string | null;
  gradeLevelName: string | null;
  totalExams: number;
  activeExams: number;
  subjects: HierarchicalMonitoringSubject[];
};

function ClockField({
  value,
  onChange,
  onCommit,
  onCancel,
  disabled,
  ariaLabel,
  focusRef,
}: {
  value: string;
  onChange: (next: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  disabled?: boolean;
  ariaLabel: string;
  focusRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const minRef = useRef<HTMLInputElement>(null);
  const internalHourRef = useRef<HTMLInputElement>(null);
  const hourRef = focusRef ?? internalHourRef;
  const parts = value.split(".");
  const hourVal = parts[0] ?? "";
  const minVal = parts[1] ?? "";

  function handleHourChange(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    if (!digits) {
      onChange(`.${minVal}`);
      return;
    }
    if (digits.length === 1) {
      if (Number(digits) > 2) {
        onChange(`0${digits}.${minVal || "00"}`);
        minRef.current?.focus();
        minRef.current?.select();
      } else {
        onChange(`${digits}.${minVal}`);
      }
      return;
    }
    const clamped = Math.min(23, Number(digits));
    onChange(`${String(clamped).padStart(2, "0")}.${minVal || "00"}`);
    minRef.current?.focus();
    minRef.current?.select();
  }

  function handleMinChange(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    if (!digits) {
      onChange(`${hourVal}.`);
      return;
    }
    if (digits.length === 1) {
      if (Number(digits) > 5) {
        onChange(`${hourVal || "00"}.0${digits}`);
      } else {
        onChange(`${hourVal || "00"}.${digits}`);
      }
      return;
    }
    const clamped = Math.min(59, Number(digits));
    onChange(`${hourVal || "00"}.${String(clamped).padStart(2, "0")}`);
  }

  function stepHour(delta: number) {
    const current = Number(hourVal);
    const next = ((Number.isNaN(current) ? 0 : current) + delta + 24) % 24;
    onChange(`${String(next).padStart(2, "0")}.${minVal.padStart(2, "0") || "00"}`);
  }

  function stepMin(delta: number) {
    const current = Number(minVal);
    const next = ((Number.isNaN(current) ? 0 : current) + delta + 60) % 60;
    onChange(`${hourVal.padStart(2, "0") || "00"}.${String(next).padStart(2, "0")}`);
  }

  return (
    <span className="proctor-clock-field" aria-label={ariaLabel}>
      <input
        ref={hourRef}
        type="text"
        inputMode="numeric"
        maxLength={2}
        className="proctor-clock-slot"
        aria-label={`${ariaLabel} jam`}
        placeholder="00"
        value={hourVal}
        disabled={disabled}
        onBlur={() => {
          if (hourVal.length === 1) onChange(`${hourVal.padStart(2, "0")}.${minVal.padStart(2, "0")}`);
        }}
        onChange={(e) => handleHourChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onCommit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            stepHour(1);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            stepHour(-1);
          } else if (e.key === "." || e.key === ":" || e.key === "ArrowRight") {
            e.preventDefault();
            minRef.current?.focus();
            minRef.current?.select();
          }
        }}
      />
      <span className="proctor-clock-dot">.</span>
      <input
        ref={minRef}
        type="text"
        inputMode="numeric"
        maxLength={2}
        className="proctor-clock-slot"
        aria-label={`${ariaLabel} menit`}
        placeholder="00"
        value={minVal}
        disabled={disabled}
        onBlur={() => {
          if (minVal.length === 1) onChange(`${hourVal.padStart(2, "0")}.${minVal.padStart(2, "0")}`);
        }}
        onChange={(e) => handleMinChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onCommit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            stepMin(1);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            stepMin(-1);
          } else if ((e.key === "Backspace" && !minVal) || e.key === "ArrowLeft") {
            e.preventDefault();
            hourRef.current?.focus();
            hourRef.current?.select();
          }
        }}
      />
    </span>
  );
}

export function Monitoring() {
  const reduceMotion = useReducedMotion();
  const search = useSearchParams();
  const router = useRouter();
  const id = search.get("exam") || "";

  // List view states
  const [gradeLevels, setGradeLevels] = useState<GradeLevel[]>([]);
  const [classrooms, setClassrooms] = useState<Classroom[]>([]);
  const { selectedGradeId, selectedClassroomId, setSelectedGradeId, setSelectedClassroomId } = useHierarchyNavigation();
  const [groups, setGroups] = useState<HierarchicalMonitoringClassroom[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(true);
  const [listQuery, setListQuery] = useState(() => search.get("search") || "");
  const listRequest = useRef(0);

  const allMonitoringExams = useMemo(() => {
    const map = new Map<string, Exam>();
    for (const g of groups) {
      for (const s of g.subjects) {
        for (const e of s.exams) {
          if (!map.has(e.id)) map.set(e.id, e);
        }
      }
    }
    const exams = Array.from(map.values());
    if (!listQuery.trim()) return exams;
    const q = listQuery.toLowerCase();
    return exams.filter((e) =>
      e.title.toLowerCase().includes(q) ||
      (e.className && e.className.toLowerCase().includes(q)) ||
      (e.subjectName && e.subjectName.toLowerCase().includes(q))
    );
  }, [groups, listQuery]);

  const activeExamsList = useMemo(
    () => allMonitoringExams.filter((e) => e.status === "active"),
    [allMonitoringExams]
  );

  const upcomingExamsList = useMemo(
    () => allMonitoringExams.filter((e) => e.status === "draft"),
    [allMonitoringExams]
  );

  // Proctoring active exam states
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  const [student, setStudent] = useState<Student | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [studentFilter, setStudentFilter] = useState<"all" | "in-progress" | "completed" | "locked" | "lobby">("all");
  const [copiedCode, setCopiedCode] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);

  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState("");
  const [globalAction, setGlobalAction] = useState<"active" | "ended" | null>(null);
  const [draftStartClock, setDraftStartClock] = useState<string | null>(null);
  const [draftEndClock, setDraftEndClock] = useState<string | null>(null);
  const [timeSaving, setTimeSaving] = useState(false);
  const startClockInputRef = useRef<HTMLInputElement | null>(null);
  const endClockInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [presence, setPresence] = useState<Record<string, number>>({});
  const [now, setNow] = useState(0);
  const [clockOffset, setClockOffset] = useState(0);
  const [studentPage, setStudentPage] = useState(1);
  const [studentPages, setStudentPages] = useState(0);
  const [studentTotal, setStudentTotal] = useState(0);
  const studentRequest = useRef(0);
  const refreshInFlight = useRef(false);
  const refreshPending = useRef(false);
  const pollTimerRef = useRef<number>(0);
  const mountedExamId = useRef("");
  const latestQueryRef = useRef({ id, studentPage, studentFilter, query });
  const loadRef = useRef<() => Promise<void>>(async () => {});

  async function approveBrowserTransfer() {
    if (!student?.takeoverRequestedAt || !id) return;
    setTakeoverBusy(true);
    try {
      await staffSend(`/api/exams/${id}/students/${student.id}/takeover`, "POST", { requestedAt: student.takeoverRequestedAt });
      await load();
      setError("");
    } catch (err) { setError(message(err)); }
    finally { setTakeoverBusy(false); }
  }

  const loadList = useCallback(async () => {
    const request = ++listRequest.current;
    const groupParams = new URLSearchParams();
    if (listQuery.trim()) groupParams.set("search", listQuery.trim());

    try {
      setGroupsLoading(true);
      const [gradesData, classData, groupData] = await Promise.all([
        staffApi<GradeLevel[]>("/api/academic/grade-levels?includeArchived=true"),
        staffApi<Classroom[]>("/api/academic/classrooms?includeArchived=true"),
        staffApi<{ groups: HierarchicalMonitoringClassroom[] } | HierarchicalMonitoringClassroom[]>(
          `/api/exams/groups?${groupParams.toString()}`
        ),
      ]);

      if (request === listRequest.current) {
        setGradeLevels(gradesData);
        setClassrooms(classData);
        const rawGroups = (groupData as { groups?: HierarchicalMonitoringClassroom[] })?.groups ?? groupData;
        setGroups(Array.isArray(rawGroups) ? rawGroups : []);
        setError("");
      }
    } catch (e) {
      if (request === listRequest.current) setError(message(e));
    } finally {
      if (request === listRequest.current) {
        setGroupsLoading(false);
      }
    }
  }, [listQuery]);

  useEffect(() => {
    if (id) return;
    const timer = window.setTimeout(() => void loadList(), 180);
    return () => window.clearTimeout(timer);
  }, [id, loadList]);

  const gradeLevelStats = useMemo(() => {
    return gradeLevels.map((gl) => {
      const matchingGroups = groups.filter(g => g.gradeLevelId === gl.id);
      matchingGroups.push(...classrooms.filter(c => c.gradeLevelId === gl.id && !matchingGroups.some(g => g.classroomId === c.id))
        .map(c => ({ classroomId: c.id, className: c.name, gradeLevelId: c.gradeLevelId, gradeLevelName: gl.name, totalExams: 0, activeExams: 0, subjects: [] })));
      const totalClasses = matchingGroups.length;
      const totalExams = matchingGroups.reduce((acc, g) => acc + g.totalExams, 0);
      const activeExams = matchingGroups.reduce((acc, g) => acc + g.activeExams, 0);
      const draftExams = matchingGroups.reduce((acc, g) => acc + g.subjects.flatMap(s => s.exams).filter(e => e.status === "draft").length, 0);

      return {
        ...gl,
        totalClasses,
        totalExams,
        activeExams,
        draftExams,
        groups: matchingGroups,
      };
    });
  }, [gradeLevels, groups, classrooms]);

  const currentGrade = useMemo(() => {
    if (!selectedGradeId) return null;
    return gradeLevelStats.find((gl) => gl.id === selectedGradeId) || null;
  }, [gradeLevelStats, selectedGradeId]);

  const classesInCurrentGrade = useMemo(() => {
    if (!currentGrade) return [];
    return currentGrade.groups;
  }, [currentGrade]);

  const selectedClassGroup = useMemo(() => {
    if (!selectedClassroomId) return null;
    return classesInCurrentGrade.find((g) => (g.classroomId || g.className) === selectedClassroomId) || null;
  }, [classesInCurrentGrade, selectedClassroomId]);

  const examsInCurrentClass = useMemo(() => {
    if (!selectedClassGroup) return [];
    const map = new Map<string, Exam>();
    for (const s of selectedClassGroup.subjects) {
      for (const e of s.exams) {
        if (!map.has(e.id)) map.set(e.id, e);
      }
    }
    const exams = Array.from(map.values());
    if (!listQuery.trim()) return exams;
    const q = listQuery.toLowerCase();
    return exams.filter((e) =>
      e.title.toLowerCase().includes(q) ||
      (e.subjectName && e.subjectName.toLowerCase().includes(q))
    );
  }, [selectedClassGroup, listQuery]);

  const activeExamsInClass = useMemo(
    () => examsInCurrentClass.filter((e) => e.status === "active"),
    [examsInCurrentClass]
  );

  const upcomingExamsInClass = useMemo(
    () => examsInCurrentClass.filter((e) => e.status === "draft"),
    [examsInCurrentClass]
  );

  useEffect(() => {
    latestQueryRef.current = { id, studentPage, studentFilter, query };
  }, [id, studentPage, studentFilter, query]);

  const load = useCallback(async () => {
    const activeExamId = latestQueryRef.current.id;
    if (!activeExamId) return;
    if (refreshInFlight.current) {
      refreshPending.current = true;
      return;
    }
    refreshInFlight.current = true;
    window.clearTimeout(pollTimerRef.current);
    try {
      do {
        refreshPending.current = false;
        const currentParams = latestQueryRef.current;
        if (!currentParams.id) break;
        const request = ++studentRequest.current;
        try {
          const params = new URLSearchParams({
            page: String(currentParams.studentPage),
            pageSize: "40",
            filter: currentParams.studentFilter,
          });
          if (currentParams.query.trim()) params.set("search", currentParams.query.trim());
          const [s, data] = await Promise.all([
            staffApi<Snapshot>(`/api/exams/${currentParams.id}/dashboard`),
            staffApi<{ students: Student[]; totalPages: number; totalStudents: number }>(
              `/api/exams/${currentParams.id}/students?${params}`
            ),
          ]);
          if (request !== studentRequest.current || latestQueryRef.current.id !== currentParams.id) return;
          setSnapshot(s);
          setClockOffset(Date.parse(s.serverTime) - Date.now());
          setStudents(data.students);
          setStudent(current => current ? data.students.find(item => item.id === current.id) || current : null);
          setStudentPages(data.totalPages);
          setStudentTotal(data.totalStudents);
          setError("");
        } catch (e) {
          if (request === studentRequest.current) setError(message(e));
        }
      } while (refreshPending.current);
    } finally {
      refreshInFlight.current = false;
      window.clearTimeout(pollTimerRef.current);
      if (latestQueryRef.current.id && typeof document !== "undefined" && !document.hidden) {
        pollTimerRef.current = window.setTimeout(() => {
          void loadRef.current();
        }, 12000);
      }
    }
  }, []);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    if (!id) {
      mountedExamId.current = "";
      return;
    }
    const isInitialForExam = mountedExamId.current !== id;
    mountedExamId.current = id;
    const delay = isInitialForExam ? 0 : 140;
    const timer = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(timer);
  }, [id, studentPage, studentFilter, query, load]);

  // Real-time Socket.IO Connection
  useEffect(() => {
    if (!id) return;
    const initialTick = window.setTimeout(() => setNow(Date.now()), 0);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);

    let scheduled = 0;
    const refresh = () => {
      if (!scheduled) {
        scheduled = window.setTimeout(() => {
          scheduled = 0;
          void loadRef.current();
        }, 2500);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(pollTimerRef.current);
      } else {
        void loadRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    let hasConnectedOnce = false;
    const socket = io(`${socketOrigin()}/teacher-dashboard`, { withCredentials: true });
    socket.on("connect", () => {
      socket.emit("join_exam_dashboard", { examId: id });
      if (hasConnectedOnce) {
        refresh();
      }
      hasConnectedOnce = true;
    });

    socket.on(
      "student_presence",
      (data: { studentId?: string; lastSeen?: string; status?: string }) => {
        if (data.studentId && data.lastSeen && data.status !== "disconnected") {
          setPresence((p) => ({ ...p, [data.studentId!]: Date.parse(data.lastSeen!) }));
        }
      }
    );

    socket.on("student_violation", () => {
      refresh();
    });

    socket.on("student_violation_batch", () => {
      refresh();
    });

    socket.on("student_status_changed", () => {
      refresh();
    });

    const events = [
      "student_joined_waiting",
      "student_submitted",
      "grading_updated",
      "student_unlocked",
      "student_recovered",
      "exam_started",
      "exam_ended",
      "exam_time_updated",
    ];
    events.forEach((event) => socket.on(event, refresh));
    socket.on("student_answer_progress", (update: { studentId: string; answeredCount: number }) => {
      setStudents(previous => previous.map(row => row.id === update.studentId ? { ...row, answeredCount: update.answeredCount } : row));
      setStudent(previous => previous?.id === update.studentId ? { ...previous, answeredCount: update.answeredCount } : previous);
    });

    return () => {
      window.clearTimeout(initialTick);
      window.clearTimeout(scheduled);
      window.clearTimeout(pollTimerRef.current);
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisibility);
      socket.disconnect();
      setPresence({});
    };
  }, [id]);

  async function detail(s: Student) {
    setStudent(s);
    setAction(null);
    setHistory(null);
    try {
      setHistory(await staffApi<History>(`/api/exams/${id}/students/${s.id}/violations`));
    } catch (e) {
      setError(message(e));
    }
  }

  async function runAction() {
    if (!student || !action) return;
    setBusy(true);
    setError("");
    try {
      await staffSend(
        `/api/exams/${id}/students/${student.id}/${action}`,
        "POST",
        action === "warn"
          ? { message: reason }
          : action === "reject" || action === "kick"
          ? { reason }
          : {}
      );
      if (action === "unlock") {
        setStudents((prev) => prev.map((item) => (item.id === student.id ? { ...item, isLocked: false, violationCycleCount: 0 } : item)));
      } else if (action === "accept") {
        setStudents((prev) => prev.map((item) => (item.id === student.id ? { ...item, status: snapshot?.exam.status === "active" ? "active" : "accepted" } : item)));
      } else if (action === "reject" || action === "kick") {
        const nextStatus = action === "reject" ? "rejected" : "kicked";
        setStudents((prev) => prev.map((item) => (item.id === student.id ? { ...item, status: nextStatus, isLocked: false } : item)));
      }
      setAction(null);
      setReason("");
      setStudent(null);
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function runQuickAction(s: Student, act: Action, customReason = "") {
    setBusy(true);
    setError("");
    try {
      await staffSend(
        `/api/exams/${id}/students/${s.id}/${act}`,
        "POST",
        act === "reject" || act === "kick" ? { reason: customReason } : {}
      );
      if (act === "unlock") {
        setStudents((prev) => prev.map((item) => (item.id === s.id ? { ...item, isLocked: false, violationCycleCount: 0 } : item)));
      } else if (act === "accept") {
        setStudents((prev) => prev.map((item) => (item.id === s.id ? { ...item, status: snapshot?.exam.status === "active" ? "active" : "accepted" } : item)));
      } else if (act === "reject" || act === "kick") {
        const nextStatus = act === "reject" ? "rejected" : "kicked";
        setStudents((prev) => prev.map((item) => (item.id === s.id ? { ...item, status: nextStatus, isLocked: false } : item)));
      }
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function changeStatus() {
    if (!globalAction) return;
    setBusy(true);
    setError("");
    try {
      await staffSend(`/api/exams/${id}/status`, "PUT", { status: globalAction });
      setGlobalAction(null);
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const displayStartIso = snapshot?.exam.startTime || snapshot?.exam.scheduledStartAt || null;
  const displayEndIso = (() => {
    if (snapshot?.exam.endTime) return snapshot.exam.endTime;
    if (snapshot?.exam.scheduledStartAt && snapshot?.exam.durationMinutes) {
      const startMs = Date.parse(snapshot.exam.scheduledStartAt);
      if (!Number.isNaN(startMs)) {
        return new Date(startMs + snapshot.exam.durationMinutes * 60_000).toISOString();
      }
    }
    return null;
  })();

  const startClockText = draftStartClock ?? formatClockDot(displayStartIso);
  const endClockText = draftEndClock ?? formatClockDot(displayEndIso);
  const isTimeDirty = draftStartClock !== null || draftEndClock !== null;

  async function saveInlineTime(nextStartVal?: string, nextEndVal?: string) {
    if (!id || !snapshot) return;
    const rawStart = nextStartVal ?? startClockText;
    const rawEnd = nextEndVal ?? endClockText;
    setTimeSaving(true);
    setError("");
    try {
      const currentMs = now + clockOffset;
      if (snapshot.exam.status === "active") {
        const nextEnd = applyClockToBaseDate(snapshot.exam.endTime || snapshot.exam.startTime, rawEnd, currentMs);
        if (!nextEnd) {
          setError("Format jam selesai gunakan HH.MM (mis. 11.45).");
          setTimeSaving(false);
          return;
        }
        await staffSend(`/api/exams/${id}`, "PUT", { endTime: nextEnd.toISOString() });
      } else {
        const nextStart = applyClockToBaseDate(snapshot.exam.scheduledStartAt, rawStart, currentMs);
        const nextEnd = applyClockToBaseDate(snapshot.exam.scheduledStartAt, rawEnd, currentMs);
        if (!nextStart || !nextEnd) {
          setError("Format jam gunakan HH.MM (mis. 10.45).");
          setTimeSaving(false);
          return;
        }
        const diffMin = Math.round((nextEnd.getTime() - nextStart.getTime()) / 60_000);
        if (diffMin < 5 || diffMin > 360) {
          setError("Durasi ujian harus 5–360 menit.");
          setTimeSaving(false);
          return;
        }
        await staffSend(`/api/exams/${id}`, "PUT", {
          scheduledStartAt: nextStart.toISOString(),
          durationMinutes: diffMin,
        });
      }
      setDraftStartClock(null);
      setDraftEndClock(null);
      await load();
    } catch (e) {
      setError(message(e));
    } finally {
      setTimeSaving(false);
    }
  }

  const remaining = snapshot?.exam.endTime
    ? Math.max(0, Math.ceil((Date.parse(snapshot.exam.endTime) - (now + clockOffset)) / 1000))
    : 0;
  const time = `${String(Math.floor(remaining / 3600)).padStart(2, "0")}:${String(
    Math.floor((remaining % 3600) / 60)
  ).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;

  // Filter students based on active pill
  const filteredStudents = useMemo(() => {
    return students.filter((s) => {
      if (studentFilter === "in-progress") {
        return s.status === "active" || s.status === "accepted" || s.status === "disconnected";
      }
      if (studentFilter === "completed") return s.status === "submitted";
      if (studentFilter === "locked") {
        return s.isLocked && (s.status === "active" || s.status === "disconnected");
      }
      if (studentFilter === "lobby") return s.status === "waiting";
      return true;
    });
  }, [students, studentFilter]);

  const allStudentsCount = snapshot?.overview.totalJoined ?? studentTotal;
  const inProgressCount = snapshot
    ? (snapshot.overview.activeCount ?? 0) + (snapshot.overview.acceptedCount ?? 0) + (snapshot.overview.disconnectedCount ?? 0)
    : students.filter((s) => s.status === "active" || s.status === "accepted" || s.status === "disconnected").length;
  const completedCount = snapshot?.overview.submittedCount ?? students.filter((s) => s.status === "submitted").length;
  const lockedCount = snapshot?.overview.lockedCount ?? students.filter((s) => s.isLocked && (s.status === "active" || s.status === "disconnected")).length;
  const waitingCount = snapshot?.overview.waitingCount ?? students.filter((s) => s.status === "waiting").length;

  // ─── LIST VIEW JIKA BELUM MEMILIH UJIAN (3 TAHAP DRILLDOWN) ────────────────
  if (!id) {
    return (
      <div className="proctor-page">
        <div className="proctor-top-bar">
          <div className="proctor-title-wrap">
            <div className="proctor-title-row">
              <h1>Monitoring Ujian</h1>
            </div>
            <p className="proctor-subtitle">Pantau aktivitas ujian berlangsung dan kelola persiapan sesi secara real-time.</p>
          </div>
        </div>

        <ErrorText error={error} />

        {/* Unified Card: Ujian Berlangsung & Akan Datang */}
        <div className="monitoring-unified-card">
          <div className="monitoring-unified-head">
            <div>
              <h2>Aktivitas Monitoring Ujian</h2>
              <p>Pantau ujian yang sedang berjalan dan kelola persiapan ujian berikutnya.</p>
            </div>
          </div>
          <div className="monitoring-unified-grid">
            <div className="monitoring-unified-col">
              <div className="monitoring-unified-col-header">
                <strong>Ujian Sedang Berlangsung</strong>
                <span className="monitoring-unified-badge live">{activeExamsList.length} Berlangsung</span>
              </div>
              {activeExamsList.length > 0 ? (
                <div className="monitoring-unified-list">
                  {activeExamsList.map((exam) => (
                    <div key={exam.id} className="monitoring-unified-item">
                      <div className="monitoring-unified-item-top">
                        <span className="monitoring-unified-item-title">{exam.title}</span>
                        <span className="monitoring-unified-badge live">Berlangsung</span>
                      </div>
                      <div className="monitoring-unified-item-meta">
                        <span>{exam.className || "Semua Kelas"}</span>
                        {exam.subjectName && <span>· {exam.subjectName}</span>}
                        <span>· {exam._count?.students ?? 0} peserta</span>
                        <span>· Kode: <code>{exam.accessCode}</code></span>
                      </div>
                      <div className="monitoring-unified-item-action">
                        <MotionButton
                          className="staff-primary"
                          style={{ height: "30px", fontSize: "11px", padding: "0 12px" }}
                          onClick={() => {
                            const params = new URLSearchParams({ exam: exam.id });
                            if (exam.classroomId) params.set("classroomId", exam.classroomId);
                            router.push(`/dashboard/monitoring?${params}`);
                          }}
                        >
                          Buka Monitoring →
                        </MotionButton>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="monitoring-unified-empty">Tidak ada ujian yang sedang berlangsung saat ini.</p>
              )}
            </div>

            <div className="monitoring-unified-col">
              <div className="monitoring-unified-col-header">
                <strong>Ujian yang Akan Datang</strong>
                <span className="monitoring-unified-badge upcoming">{upcomingExamsList.length} Terjadwal</span>
              </div>
              {upcomingExamsList.length > 0 ? (
                <div className="monitoring-unified-list">
                  {upcomingExamsList.map((exam) => (
                    <div key={exam.id} className="monitoring-unified-item">
                      <div className="monitoring-unified-item-top">
                        <span className="monitoring-unified-item-title">{exam.title}</span>
                        <span className="monitoring-unified-badge upcoming">Persiapan</span>
                      </div>
                      <div className="monitoring-unified-item-meta">
                        <span>{exam.className || "Semua Kelas"}</span>
                        {exam.subjectName && <span>· {exam.subjectName}</span>}
                        <span>· {exam.scheduledStartAt ? new Date(exam.scheduledStartAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Jadwal fleksibel"}</span>
                        <span>· Kode: <code>{exam.accessCode}</code></span>
                      </div>
                      <div className="monitoring-unified-item-action">
                        <MotionButton
                          className="staff-secondary"
                          style={{ height: "30px", fontSize: "11px", padding: "0 12px" }}
                          onClick={() => {
                            const params = new URLSearchParams({ exam: exam.id });
                            if (exam.classroomId) params.set("classroomId", exam.classroomId);
                            router.push(`/dashboard/monitoring?${params}`);
                          }}
                        >
                          Buka Sesi →
                        </MotionButton>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="monitoring-unified-empty">Belum ada ujian terjadwal berikutnya.</p>
              )}
            </div>
          </div>
        </div>

        <div style={{ marginBottom: "14px" }}>
          <input
            className="staff-search"
            style={{ width: "100%", margin: 0 }}
            aria-label="Cari ujian monitoring"
            placeholder="Cari ujian, kelas, atau mata pelajaran"
            value={listQuery}
            onChange={(e) => setListQuery(e.target.value)}
          />
        </div>

        <HierarchyBreadcrumb grade={currentGrade?.name} classroom={selectedClassGroup?.className} onRoot={() => setSelectedGradeId(null)} onGrade={() => setSelectedClassroomId(null)} />
        <motion.div
          key={`${selectedGradeId || "root"}-${selectedClassroomId || "all"}`}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          style={{ display: "flex", flexDirection: "column", gap: "10px" }}
        >
          {groupsLoading && !groups.length ? (
            <div className="drilldown-grid">
              {[1, 2, 3].map((i) => (
                <div key={i} className="drilldown-card drilldown-theme-white" style={{ minHeight: "160px", opacity: 0.7 }}>
                  <ExamListSkeleton />
                </div>
              ))}
            </div>
          ) : !selectedGradeId ? (
            /* TAHAP 1: PILIHAN TINGKATAN (STYLE OVERVIEW CARDS) */
            <div>
              <div className="drilldown-grid">
                {gradeLevelStats.map((gl, index) => (
                  <HierarchyCard
                    key={gl.id}
                    index={index}
                    name={`Tingkat ${gl.name}`}
                    count={`${gl.activeExams} berlangsung · ${gl.draftExams} akan datang`}
                    detail={`${gl.totalClasses} kelas · ${gl.totalExams} total ujian`}
                    onClick={() => setSelectedGradeId(gl.id)}
                  />
                ))}
              </div>
              {gradeLevelStats.length === 0 && (
                <div className="staff-empty">
                  <h3>Belum ada tingkatan</h3>
                  <p>Tambahkan tingkatan terlebih dahulu di menu Kelas &amp; Mapel.</p>
                </div>
              )}
            </div>
          ) : !selectedClassGroup ? (
            /* TAHAP 2: PILIHAN KELAS DI TINGKAT TERPILIH */
            <div style={{ display: "flex", flexDirection: "column", gap: "14px", marginTop: "10px" }}>
              <div className="class-detail-banner">
                <div className="class-detail-info">
                  <h3>Pilihan Kelas · Tingkat {currentGrade?.name}</h3>
                  <p>
                    {classesInCurrentGrade.length} Kelas terdaftar · {currentGrade?.activeExams || 0} Ujian berlangsung · {currentGrade?.draftExams || 0} Ujian akan datang
                  </p>
                </div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  <MotionButton
                    className="staff-secondary"
                    onClick={() => setSelectedGradeId(null)}
                  >
                    ← Kembali ke Pilihan Tingkat
                  </MotionButton>
                </div>
              </div>

              <div className="class-box-grid">
                {classesInCurrentGrade.map((group) => {
                  const boxKey = group.classroomId || group.className;
                  const subjectNames = group.subjects.map((s) => s.subjectName).filter(Boolean);
                  const draftCount = group.subjects.flatMap((s) => s.exams).filter((e) => e.status === "draft").length;
                  return (
                    <motion.div
                      key={boxKey}
                      className="class-box-card"
                      role="button"
                      tabIndex={0}
                      whileHover={reduceMotion ? undefined : { y: -2 }}
                      whileTap={reduceMotion ? undefined : { scale: 0.985 }}
                      transition={motionTokens.softSpring}
                      onClick={() => setSelectedClassroomId(boxKey)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedClassroomId(boxKey);
                        }
                      }}
                    >
                      <div className="class-box-top">
                        <div>
                          <h3 className="class-box-name">{group.className}</h3>
                          <p style={{ fontSize: "11px", color: "var(--staff-muted)", margin: "2px 0 0" }}>
                            {subjectNames.length > 0 ? subjectNames.slice(0, 3).join(", ") : "Mata pelajaran"}
                          </p>
                        </div>
                        <span className="class-box-badge">Tingkat {currentGrade?.name}</span>
                      </div>

                      <div className="class-box-stats">
                        <div className="class-box-stat-item">
                          <span className="class-box-stat-label">Berlangsung</span>
                          <span className="class-box-stat-val">{group.activeExams} Ujian</span>
                        </div>
                        <div className="class-box-stat-item">
                          <span className="class-box-stat-label">Akan Datang</span>
                          <span className="class-box-stat-val">{draftCount} Ujian</span>
                        </div>
                      </div>

                      <div className="class-box-footer">
                        <span>Buka Monitoring Kelas</span>
                        <span>→</span>
                      </div>
                    </motion.div>
                  );
                })}
              </div>
              {classesInCurrentGrade.length === 0 && (
                <div className="staff-empty">
                  <h3>Belum ada kelas di Tingkat {currentGrade?.name}</h3>
                  <p>Tambahkan kelas untuk tingkat ini di menu Kelas &amp; Mapel.</p>
                </div>
              )}
            </div>
          ) : (
            /* TAHAP 3: DAFTAR UJIAN DI KELAS TERPILIH */
            <div style={{ display: "flex", flexDirection: "column", gap: "14px", marginTop: "10px" }}>
              <div className="class-detail-banner">
                <div className="class-detail-info">
                  <h3>Ujian Monitoring · {selectedClassGroup.className}</h3>
                  <p>
                    Tingkat {currentGrade?.name || selectedClassGroup.gradeLevelName || ""} · Pilih sesi ujian untuk membuka Live Proctoring.
                  </p>
                </div>
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  <MotionButton
                    className="staff-secondary"
                    onClick={() => setSelectedClassroomId(null)}
                  >
                    ← Kembali ke Pilihan Kelas
                  </MotionButton>
                </div>
              </div>

              {activeExamsInClass.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  <h4 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 4px", color: "var(--staff-ink)" }}>
                    Ujian Sedang Berlangsung ({activeExamsInClass.length})
                  </h4>
                  <div className="staff-list">
                    {activeExamsInClass.map((e) => (
                      <div className="staff-row staff-exam-row" key={e.id}>
                        <span>
                          <strong>{e.title}</strong>
                          <small>
                            {e.subjectName || "Mata pelajaran"} · {e._count?.students ?? 0} peserta · Kode: <code>{e.accessCode}</code>
                          </small>
                        </span>
                        <div className="staff-row-actions">
                          <span className="staff-status is-active" style={{ marginRight: "4px" }}>
                            Berlangsung
                          </span>
                          <MotionButton
                            className="staff-primary"
                            onClick={() => {
                              const params = new URLSearchParams({ exam: e.id });
                              if (selectedGradeId) params.set("gradeLevelId", selectedGradeId);
                              if (selectedClassroomId) params.set("classroomId", selectedClassroomId);
                              router.push(`/dashboard/monitoring?${params}`);
                            }}
                          >
                            Buka Monitoring →
                          </MotionButton>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {upcomingExamsInClass.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  <h4 style={{ fontSize: "13px", fontWeight: 700, margin: "0 0 4px", color: "var(--staff-ink)" }}>
                    Ujian yang Akan Datang ({upcomingExamsInClass.length})
                  </h4>
                  <div className="staff-list">
                    {upcomingExamsInClass.map((e) => (
                      <div className="staff-row staff-exam-row" key={e.id}>
                        <span>
                          <strong>{e.title}</strong>
                          <small>
                            {e.subjectName || "Mata pelajaran"} · {e.scheduledStartAt ? new Date(e.scheduledStartAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Jadwal fleksibel"} · Kode: <code>{e.accessCode}</code>
                          </small>
                        </span>
                        <div className="staff-row-actions">
                          <span className="staff-status" style={{ marginRight: "4px" }}>
                            Persiapan
                          </span>
                          <MotionButton
                            className="staff-secondary"
                            onClick={() => {
                              const params = new URLSearchParams({ exam: e.id });
                              if (selectedGradeId) params.set("gradeLevelId", selectedGradeId);
                              if (selectedClassroomId) params.set("classroomId", selectedClassroomId);
                              router.push(`/dashboard/monitoring?${params}`);
                            }}
                          >
                            Buka Sesi →
                          </MotionButton>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeExamsInClass.length === 0 && upcomingExamsInClass.length === 0 && (
                <div className="staff-empty">
                  <h3>Belum ada ujian di {selectedClassGroup.className}</h3>
                  <p>Belum ada ujian yang dijadwalkan atau sedang berlangsung untuk kelas ini.</p>
                </div>
              )}
            </div>
          )}
        </motion.div>
      </div>
    );
  }

  // ─── PROCTORING VIEW AKTIF SESUAI MOCKUP ────────────────────────────────────
  return (
    <div className="proctor-page">
      {/* Top Header Bar */}
      <div className="proctor-top-bar">
        <div className="proctor-title-wrap">
          <div className="proctor-title-row">
            <h1>Pengawasan</h1>
            <span className="proctor-live-badge">
              <span className="proctor-live-dot" /> Aktif
            </span>
          </div>
          <p className="proctor-subtitle">
            Pantau sesi ujian secara langsung.
          </p>
        </div>

        <div className="proctor-actions-bar">
          <button
            type="button"
            className="proctor-icon-circle-btn"
            title="Bantuan pengawasan"
            aria-label="Bantuan"
          >
            <Icon name="help" size={16} />
          </button>
          <button
            type="button"
            className="proctor-icon-circle-btn"
            title="Lihat peserta di lobi"
            aria-label="Notifikasi"
            onClick={() => {
              setStudentFilter("lobby");
              setStudentPage(1);
            }}
          >
            <Icon name="bell" size={16} />
            {waitingCount > 0 && <span className="proctor-notif-dot" />}
          </button>

          {snapshot?.exam.status === "active" ? (
            <button
              type="button"
              className="proctor-btn-end"
              title="Akhiri ujian"
              onClick={() => setGlobalAction("ended")}
            >
              <Icon name="stop" size={14} /> Akhiri
            </button>
          ) : (
            <button
              type="button"
              className="proctor-btn-end"
              style={{ background: "#169453" }}
              title="Mulai ujian"
              onClick={() => setGlobalAction("active")}
            >
              <Icon name="play" size={14} /> Mulai
            </button>
          )}
        </div>
      </div>

      <ErrorText error={!student && !globalAction ? error : ""} />

      {!snapshot || snapshot.exam.id !== id ? (
        <ProctoringSkeleton />
      ) : (
        <>
          {/* Exam Banner Card */}
          <section className="proctor-banner-card">
            <div className="proctor-banner-left">
              <div className="proctor-exam-icon-shell">
                <Icon name="mortarboard" size={26} />
              </div>
              <div className="proctor-exam-meta">
                <h2>{snapshot.exam.title}</h2>
                <p>
                  {snapshot.exam.className || "Semua Kelas"}
                  {snapshot.exam.subjectName ? ` | ${snapshot.exam.subjectName}` : ""}
                </p>
              </div>
            </div>

            <div
              className="proctor-banner-code"
              title="Klik untuk menyalin kode ujian"
              onClick={() => {
                void navigator.clipboard.writeText(snapshot.exam.accessCode).then(() => {
                  setCopiedCode(true);
                  setTimeout(() => setCopiedCode(false), 2000);
                });
              }}
            >
              <div className="proctor-code-icon">
                <Icon name="key" size={18} />
              </div>
              <div className="proctor-code-meta">
                <span>{copiedCode ? "Tersalin" : "Kode"}</span>
                <strong>{snapshot.exam.accessCode}</strong>
              </div>
            </div>
          </section>

          {/* 4 Stat Metrics Cards (Peserta, Selesai, Jam Ujian inline-editable, Sisa Waktu) */}
          <div className="proctor-metrics-grid">
            <div className="proctor-metric-card">
              <div className="proctor-metric-icon students">
                <Icon name="users" size={19} />
              </div>
              <div className="proctor-metric-info">
                <span>Peserta</span>
                <strong>{allStudentsCount}</strong>
              </div>
            </div>

            <div className="proctor-metric-card">
              <div className="proctor-metric-icon completed">
                <Icon name="check" size={19} />
              </div>
              <div className="proctor-metric-info">
                <span>Selesai</span>
                <strong>{completedCount}</strong>
              </div>
            </div>

            <div className="proctor-metric-card">
              <div className="proctor-metric-icon active">
                <Icon name="clock" size={18} />
              </div>
              <div className="proctor-metric-info" style={{ flex: 1, minWidth: 0 }}>
                <span>Jam Ujian · 24j</span>
                {snapshot.exam.status !== "ended" && snapshot.exam.status !== "archived" ? (
                  <div className={`proctor-time-inline-row ${isTimeDirty ? "is-editing" : ""}`}>
                    {snapshot.exam.status === "active" ? (
                      <span className="proctor-time-static" title="Jam mulai">{formatClockDot(displayStartIso)}</span>
                    ) : (
                      <ClockField
                        value={startClockText}
                        ariaLabel="Jam mulai"
                        disabled={timeSaving}
                        focusRef={startClockInputRef}
                        onChange={(val) => setDraftStartClock(val)}
                        onCommit={() => void saveInlineTime()}
                        onCancel={() => {
                          setDraftStartClock(null);
                          setDraftEndClock(null);
                          setError("");
                        }}
                      />
                    )}
                    <span className="proctor-time-sep">-</span>
                    <ClockField
                      value={endClockText}
                      ariaLabel="Jam selesai"
                      disabled={timeSaving}
                      focusRef={endClockInputRef}
                      onChange={(val) => setDraftEndClock(val)}
                      onCommit={() => void saveInlineTime()}
                      onCancel={() => {
                        setDraftStartClock(null);
                        setDraftEndClock(null);
                        setError("");
                      }}
                    />
                    {isTimeDirty ? (
                      <>
                        <button
                          type="button"
                          className="proctor-time-inline-save"
                          disabled={timeSaving}
                          title="Simpan jam"
                          aria-label="Simpan jam"
                          onClick={() => void saveInlineTime()}
                        >
                          <Icon name="check" size={12} />
                        </button>
                        <button
                          type="button"
                          className="proctor-time-inline-cancel"
                          disabled={timeSaving}
                          title="Batal"
                          aria-label="Batal"
                          onClick={() => {
                            setDraftStartClock(null);
                            setDraftEndClock(null);
                            setError("");
                          }}
                        >
                          <Icon name="close" size={12} />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="proctor-time-edit-icon"
                        disabled={timeSaving}
                        title="Ubah jam ujian"
                        aria-label="Ubah jam ujian"
                        onClick={() => {
                          const target = snapshot.exam.status === "active" ? endClockInputRef.current : startClockInputRef.current ?? endClockInputRef.current;
                          if (target) {
                            target.focus();
                            const len = target.value.length;
                            target.setSelectionRange(len, len);
                          }
                        }}
                      >
                        <Icon name="pencil" size={13} />
                      </button>
                    )}
                  </div>
                ) : (
                  <strong style={{ fontSize: 16 }}>
                    {formatClockDot(displayStartIso)} - {formatClockDot(displayEndIso)}
                  </strong>
                )}
              </div>
            </div>

            <div className="proctor-metric-card time-card">
              <div className="proctor-metric-icon time">
                <Icon name="clock" size={19} />
              </div>
              <div className="proctor-metric-info">
                <span>Sisa Waktu</span>
                <strong>{snapshot.exam.endTime ? time : "--:--:--"}</strong>
              </div>
            </div>
          </div>

          {/* Main Student Monitoring Section */}
          <div className="proctor-main-split">
            <div>
              <div className="proctor-filter-bar">
                <div className="proctor-filter-pills" role="tablist" aria-label="Filter peserta">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={studentFilter === "all"}
                    className={`proctor-filter-btn ${studentFilter === "all" ? "active" : ""}`}
                    onClick={() => {
                      setStudentFilter("all");
                      setStudentPage(1);
                    }}
                  >
                    Semua ({allStudentsCount})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={studentFilter === "in-progress"}
                    className={`proctor-filter-btn ${studentFilter === "in-progress" ? "active" : ""}`}
                    onClick={() => {
                      setStudentFilter("in-progress");
                      setStudentPage(1);
                    }}
                  >
                    Mengerjakan ({inProgressCount})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={studentFilter === "completed"}
                    className={`proctor-filter-btn ${studentFilter === "completed" ? "active" : ""}`}
                    onClick={() => {
                      setStudentFilter("completed");
                      setStudentPage(1);
                    }}
                  >
                    Selesai ({completedCount})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={studentFilter === "locked"}
                    className={`proctor-filter-btn ${studentFilter === "locked" ? "active" : ""}`}
                    onClick={() => {
                      setStudentFilter("locked");
                      setStudentPage(1);
                    }}
                  >
                    <Icon name="lock" size={11} /> Terkunci ({lockedCount})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={studentFilter === "lobby"}
                    className={`proctor-filter-btn lobby ${studentFilter === "lobby" ? "active" : ""}`}
                    onClick={() => {
                      setStudentFilter("lobby");
                      setStudentPage(1);
                    }}
                  >
                    <Icon name="users" size={11} /> Lobi ({waitingCount})
                  </button>
                </div>

                <div className="proctor-search-wrap">
                  <div className="proctor-search-box">
                    <Icon name="search" size={14} />
                    <input
                      placeholder="Cari siswa..."
                      aria-label="Cari peserta"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setStudentPage(1);
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="proctor-tune-btn"
                    title="Pengaturan filter"
                    aria-label="Pengaturan filter"
                  >
                    <Icon name="sliders" size={14} />
                  </button>
                </div>
              </div>

              {/* Student Cards Grid */}
              <div className="proctor-student-grid">
                {filteredStudents.map((s) => {
                  const initials = s.name
                    .split(/\s+/)
                    .slice(0, 2)
                    .map((x) => x[0])
                    .join("")
                    .toUpperCase();
                  const isOnline =
                    now > 0 &&
                    s.status !== "disconnected" &&
                    (presence[s.id] || (s.lastSeen && Date.parse(s.lastSeen))) &&
                    now + clockOffset - (presence[s.id] || Date.parse(s.lastSeen!)) <= 50000;

                  const isCompleted = s.status === "submitted";
                  const isLocked = s.isLocked;
                  const isWarning = !isLocked && !isCompleted && s.violationCount > 0;
                  const cardStateClass = isLocked
                    ? "is-locked"
                    : isCompleted
                    ? "is-completed"
                    : isWarning
                    ? "is-warning"
                    : "";

                  return (
                    <MotionButton
                      key={s.id}
                      className={`proctor-student-card ${cardStateClass}`}
                      onClick={() => void detail(s)}
                      aria-label={`${s.name} status ${s.status}`}
                    >
                      <div className="proctor-card-head">
                        <div className="proctor-card-user">
                          <span className="proctor-avatar-circle">{initials}</span>
                          <strong>{s.name}</strong>
                        </div>

                        {isLocked ? (
                          <span className="proctor-status-pill locked">
                            <Icon name="lock" size={9} /> Terkunci
                          </span>
                        ) : isCompleted ? (
                          <span className="proctor-status-pill completed">
                            <Icon name="check" size={9} /> Selesai
                          </span>
                        ) : isWarning ? (
                          <span className="proctor-status-pill warning">
                            <Icon name="alert" size={9} /> Peringatan
                          </span>
                        ) : s.status === "active" ? (
                          <span className="proctor-status-pill in-progress">
                            ● Aktif
                          </span>
                        ) : s.status === "waiting" ? (
                          <span className="proctor-status-pill waiting">
                            ● Menunggu
                          </span>
                        ) : (
                          <span className="proctor-status-pill">
                            {statusLabels[s.status] || s.status}
                          </span>
                        )}
                        {s.recoveryRequired && (
                          <span
                            className="proctor-status-pill locked"
                            style={{ background: "#fef3c7", color: "#92400e", borderColor: "#fde68a", marginLeft: 4 }}
                          >
                            Pemulihan
                          </span>
                        )}
                      </div>

                      <div className="proctor-card-metrics">
                        <span className="proctor-card-metric-item" title="Soal terisi">
                          <Icon name="file" size={13} /> {s.answeredCount} / {s.totalQuestions || 30}
                        </span>
                        <span
                          className={`proctor-card-metric-item ${s.violationCount > 0 ? "flagged-active" : ""}`}
                          title="Jumlah pelanggaran"
                        >
                          <Icon name="alert" size={13} /> {s.violationCount}
                        </span>
                      </div>

                      {isCompleted ? (
                        <div className="proctor-completed-box">
                          <span className="proctor-grade-badge">{s.score == null || (s.pendingManualCount ?? 0) > 0 ? "—" : getGrade(s.score)}</span>
                          <div className="proctor-completed-meta">
                            <div className="proctor-completed-score">
                              {(s.pendingManualCount ?? 0) > 0 ? "Sementara" : "Nilai"}: {s.score == null ? "—" : `${s.score}%`}
                              {s.earnedPoints != null && s.totalPoints != null && ` (${s.earnedPoints}/${s.totalPoints})`}
                            </div>
                            <div className="proctor-completed-sub">
                              {(s.pendingManualCount ?? 0) > 0
                                ? `${s.pendingManualCount} soal perlu koreksi`
                                : "Terkumpul"}
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div className="proctor-card-activity">
                          {s.violationCount > 0 ? (
                            <>
                              <span className="proctor-act-label violation">Pelanggaran</span>
                              {s.recentViolations && s.recentViolations.length > 0 ? (
                                s.recentViolations.map((ev, idx) => (
                                  <div key={`${ev.eventType}-${ev.timestamp}-${idx}`} className="proctor-act-row">
                                    <span className="proctor-act-item">
                                      <span className="proctor-act-dot red" />
                                      {violationLabels[ev.eventType] || ev.eventType.replaceAll("_", " ")}
                                    </span>
                                    <span className="proctor-act-time">
                                      {now > 0 ? formatViolationTime(ev.timestamp, now + clockOffset) : ""}
                                    </span>
                                  </div>
                                ))
                              ) : (
                                <div className="proctor-act-row">
                                  <span className="proctor-act-item">
                                    <span className="proctor-act-dot red" />
                                    {s.violationCount} pelanggaran
                                  </span>
                                </div>
                              )}
                            </>
                          ) : (
                            <>
                              <span className="proctor-act-label">Aktivitas</span>
                              <div className="proctor-act-row">
                                <span className="proctor-act-item">
                                  <span className="proctor-act-dot green" />
                                  {isOnline ? "Aktif" : "Diam"}
                                </span>
                                <span className="proctor-act-time">{s.status === "waiting" ? "Menunggu" : ""}</span>
                              </div>
                            </>
                          )}
                        </div>
                      )}

                      <div className="proctor-card-footer">
                        {s.status === "waiting" ? (
                          <>
                            <button
                              type="button"
                              className="proctor-btn-approve"
                              disabled={busy}
                              title="Terima peserta masuk ujian"
                              onClick={(e) => {
                                e.stopPropagation();
                                void runQuickAction(s, "accept");
                              }}
                            >
                              <Icon name="check" size={11} /> Terima
                            </button>
                            <button
                              type="button"
                              className="proctor-btn-reject"
                              disabled={busy}
                              title="Tolak permintaan peserta"
                              onClick={(e) => {
                                e.stopPropagation();
                                void runQuickAction(s, "reject", "Ditolak oleh pengawas");
                              }}
                            >
                              Tolak
                            </button>
                          </>
                        ) : isCompleted ? (
                          <>
                            <button
                              type="button"
                              className="proctor-btn-view-results"
                              title="Lihat hasil ujian peserta"
                              onClick={(e) => {
                                e.stopPropagation();
                                void detail(s);
                              }}
                            >
                              <Icon name="external" size={11} /> Hasil
                            </button>
                            <button
                              type="button"
                              className="proctor-btn-kick"
                              title="Keluarkan peserta dari ujian"
                              onClick={(e) => {
                                e.stopPropagation();
                                setStudent(s);
                                setAction("kick");
                              }}
                            >
                              <Icon name="kick" size={11} /> Keluarkan
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="proctor-btn-unlock"
                              disabled={!s.isLocked || busy}
                              title={s.isLocked ? "Buka kunci siswa" : "Siswa tidak terkunci"}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (s.isLocked) void runQuickAction(s, "unlock");
                              }}
                            >
                              <Icon name="unlock" size={11} /> Buka
                            </button>
                            <button
                              type="button"
                              className="proctor-btn-kick"
                              title="Keluarkan peserta dari ujian"
                              onClick={(e) => {
                                e.stopPropagation();
                                setStudent(s);
                                setAction("kick");
                              }}
                            >
                              <Icon name="kick" size={11} /> Keluarkan
                            </button>
                          </>
                        )}
                      </div>
                    </MotionButton>
                  );
                })}
              </div>

              {!filteredStudents.length && (
                <div className="staff-empty" style={{ marginTop: 20 }}>
                  <h3>
                    {query
                      ? "Peserta tidak ditemukan"
                      : studentFilter === "completed"
                      ? "Belum ada peserta selesai"
                      : studentFilter === "locked"
                      ? "Tidak ada peserta terkunci"
                      : studentFilter === "lobby"
                      ? "Tidak ada peserta di lobby"
                      : studentFilter === "in-progress"
                      ? "Belum ada peserta mengerjakan"
                      : "Belum ada peserta"}
                  </h3>
                  <p>
                    {query
                      ? "Coba kata pencarian lain."
                      : studentFilter === "locked"
                      ? "Peserta yang terkunci akan muncul di sini sampai kunci dibuka atau ujian selesai."
                      : studentFilter === "lobby"
                      ? "Peserta yang menunggu persetujuan pengawas akan muncul di sini."
                      : studentFilter === "completed"
                      ? "Peserta yang sudah mengumpulkan ujian akan muncul di sini."
                      : "Bagikan kode ujian agar peserta dapat bergabung."}
                  </p>
                </div>
              )}

              {studentPages > 1 && (
                <nav className="staff-pagination" aria-label="Halaman peserta" style={{ marginTop: 18 }}>
                  <span>
                    {studentTotal} peserta · halaman {studentPage} dari {studentPages}
                  </span>
                  <div>
                    <MotionButton
                      className="staff-secondary"
                      disabled={studentPage <= 1}
                      onClick={() => setStudentPage((v) => v - 1)}
                    >
                      Sebelumnya
                    </MotionButton>
                    <MotionButton
                      className="staff-secondary"
                      disabled={studentPage >= studentPages}
                      onClick={() => setStudentPage((v) => v + 1)}
                    >
                      Berikutnya
                    </MotionButton>
                  </div>
                </nav>
              )}
            </div>
          </div>
        </>
      )}

      {/* Modal Dialog Detail & Aksi Peserta (Drawer) */}
      <Dialog
        open={!!student}
        variant="drawer"
        title={student?.name || "Detail peserta"}
        onClose={() => {
          setStudent(null);
          setAction(null);
          setError("");
        }}
      >
        {student && (
          <div className="staff-form">
            <p>
              {student.nisn} · {student.answeredCount}/{student.totalQuestions || 30} soal terisi
            </p>
            <p>
              {student.violationCount} pelanggaran total · {student.violationCycleCount} dalam siklus ini
            </p>

            {action ? (
              <>
                <h3>{labels[action]} peserta?</h3>
                <p>
                  {action === "unlock"
                    ? "Hitungan siklus direset. Jawaban dan waktu akhir tetap sama."
                    : action === "kick"
                    ? "Sesi peserta akan dicabut."
                    : action === "reject"
                    ? "Peserta dapat mengajukan permintaan kembali."
                    : action === "accept"
                    ? "Peserta akan disetujui mengikuti ujian."
                    : "Pesan akan dikirim kepada peserta."}
                </p>
                {["reject", "kick", "warn"].includes(action) && (
                  <label>
                    {action === "warn" ? "Pesan" : "Alasan"}
                    <textarea
                      required={action === "warn"}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </label>
                )}
                <ErrorText error={error} />
                <div className="staff-dialog-actions">
                  <MotionButton className="staff-secondary" onClick={() => setAction(null)}>
                    Batal
                  </MotionButton>
                  <MotionButton
                    className="staff-primary"
                    disabled={busy || (action === "warn" && !reason.trim())}
                    onClick={() => void runAction()}
                  >
                    {busy ? "Memproses…" : labels[action]}
                  </MotionButton>
                </div>
              </>
            ) : (
              <>
                <div className="staff-action-wrap">
                  {now > 0 && student.takeoverRequestedAt && (!student.takeoverApprovedUntil || Date.parse(student.takeoverApprovedUntil) <= now) && now - Date.parse(student.browserHeartbeatAt || student.takeoverRequestedAt) >= 60_000 && (
                    <MotionButton disabled={takeoverBusy} onClick={() => void approveBrowserTransfer()}>
                      {takeoverBusy ? "Menyetujui…" : "Setujui pindah browser"}
                    </MotionButton>
                  )}
                  {student.status === "waiting" && (
                    <>
                      <MotionButton onClick={() => setAction("accept")}>Setujui</MotionButton>
                      <MotionButton onClick={() => setAction("reject")}>Tolak</MotionButton>
                    </>
                  )}
                  {student.isLocked && snapshot?.exam.status === "active" && (
                    <MotionButton onClick={() => setAction("unlock")}>Buka kunci</MotionButton>
                  )}
                  {["waiting", "accepted", "active", "disconnected"].includes(student.status) && (
                    <>
                      <MotionButton onClick={() => setAction("warn")}>Peringatkan</MotionButton>
                      <MotionButton onClick={() => setAction("kick")}>Keluarkan</MotionButton>
                    </>
                  )}
                </div>

                <h3>Riwayat</h3>
                {!history ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "8px 0" }}>
                    {[1, 2, 3].map((i) => (
                      <div key={i} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <SkeletonCircle size={18} />
                        <SkeletonText width="65%" height={12} />
                      </div>
                    ))}
                  </div>
                ) : !history.events.length &&
                  !history.warnings.length &&
                  !history.admissionHistory.length ? (
                  <p>Belum ada kejadian.</p>
                ) : (
                  <div className="staff-history">
                    {[
                      ...history.events.map((x) => ({
                        id: x.id,
                        text: violationLabels[x.eventType] || x.eventType.replaceAll("_", " "),
                        date: x.timestamp,
                      })),
                      ...history.warnings.map((x) => ({
                        id: x.id,
                        text: x.message,
                        date: x.sentAt,
                      })),
                      ...history.admissionHistory.map((x) => ({
                        id: x.id,
                        text: `${x.action}${x.reason ? `: ${x.reason}` : ""}`,
                        date: x.createdAt,
                      })),
                    ]
                      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
                      .map((x) => (
                        <p key={x.id}>
                          {x.text}
                          <small>{new Date(x.date).toLocaleString("id-ID")}</small>
                        </p>
                      ))}
                  </div>
                )}
                <ErrorText error={error} />
              </>
            )}
          </div>
        )}
      </Dialog>

      {/* Modal Dialog Ubah Status Ujian (Mulai / Akhiri Ujian) */}
      <Dialog
        open={!!globalAction}
        title={globalAction === "active" ? "Mulai ujian?" : "Akhiri ujian?"}
        onClose={() => setGlobalAction(null)}
      >
        <div className="staff-form">
          <p>
            {globalAction === "active"
              ? "Waktu ujian dimulai sekarang untuk seluruh peserta yang disetujui. Jadwal hanya menjadi pengingat."
              : "Ujian akan berakhir untuk semua peserta."}
          </p>
          <ErrorText error={error} />
          <div className="staff-dialog-actions">
            <MotionButton className="staff-secondary" onClick={() => setGlobalAction(null)}>
              Batal
            </MotionButton>
            <MotionButton
              className="staff-primary"
              disabled={busy}
              onClick={() => void changeStatus()}
            >
              {busy ? "Memproses…" : globalAction === "active" ? "Mulai ujian" : "Akhiri ujian"}
            </MotionButton>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
