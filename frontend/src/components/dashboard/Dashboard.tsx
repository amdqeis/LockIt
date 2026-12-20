"use client";
import { MotionButton } from "@/components/MotionButton";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, LayoutGroup, animate, motion, useReducedMotion } from "framer-motion";
import { staffApi, staffSend } from "@/lib/staff-api";
import { motionTokens, pageVariants } from "@/lib/motion";
import { queryCache, useCachedQuery } from "@/lib/data-cache";
import { getPrefetchProps, scheduleIdlePrefetch } from "@/lib/prefetch";
import { ShellSkeleton, DashboardSkeleton } from "@/components/skeletons";
import type { Teacher } from "./types";
import { Exams } from "./Exams";
import { Banks } from "./Banks";
import { Monitoring } from "./Monitoring";
import { Results } from "./Results";
import { Teachers } from "./Teachers";
import { Students } from "./Students";
import { AcademicManagement } from "./AcademicManagement";
import { DashboardTools } from "./DashboardTools";

const menus = [
  { id: "overview", label: "Overview", path: "/dashboard", icon: "overview" },
  { id: "ujian", label: "Ujian", path: "/dashboard/ujian", icon: "exam" },
  { id: "bank-soal", label: "Bank Soal", path: "/dashboard/bank-soal", icon: "folder" },
  { id: "kelas-mapel", label: "Kelas & Mapel", path: "/dashboard/kelas-mapel", icon: "book" },
  { id: "monitoring", label: "Monitoring", path: "/dashboard/monitoring", icon: "monitor" },
  { id: "hasil", label: "Hasil", path: "/dashboard/hasil", icon: "results" },
  { id: "siswa", label: "Database Siswa", path: "/dashboard/siswa", icon: "mortarboard" },
  { id: "guru", label: "Manajemen Guru", path: "/dashboard/guru", icon: "users" },
];
const MotionLink = motion.create(Link);
export function Icon({ name, size = 19 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    overview: <><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></>,
    exam: <><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></>,
    folder: <path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>,
    monitor: <><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3M7 11h3l2-3 2 5 2-2h1"/></>,
    results: <><path d="M4 20h16M6 17v-5M12 17V6M18 17V9"/></>,
    users: <><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M17 14a5 5 0 0 1 4 5"/></>,
    menu: <path d="M4 6h16M4 12h16M4 18h16"/>,
    plus: <path d="M12 5v14M5 12h14"/>,
    arrow: <path d="M5 12h14m-5-5 5 5-5 5"/>,
    close: <path d="M6 6l12 12M18 6 6 18"/>,
    search: <><circle cx="11" cy="11" r="7"/><path d="m16 16 4 4"/></>,
    bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-2 7-2 9h16c0-2-2-2-2-9M10 20h4"/></>,
    trash: <><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></>,
    archive: <><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4"/></>,
    pencil: <><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></>,
    book: <><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></>,
    file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></>,
    clock: <><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></>,
    display: <><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></>,
    phone: <><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></>,
    mortarboard: <><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></>,
    key: <><path d="m21 2-2 2m-1.5 1.5L14 9l-2-2-5 5a4 4 0 1 0 6 6l5-5-2-2 3.5-3.5z"/><circle cx="7.5" cy="16.5" r="1.5"/></>,
    trophy: <><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.45 1-1 1H8v4h8v-4h-1c-.55 0-1-.45-1-1v-2.34M18 4H6v7a6 6 0 0 0 12 0V4z"/></>,
    flag: <><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7"/></>,
    stop: <><rect x="6" y="6" width="12" height="12" rx="2"/></>,
    play: <><polygon points="6 4 20 12 6 20 6 4"/></>,
    check: <><polyline points="20 6 9 17 4 12"/></>,
    chart: <><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></>,
    lock: <><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></>,
    unlock: <><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></>,
    kick: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></>,
    broadcast: <><path d="M4.93 4.93a10 10 0 0 1 14.14 0M7.76 7.76a6 6 0 0 1 8.48 0M10.6 10.6a2 2 0 0 1 2.8 0"/><circle cx="12" cy="12" r="1"/></>,
    alert: <><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></>,
    help: <><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></>,
    sliders: <><line x1="3" y1="6" x2="21" y2="6"/><line x1="16" y1="3" x2="16" y2="9"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="8" y1="9" x2="8" y2="15"/><line x1="3" y1="18" x2="21" y2="18"/><line x1="14" y1="15" x2="14" y2="21"/></>,
    "sliders-horizontal": <><line x1="3" y1="6" x2="21" y2="6"/><line x1="16" y1="3" x2="16" y2="9"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="8" y1="9" x2="8" y2="15"/><line x1="3" y1="18" x2="21" y2="18"/><line x1="14" y1="15" x2="14" y2="21"/></>,
    eye: <><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></>,
    database: <><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></>,
    external: <><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
export function ErrorText({ error }: { error: string }) { return error ? <p role="alert" className="staff-error">{error}</p> : null; }
export function message(err: unknown) { return err instanceof Error ? err.message : "Permintaan belum dapat diproses."; }
export function Dashboard() {
  const router = useRouter(); const pathname = usePathname(); const reduce = useReducedMotion();
  const section = pathname.split("/")[2] || "overview";
  const [teacher, setTeacher] = useState<Teacher | null>(null); const [authError, setAuthError] = useState("");
  const navRef = useRef<HTMLElement>(null); const menuRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState(""); const [navOpen, setNavOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const visible = menus.filter(m => !["guru", "siswa"].includes(m.id) || teacher?.role === "ADMIN");
  useEffect(() => { let live = true; staffApi<Teacher>("/api/auth/me").then(t => { if (live) setTeacher(t); }).catch(e => { if (!live) return; if (e.status === 401) router.replace("/login"); else setAuthError(message(e)); }); return () => { live = false; }; }, [router]);
  useEffect(() => {
    if (!navOpen) return;
    const nav = navRef.current; const trigger = menuRef.current; const focusable = () => Array.from(nav?.querySelectorAll<HTMLElement>("a[href], button:not([disabled])") || []);
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setNavOpen(false); return; }
      if (event.key !== "Tab") return;
      const items = focusable(); if (!items.length) return;
      if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && document.activeElement === items[items.length - 1]) { event.preventDefault(); items[0].focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); trigger?.focus(); };
  }, [navOpen]);
  async function logout() { try { queryCache.clear(); await staffSend("/api/auth/logout", "POST"); router.replace("/login"); } catch (e) { setError(message(e)); } }
  useEffect(() => {
    if (!teacher) return;
    return scheduleIdlePrefetch(["/dashboard/ujian", "/dashboard/bank-soal", "/dashboard/monitoring"], router);
  }, [teacher, router]);
  if (!teacher) return authError ? <main className="staff-loading"><p role="alert">{authError}</p><Link href="/login">Ke halaman masuk</Link></main> : <ShellSkeleton />;
  const current = menus.find(m => m.id === section) ?? menus[0];
  return <div className="staff-app">
    {navOpen && <MotionButton className="staff-backdrop" aria-label="Tutup navigasi" onClick={() => setNavOpen(false)} />}
    <aside ref={navRef} role={navOpen ? "dialog" : undefined} aria-modal={navOpen ? true : undefined} className={`staff-sidebar ${navOpen ? "is-open" : ""}`} aria-label="Navigasi dashboard">
      <div className="staff-brand"><Image src="/eduquas-logo.png" alt="EduQuas" width={126} height={32} /><MotionButton className="staff-mobile-close" aria-label="Tutup navigasi" onClick={() => setNavOpen(false)}><Icon name="close" /></MotionButton></div>
      <LayoutGroup id="dashboard-navigation">{[{ label: "RUANG KERJA", items: visible.filter(item => ["overview", "ujian", "bank-soal", "kelas-mapel"].includes(item.id)) }, { label: "PENGELOLAAN", items: visible.filter(item => ["monitoring", "hasil", "siswa", "guru"].includes(item.id)) }].map(group => <div key={group.label}><p className="staff-nav-label">{group.label}</p><nav aria-label={group.label}>{group.items.map(item => <MotionLink key={item.id} href={item.path} onClick={() => setNavOpen(false)} aria-current={section === item.id ? "page" : undefined} className={`staff-nav-link ${section === item.id ? "active" : ""}`} whileHover={reduce ? undefined : { x: 2 }} whileTap={reduce ? undefined : { scale: .98 }} transition={{ duration: reduce ? 0 : .14 }} {...getPrefetchProps(item.path, router)}>{section === item.id && <motion.span className="staff-nav-active" layoutId="dashboard-nav-active" transition={reduce ? { duration: 0 } : motionTokens.navSpring} />}<Icon name={item.icon} /><span>{item.label}</span></MotionLink>)}</nav></div>)}</LayoutGroup>
      <MotionButton className="staff-profile staff-profile-trigger" onClick={() => { setNavOpen(false); setProfileOpen(true); }}><span className="staff-avatar">{teacher.fullName.split(/\s+/).slice(0, 2).map(w => w[0]).join("").toUpperCase()}</span><span><strong>{teacher.fullName}</strong><small>{teacher.role === "ADMIN" ? "Administrator" : "Guru"}</small></span><span aria-hidden="true">⌄</span></MotionButton>
    </aside>
    <main className="staff-main">
      {process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_EXAM_PREVIEW === "1" && (
        <div className="exam-preview-banner">Data simulasi · Tampilan baca saja</div>
      )}<header className="staff-header"><div><MotionButton ref={menuRef} aria-expanded={navOpen} className="staff-menu" aria-label="Buka navigasi" onClick={() => setNavOpen(true)}><Icon name="menu" /></MotionButton><h1>{section === "overview" ? "Dashboard Guru" : current.label}</h1>{section !== "overview" && <p>Kelola kegiatan ujian Anda.</p>}</div><DashboardTools teacher={teacher} menus={visible} onTeacher={setTeacher} onLogout={() => void logout()} profileOpen={profileOpen} closeProfile={() => setProfileOpen(false)}/></header>
      <motion.div className="staff-content" key={section} initial={reduce ? false : pageVariants.initial} animate={pageVariants.animate} exit={reduce ? undefined : pageVariants.exit} transition={{ duration: reduce ? 0 : motionTokens.duration.normal, ease: motionTokens.ease }}>
        <ErrorText error={error} />{section === "overview" ? <Overview /> : section === "ujian" ? <Exams teacherRole={teacher.role} /> : section === "bank-soal" ? <Banks teacherId={teacher.id} /> : section === "kelas-mapel" ? <AcademicManagement teacherRole={teacher.role} /> : section === "monitoring" ? <Monitoring /> : section === "hasil" ? <Results /> : section === "siswa" ? (teacher.role === "ADMIN" ? <Students /> : <p>Bagian ini hanya tersedia untuk administrator.</p>) : section === "guru" ? (teacher.role === "ADMIN" ? <Teachers /> : <p>Bagian ini hanya tersedia untuk administrator.</p>) : null}
      </motion.div>
    </main>
  </div>;
}
type ScheduleGrade = { gradeLevel: { name: string } | null };

type OverviewExamItem = {
  classroom?: ScheduleGrade | null;
  subjectFolder?: ScheduleGrade | null;
  id: string;
  title: string;
  status: string;
  className: string | null;
  subjectName?: string | null;
  scheduledStartAt?: string | null;
  startTime?: string | null;
  accessCode?: string;
  questionCount?: number;
  _count: { questions: number; students?: number };
};

type OverviewData = {
  waiting: number;
  ungraded: number;
  activeCount: number;
  upcomingCount?: number;
  activeExams?: OverviewExamItem[];
  upcomingExams?: OverviewExamItem[];
  exams: OverviewExamItem[];
};
function AnimatedCount({ value, reduce }: { value: number | undefined; reduce: boolean | null }) {
  const [display, setDisplay] = useState<number>(value ?? 0);
  const prevRef = useRef<number>(value ?? 0);

  useEffect(() => {
    if (value === undefined) return;
    if (reduce) {
      prevRef.current = value;
      const frame = requestAnimationFrame(() => setDisplay(value));
      return () => cancelAnimationFrame(frame);
    }
    const controls = animate(prevRef.current, value, {
      duration: motionTokens.chart,
      ease: motionTokens.ease,
      onUpdate: (latest) => setDisplay(Math.round(latest)),
    });
    prevRef.current = value;
    return () => controls.stop();
  }, [value, reduce]);

  if (value === undefined) return <>—</>;
  return <>{reduce ? value : display}</>;
}

function formatExamTime(iso?: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

function formatScheduleBadge(iso?: string | null) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const scheduleFields = ["Tingkat", "Kelas", "Mata pelajaran"] as const;
type ScheduleField = typeof scheduleFields[number];
type ScheduleFilter = { field: ScheduleField; value: string };

function scheduleValue(exam: OverviewExamItem, field: ScheduleField) {
  if (field === "Tingkat") return exam.classroom?.gradeLevel?.name || exam.subjectFolder?.gradeLevel?.name || "Tanpa tingkat";
  if (field === "Kelas") return exam.className || "Semua kelas";
  return exam.subjectName || "Tanpa mata pelajaran";
}

const schedulePageSize = 5;

function OverviewSchedule({ active, drafts }: { active: OverviewExamItem[]; drafts: OverviewExamItem[] }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);

  const [filters, setFilters] = useState<ScheduleFilter[]>([]);
  const [limit, setLimit] = useState(schedulePageSize);
  const listRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);

  const exams = [...active, ...drafts];
  const visible = exams.filter(exam => scheduleFields.every(field => {
    const selected = filters.filter(filter => filter.field === field);
    return !selected.length || selected.some(filter => filter.value === scheduleValue(exam, field));
  }));
  const entries = visible.slice(0, limit);
  const hasMore = entries.length < visible.length;
  function resetList() {
    setLimit(schedulePageSize);
    listRef.current?.scrollTo(0, 0);
  }
  function loadMore() {
    const list = listRef.current;
    if (!list || !hasMore) return;
    const start = list.scrollHeight;
    setLimit(limit + schedulePageSize);
    requestAnimationFrame(() => {
      if (list !== listRef.current) return;
      const added = Array.from(list.querySelectorAll(".schedule-entry")).slice(entries.length);
      if (!added.length) return;
      if (!reduceMotion) {
        added.forEach((row, index) => row.animate(
          [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration: 260, delay: index * 45, easing: "ease-out", fill: "backwards" }
        ));
      }
      list.scrollTo({ top: start - 54, behavior: reduceMotion ? "instant" : "smooth" });
    });
  }
  function toggle(field: ScheduleField, value: string) {
    resetList();
    setFilters(current => {
      const rest = current.filter(filter => filter.field !== field || filter.value !== value);
      return rest.length === current.length ? [...current, { field, value }] : rest;
    });
  }
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const groups = new Map<string, { exam: OverviewExamItem; timing: string; stamp: string; overdue: boolean }[]>();
  for (const exam of entries) {
    const running = exam.status === "active";
    const date = new Date((running ? exam.startTime : exam.scheduledStartAt) || "");
    const valid = Number.isFinite(date.getTime());
    const time = valid ? date.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) : "";
    let label = "Belum terjadwal";
    let timing = "";
    const overdue = !running && date.getTime() < now;
    if (running) {
      label = "Berlangsung";
      timing = time ? "Mulai " + time : "";
    } else if (overdue) {
      label = "Terlambat";
      const minutes = Math.floor((now - date.getTime()) / 60000);
      const day = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
      const days = (day(today) - day(date)) / 86400000;
      timing = "Lewat " + (days ? days + " hari"
        : minutes >= 60 ? Math.floor(minutes / 60) + " jam" : minutes ? minutes + " menit" : "<1 menit");
    } else if (valid) {
      label = date.toDateString() === today.toDateString() ? "Hari ini"
        : date.toDateString() === tomorrow.toDateString() ? "Besok"
        : date.toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" });
      timing = "Pukul " + time;
    }
    const rows = groups.get(label) ?? [];
    const dayLabel = valid ? date.toLocaleDateString("id-ID", { weekday: "long", day: "numeric", month: "short" }) : "";
    const stamp = overdue ? dayLabel + " · " + time : dayLabel;
    rows.push({ exam, timing, stamp, overdue });
    groups.set(label, rows);
  }

  if (!exams.length) {
    return (
      <div className="schedule-empty">
        <span className="schedule-empty-icon" aria-hidden="true">
          <Icon name="exam" size={20} />
        </span>
        <strong>Belum ada ujian</strong>
        <Link href="/dashboard/ujian?create=true" className="staff-primary schedule-empty-action">
          <Icon name="plus" size={15} /> Buat ujian
        </Link>
      </div>
    );
  }
  return <>
    <div className="schedule-tools">
      {filters.map(({ field, value }) => (
        <button key={JSON.stringify([field, value])} type="button" aria-label={`Hapus ${field} ${value}`} onClick={() => toggle(field, value)}>
          <span>{field}</span> {value} <Icon name="close" size={13} />
        </button>
      ))}
      <details ref={menu} onKeyDown={event => {
        if (event.key === "Escape") {
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}>
        <summary><Icon name="plus" size={14} />Tambah filter</summary>
        <div className="schedule-options">
          {scheduleFields.map(field => (
            <div role="group" aria-label={field} key={field}>
              <span>{field}</span>
              {Array.from(new Set(exams.map(exam => scheduleValue(exam, field))))
                .sort((a, b) => a.localeCompare(b, "id", { numeric: true }))
                .map(value => (
                  <button type="button" key={value} onClick={() => {
                    toggle(field, value);
                    if (menu.current) {
                      menu.current.open = false;
                      menu.current.querySelector("summary")?.focus({ preventScroll: true });
                    }
                  }}
                    aria-pressed={filters.some(filter => filter.field === field && filter.value === value)}>
                    {value}<Icon name="check" size={14} />
                  </button>
                ))}
            </div>
          ))}
        </div>
      </details>
      {!!filters.length && <button type="button" className="schedule-clear" onClick={() => { resetList(); setFilters([]); }}>Hapus semua</button>}
      <small aria-live="polite">{visible.length} dari {exams.length} ujian</small>
    </div>
    <div ref={listRef} className={visible.length > schedulePageSize ? "schedule-scroll is-paged" : "schedule-scroll"} role="region" aria-label="Daftar jadwal ujian" tabIndex={0}>
      {groups.size ? Array.from(groups, ([label, rows]) => (
        <section key={label} aria-label={label}>
          <h3>{label}</h3>
          {rows.map(({ exam, timing, stamp, overdue }) => (
            <div className="schedule-entry" key={exam.id}>
              <div className="schedule-name">
                <strong>{exam.title}</strong>
                <small>{[exam.className || "Semua kelas", exam.subjectName].filter(Boolean).join(" · ")}</small>
              </div>
              <span className="schedule-time">
                {stamp && <small>{stamp}</small>}
                <span className={overdue ? "schedule-late" : ""}>{timing}</span>
              </span>
              <Link href={`/dashboard/monitoring?exam=${encodeURIComponent(exam.id)}`} aria-label={`Pantau ${exam.title}`}>
                <Icon name="monitor" size={16} /><span>Pantau</span>
              </Link>
            </div>
          ))}
        </section>
      )) : <p className="overview-feed-empty">{filters.length ? "Tidak ada ujian yang cocok." : "Belum ada ujian."}</p>}
      {visible.length > schedulePageSize && (
        <button type="button" className="schedule-more" onClick={hasMore ? loadMore : resetList}>
          {hasMore ? "Muat lebih banyak" : "Tampilkan lebih sedikit"}
        </button>
      )}
    </div>
  </>;
}

function Overview() {
  const router = useRouter();
  const reduce = useReducedMotion();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { data: actions, loading, isRefetching, error: summaryError } = useCachedQuery<OverviewData>(
    "/api/dashboard/overview",
    () => staffApi<OverviewData>("/api/dashboard/overview"),
    { ttlMs: 30000 }
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const cardAppear = (delay: number) =>
    reduce
      ? {}
      : {
          initial: { opacity: 0, y: 16, scale: 0.982 },
          animate: { opacity: 1, y: 0, scale: 1 },
          transition: {
            type: "spring" as const,
            stiffness: 310,
            damping: 28,
            mass: 0.85,
            delay,
          },
        };

  const drafts = actions?.upcomingExams?.length
    ? actions.upcomingExams
    : actions?.exams.filter((exam) => exam.status === "draft") || [];
  const activeList = actions?.activeExams?.length
    ? actions.activeExams
    : actions?.exams.filter((exam) => exam.status === "active") || [];
  const activeCount = actions?.activeCount ?? activeList.length;

  function copyAccessCode(event: React.MouseEvent, examId: string, code: string) {
    event.preventDefault();
    event.stopPropagation();
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopiedId(examId);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      setCopiedId((current) => (current === examId ? null : current));
    }, 1600);
  }

  if (loading && !actions) return <DashboardSkeleton />;

  const nextScheduled = drafts.find((exam) => exam.scheduledStartAt);

  return (
    <section className="overview-example" aria-labelledby="overview-title">
      {isRefetching && (
        <div className="staff-update-indicator" role="status">
          <span className="staff-update-dot" />
          <span>Memperbarui data</span>
        </div>
      )}

      <motion.div
        className="overview-example-heading"
        initial={reduce ? false : { opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.28, ease: motionTokens.ease }}
      >
        <h2 id="overview-title">Ringkasan ujian</h2>
        <MotionLink
          href="/dashboard/ujian?create=true"
          className="staff-primary overview-create-cta"
          whileHover={reduce ? undefined : { y: -2, scale: 1.015 }}
          whileTap={reduce ? undefined : { scale: 0.965 }}
          transition={motionTokens.press}
          {...getPrefetchProps("/dashboard/ujian", router)}
        >
          <Icon name="plus" size={15} /> Buat ujian
        </MotionLink>
      </motion.div>

      {summaryError && (
        <p className="staff-error" role="alert">
          Ringkasan belum dapat dimuat: {summaryError}
        </p>
      )}

      <div className="overview-bento-top">
        <motion.div className="overview-card overview-hero" {...cardAppear(0.04)}>
          <div className="overview-hero-top">
            <span className="overview-hero-kicker">Sedang berlangsung</span>
            <span className="overview-hero-pill">
              {activeCount > 0 && <span className="overview-live-dot" aria-hidden="true" />}
              {activeCount} ujian aktif
            </span>
          </div>

          {activeList.length > 0 ? (
            <div className="overview-hero-live-list">
              {activeList.map((exam, index) => {
                const startedAt = formatExamTime(exam.startTime);
                const metaParts = [
                  exam.className || "Semua Kelas",
                  exam.subjectName,
                  startedAt ? `Mulai ${startedAt}` : null,
                  `${exam._count?.students ?? 0} peserta`,
                ].filter(Boolean);
                const isCopied = copiedId === exam.id;

                return (
                  <motion.div
                    key={exam.id}
                    initial={reduce ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={
                      reduce
                        ? { duration: 0 }
                        : { duration: 0.24, delay: 0.1 + Math.min(index, 5) * 0.045, ease: motionTokens.ease }
                    }
                  >
                    <MotionLink
                      href={`/dashboard/monitoring?exam=${encodeURIComponent(exam.id)}`}
                      className="overview-hero-live-row"
                      title={exam.title}
                      whileHover={reduce ? undefined : { x: 3 }}
                      whileTap={reduce ? undefined : { scale: 0.992 }}
                      transition={motionTokens.spring}
                      {...getPrefetchProps("/dashboard/monitoring", router)}
                    >
                      <div className="overview-hero-item-main">
                        <span className="overview-hero-item-title">{exam.title}</span>
                        <span className="overview-hero-item-sub">{metaParts.join(" · ")}</span>
                      </div>

                      {exam.accessCode ? (
                        <button
                          type="button"
                          className={`overview-code-pill${isCopied ? " is-copied" : ""}`}
                          onClick={(event) => copyAccessCode(event, exam.id, exam.accessCode!)}
                          aria-label={`Salin kode ujian ${exam.accessCode}`}
                          title="Klik untuk menyalin kode ujian"
                        >
                          <AnimatePresence mode="wait" initial={false}>
                            {isCopied ? (
                              <motion.span
                                key="copied"
                                className="overview-code-value"
                                initial={reduce ? false : { opacity: 0, y: 4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4 }}
                                transition={{ duration: reduce ? 0 : 0.14 }}
                              >
                                Tersalin ✓
                              </motion.span>
                            ) : (
                              <motion.span
                                key="code"
                                className="overview-code-inner"
                                initial={reduce ? false : { opacity: 0, y: -4 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={reduce ? { opacity: 0 } : { opacity: 0, y: 4 }}
                                transition={{ duration: reduce ? 0 : 0.14 }}
                              >
                                <small>Kode</small>
                                <strong className="overview-code-value">{exam.accessCode}</strong>
                              </motion.span>
                            )}
                          </AnimatePresence>
                        </button>
                      ) : (
                        <Icon name="arrow" size={14} />
                      )}
                    </MotionLink>
                  </motion.div>
                );
              })}
            </div>
          ) : (
            <div className="overview-hero-empty-wrap">
              <p className="overview-hero-empty">Tidak ada ujian yang sedang berlangsung.</p>
              {nextScheduled && (
                <p className="overview-hero-next-hint">
                  Jadwal terdekat: <strong>{nextScheduled.title}</strong> ({formatScheduleBadge(nextScheduled.scheduledStartAt)})
                </p>
              )}
            </div>
          )}

          <div className="overview-hero-content">
            <MotionLink
              href="/dashboard/monitoring"
              className="overview-light-link"
              whileHover={reduce ? undefined : { y: -1.5, scale: 1.02 }}
              whileTap={reduce ? undefined : { scale: 0.965 }}
              transition={motionTokens.press}
              {...getPrefetchProps("/dashboard/monitoring", router)}
            >
              <span>Buka panel monitoring</span>
              <Icon name="arrow" size={14} />
            </MotionLink>
          </div>
        </motion.div>

        <div className="overview-action-stack">
          <MotionLink
            href="/dashboard/monitoring"
            className="overview-card overview-metric overview-blue overview-metric-link"
            {...cardAppear(0.085)}
            whileHover={reduce ? undefined : { y: -3, scale: 1.01 }}
            whileTap={reduce ? undefined : { scale: 0.985 }}
            {...getPrefetchProps("/dashboard/monitoring", router)}
          >
            <div className="overview-metric-head">
              <span>
                <Icon name="users" size={15} /> Permintaan peserta
              </span>
              <span className="overview-metric-arrow" aria-hidden="true">
                <Icon name="arrow" size={15} />
              </span>
            </div>
            <div>
              <strong>
                <AnimatedCount value={actions?.waiting} reduce={reduce} />
              </strong>
              <small>menunggu persetujuan di ruang tunggu</small>
            </div>
          </MotionLink>

          <MotionLink
            href="/dashboard/hasil"
            className="overview-card overview-metric overview-coral overview-metric-link"
            {...cardAppear(0.13)}
            whileHover={reduce ? undefined : { y: -3, scale: 1.01 }}
            whileTap={reduce ? undefined : { scale: 0.985 }}
            {...getPrefetchProps("/dashboard/hasil", router)}
          >
            <div className="overview-metric-head">
              <span>
                <Icon name="results" size={15} /> Menunggu penilaian
              </span>
              <span className="overview-metric-arrow" aria-hidden="true">
                <Icon name="arrow" size={15} />
              </span>
            </div>
            <div>
              <strong>
                <AnimatedCount value={actions?.ungraded} reduce={reduce} />
              </strong>
              <small>jawaban isian singkat belum dinilai</small>
            </div>
          </MotionLink>
        </div>
      </div>

      <div className="overview-bento-bottom">
        <motion.div className="overview-card overview-schedule" {...cardAppear(0.175)}>
          {actions && <OverviewSchedule active={activeList} drafts={drafts} />}
        </motion.div>

        <motion.div
          className="overview-card overview-action"
          {...cardAppear(0.22)}
          whileHover={reduce ? undefined : { y: -2 }}
        >
          <div className="overview-action-body">
            <span>Bank Soal</span>
            <h3>Siapkan paket soal untuk ujian berikutnya.</h3>
            <p>Kelola soal pilihan ganda, isian singkat, dan mata pelajaran di satu tempat.</p>
          </div>
          <MotionLink
            href="/dashboard/bank-soal"
            className="overview-light-link"
            whileHover={reduce ? undefined : { y: -1.5, scale: 1.02 }}
            whileTap={reduce ? undefined : { scale: 0.965 }}
            transition={motionTokens.press}
            {...getPrefetchProps("/dashboard/bank-soal", router)}
          >
            <span>Buka bank soal</span>
            <Icon name="arrow" size={14} />
          </MotionLink>
        </motion.div>
      </div>
    </section>
  );
}
