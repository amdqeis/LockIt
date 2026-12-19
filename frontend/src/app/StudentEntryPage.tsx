"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { api, post, ApiError, type Waiting } from "@/lib/api";
import { History } from "@/components/History";
import { MotionButton } from "@/components/MotionButton";
import { AnimatePresence, LayoutGroup, motion, useAnimate, useReducedMotion, useScroll, useTransform } from "framer-motion";

type Step = "code" | "identity" | "confirmation" | "waiting";
type Validation = { exam: { id: string; title: string; durationMinutes: number; status: string }; student: { name: string; classroomName: string }; session: { state: "active_elsewhere" | "saved_elsewhere" | "available" } };
const stepNames = ["NISN", "Kode ujian", "Menunggu persetujuan"];

async function admissionPost<T>(path: string, body: unknown): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await post<T>(path, body);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429 || !["network", "capacity"].includes(error.details?.reason ?? "")) throw error;
      const delay = Math.max(1000, (error.details?.retryAfter ?? 1) * 1000) + Math.random() * 1000;
      if (Date.now() + delay >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export default function Home() {
  const router = useRouter();
  const [isRedirecting] = useState(() => {
    if (typeof document !== "undefined" && document.cookie.includes("hasTeacherSession=1")) {
      return true;
    }
    return false;
  });
  const [step, setStep] = useState<Step>("identity");
  const [compactCodeFrame, setCompactCodeFrame] = useState(false);
  const moveToStep = useCallback((next: Step) => {
    if (next !== "code") setCompactCodeFrame(false);
    setStep(next);
  }, []);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [classroomName, setClassroomName] = useState("");
  const [nisn, setNisn] = useState("");
  const [exam, setExam] = useState<Validation["exam"] | null>(null);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [error, setError] = useState("");
  const [waitingError, setWaitingError] = useState("");
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const [field, setField] = useState<"code" | "nisn" | null>(null);
  const [busy, setBusy] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [codeFieldScope, animateCode] = useAnimate();
  const reduceMotion = useReducedMotion();
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [transferPending, setTransferPending] = useState(false);
  const [sessionState, setSessionState] = useState<"active_elsewhere" | "saved_elsewhere" | "available">("available");
  const codeRef = useRef<HTMLInputElement>(null);
  const nisnRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const acknowledgementRef = useRef<HTMLInputElement>(null);
  const interacted = useRef(false);
  const heroRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (step !== "code") return;
    const timer = window.setTimeout(() => setCompactCodeFrame(true), reduceMotion ? 0 : 140);
    return () => window.clearTimeout(timer);
  }, [reduceMotion, step]);

  const { scrollYProgress: heroScrollProgress } = useScroll({
    target: heroRef,
    offset: ["start start", "end start"],
  });
  const entryScale = useTransform(heroScrollProgress, [0, 1], [1, 0.92]);
  const entryOpacity = useTransform(heroScrollProgress, [0, 0.85], [1, 0.25]);
  const entryY = useTransform(heroScrollProgress, [0, 1], [0, -28]);

  const scrollToHistory = useCallback(() => {
    const target = document.getElementById("riwayat-ujian");
    if (!target) return;
    target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }, [reduceMotion]);

  useEffect(() => {
    if (isRedirecting) {
      router.replace("/dashboard");
    }
  }, [isRedirecting, router]);

  const applyWaiting = useCallback((value: Waiting) => {
    const isExamInProgress = ["active", "disconnected"].includes(value.student.status) && value.exam.status === "active";
    if (isExamInProgress) {
      router.replace("/exam/session");
      return;
    }
    setWaiting(value);
    setWaitingError("");
    setSessionUnavailable(false);
    setCode(value.exam.accessCode);
    setName(value.student.name);
    setNisn(value.student.nisn);
    moveToStep("waiting");
  }, [moveToStep, router]);

  const restore = useCallback(async () => {
    const value = await api<Waiting>("/api/exam-session/waiting");
    applyWaiting(value);
  }, [applyWaiting]);

  useEffect(() => {
    let active = true;
    void api<Waiting | null>("/api/exam-session/waiting?initial=true").then(value => {
      if (!active || !value) return;
      const isExamInProgress = ["active", "disconnected"].includes(value.student.status) && value.exam.status === "active";
      if (isExamInProgress) {
        router.replace("/exam/session");
        return;
      }
      if (!interacted.current) {
        applyWaiting(value);
      }
    }).catch((err: unknown) => {
      if (active && err instanceof ApiError && err.status !== 401 && err.code !== "ALREADY_SUBMITTED") {
        setWaitingError(err.message);
      }
    });
    if (new URLSearchParams(window.location.search).has("selesai")) {
      Promise.resolve().then(() => {
        if (active) setNotice("Ujian telah dikumpulkan. Riwayat Anda tersedia di bawah.");
      });
    }
    return () => { active = false; };
  }, [applyWaiting, moveToStep, router]);

  useEffect(() => {
    if (step !== "waiting" || sessionUnavailable) return;
    let active = true;
    let refreshing = false;
    async function refresh() {
      if (refreshing) return;
      refreshing = true;
      try { const value = await api<Waiting>("/api/exam-session/waiting"); if (active) applyWaiting(value); }
      catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.code === "ALREADY_SUBMITTED") { moveToStep("identity"); setWaiting(null); setNotice("Ujian telah dikumpulkan. Riwayat Anda tersedia di bawah."); setRevision(value => value + 1); return; }
        if (err instanceof ApiError && err.status === 401) { setSessionUnavailable(true); setWaitingError(""); return; }
        setWaitingError(err instanceof Error ? err.message : "Status belum dapat diperbarui.");
      } finally { refreshing = false; }
    }
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => { timer = setTimeout(async () => { await refresh(); if (active) schedule(); }, 8000 + Math.random() * 4000); };
    schedule();
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => { active = false; clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [step, applyWaiting, moveToStep, sessionUnavailable]);

  useEffect(() => {
    if (!reduceMotion) return;
    const frame = requestAnimationFrame(() => {
      if (step === "identity") nisnRef.current?.focus();
      else if (step === "waiting" || step === "confirmation") headingRef.current?.focus();
      else if (interacted.current) codeRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [step, reduceMotion]);

  function fail(message: string, target: "code" | "nisn") {
    setError(message); setField(target);
    if (target === "code" && !reduceMotion && codeFieldScope.current) {
      void animateCode(codeFieldScope.current, { x: [0, -4, 4, -2, 0] }, { duration: 0.22 });
    }
    ({ code: codeRef, nisn: nisnRef })[target].current?.focus();
  }
  async function validate(event: FormEvent) {
    event.preventDefault(); setError(""); setField(null);
    if (!/^\d{6}$/.test(code)) { fail("Masukkan 6 angka dari pengawas.", "code"); return; }
    setBusy(true);
    try {
      const value = await admissionPost<Validation>("/api/join/validate", { code, nisn });
      if (value.session.state === "active_elsewhere") { fail("NISN ini sedang digunakan di browser lain. Lanjutkan dari browser tersebut.", "code"); return; }
      setName(value.student.name); setClassroomName(value.student.classroomName); setSessionState(value.session.state); setExam(value.exam); setTransferPending(false); setAcknowledged(false); moveToStep("confirmation");
    } catch (err) { fail(err instanceof Error ? err.message : "NISN dan kode belum dapat diperiksa.", "code"); }
    finally { setBusy(false); }
  }
  async function confirmIdentity(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(""); setField(null);
    if (!/^\d{10}$/.test(nisn)) { fail("NISN harus terdiri dari 10 angka.", "nisn"); return; }
    setBusy(true);
    try {
      await admissionPost("/api/join/check-nisn", { nisn });
      moveToStep("code");
    } catch (err) {
      const message = err instanceof Error ? err.message : "NISN belum dapat diperiksa. Coba lagi.";
      if (err instanceof ApiError && ["NISN_NOT_REGISTERED", "INVALID_NISN"].includes(err.code)) fail(message, "nisn");
      else setError(message);
    } finally { setBusy(false); }
  }
  async function join() {
    setError("");
    if (!acknowledged) { setError("Centang pernyataan berikut sebelum mengajukan masuk."); acknowledgementRef.current?.focus(); return; }
    setBusy(true);
    try { await admissionPost("/api/join", { accessCode: code, nisn }); await restore(); setRevision(value => value + 1); requestAnimationFrame(() => headingRef.current?.focus()); }
    catch (err) { if (err instanceof ApiError && err.code === "TRANSFER_APPROVAL_REQUIRED") setTransferPending(true); setError(err instanceof Error ? err.message : "Permintaan belum dapat dikirim."); }
    finally { setBusy(false); }
  }

  const current = step === "identity" ? 0 : step === "code" || step === "confirmation" ? 1 : 2;
  const ended = !!waiting && (["ended", "archived"].includes(waiting.exam.status) || !!waiting.exam.endTime && Date.parse(waiting.exam.endTime) <= Date.parse(waiting.exam.serverTime));
  const studentStatus = waiting?.student.status || "waiting";
  const title = sessionUnavailable ? "Sesi tidak tersedia" : ended ? "Ujian telah berakhir" : studentStatus === "rejected" ? "Permintaan belum disetujui" : studentStatus === "accepted" ? "Anda sudah disetujui" : studentStatus === "kicked" ? "Sesi telah dihentikan" : "Menunggu persetujuan";

  if (isRedirecting) {
    return <main className="page-shell" />;
  }

  return <main className="page-shell">
    <motion.div
      ref={heroRef}
      className="entry-hero"
      style={reduceMotion ? undefined : { opacity: entryOpacity, scale: entryScale, y: entryY }}
    >
      <motion.header className="site-header" initial={reduceMotion ? false : { opacity: 0.7, y: -6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reduceMotion ? 0 : 0.32, ease: [0.22, 1, 0.36, 1] }}><Image className="brand-logo" src="/eduquas-logo.png" width={264} height={62} alt="EduQuas" priority /></motion.header>
      <LayoutGroup><motion.section className="entry" aria-labelledby="entry-title" initial={reduceMotion ? false : { opacity: 0.75, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reduceMotion ? 0 : 0.32, delay: reduceMotion ? 0 : 0.06, ease: [0.22, 1, 0.36, 1] }}>
        <motion.ol className="steps" aria-label="Tahapan masuk ujian" initial={reduceMotion ? false : { opacity: 0.75 }} animate={{ opacity: 1 }} transition={{ duration: reduceMotion ? 0 : 0.32, delay: reduceMotion ? 0 : 0.1 }}>{stepNames.map((label, index) => <li key={label} className={index === current ? "current" : index < current ? "complete" : ""} aria-current={index === current ? "step" : undefined}>{index < stepNames.length - 1 && <span className="step-connector" aria-hidden="true"><motion.span initial={false} animate={{ scaleX: index < current ? 1 : 0 }} transition={{ duration: reduceMotion ? 0 : 0.22 }} /></span>}<span className="step-number">{index + 1}</span><span>{label}</span></li>)}</motion.ol>
        <motion.div layout className="entry-frame" data-plain={compactCodeFrame} transition={reduceMotion ? { duration: 0 } : { layout: { type: "spring", stiffness: 330, damping: 34, mass: 0.78 } }}>
        <motion.div aria-hidden="true" className="entry-card-surface" initial={false} animate={{ opacity: step === "code" ? 0 : 1, scale: step === "code" ? 0.7 : 1 }} transition={{ duration: reduceMotion ? 0 : 0.28, delay: reduceMotion || step !== "code" ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }} />
        <AnimatePresence mode="wait" initial={false}>
        <motion.div layout className="entry-body" key={step} initial={reduceMotion ? false : step === "code" ? { opacity: 1, scale: 0.85 } : { opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={reduceMotion ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, scale: 0.7, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } }} transition={{ opacity: { duration: reduceMotion ? 0 : 0.14 }, scale: { duration: reduceMotion ? 0 : 0.32, delay: reduceMotion || step !== "code" ? 0 : 0.22, ease: [0.22, 1, 0.36, 1] }, layout: reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 330, damping: 34, mass: 0.78 } }} onAnimationComplete={() => { if (document.activeElement !== document.body) return; if (step === "identity") nisnRef.current?.focus(); else if (step === "waiting" || step === "confirmation") headingRef.current?.focus(); else if (interacted.current) codeRef.current?.focus(); }}>
          {step === "code" && <><MotionButton className="back-button" type="button" onClick={() => { moveToStep("identity"); setError(""); requestAnimationFrame(() => nisnRef.current?.focus()); }}>← Kembali ke NISN</MotionButton><h1 id="entry-title">Masukkan kode ujian</h1><p className="lead">Masukkan kode angka yang diberikan oleh pengawas.</p>
            <form onSubmit={event => void validate(event)} noValidate><label className="field-label" htmlFor="exam-code">Kode ujian</label>
              <motion.div ref={codeFieldScope} className="code-field"><div className="code-slots" aria-hidden="true">{Array.from({ length: 6 }, (_, index) => <span key={index} data-cursor={index === code.length && code.length < 6 ? "true" : undefined}>{code[index] || ""}</span>)}</div><input ref={codeRef} id="exam-code" value={code} onChange={event => { interacted.current = true; setCode(event.target.value.replace(/\D/g, "").slice(0, 6)); setError(""); setField(null); }} maxLength={6} inputMode="numeric" autoComplete="off" aria-invalid={field === "code"} aria-describedby={field === "code" ? "code-hint form-error" : "code-hint"} /></motion.div>
              <p className="hint" id="code-hint">6 angka</p>{error && <p className="error" role="alert" id="form-error">{error}</p>}
              <MotionButton className="primary-button" type="submit" disabled={busy} aria-busy={busy}>{busy ? "Memeriksa kode…" : "Lanjutkan"}</MotionButton>
            </form></>}
          {step === "identity" && <><h1 id="entry-title">Masukkan NISN</h1><p className="lead">Masukkan NISN yang terdaftar di kelas.</p>
            <form onSubmit={event => void confirmIdentity(event)} noValidate className="identity-form"><label htmlFor="student-nisn">NISN</label><input ref={nisnRef} id="student-nisn" value={nisn} inputMode="numeric" maxLength={10} placeholder="10 digit NISN" readOnly={busy} onChange={event => { setNisn(event.target.value.replace(/\D/g, "").slice(0, 10)); setError(""); setField(null); }} aria-invalid={field === "nisn"} aria-describedby={field === "nisn" ? "identity-error" : undefined} />
              {error && <p className="error" id="identity-error" role="alert">{error}</p>}
              <MotionButton className="primary-button" type="submit" disabled={busy} aria-busy={busy}>{busy ? "Memeriksa NISN…" : "Lanjutkan"}</MotionButton>
            </form></>}
          {step === "confirmation" && <><MotionButton className="back-button" type="button" disabled={busy} onClick={() => { moveToStep("identity"); setError(""); }}>← Kembali ke NISN</MotionButton><h1 id="entry-title" ref={headingRef} tabIndex={-1}>Konfirmasi identitas</h1><p className="lead">{exam?.title}</p><div className="admission-information"><p>Nama: <strong>{name}</strong></p><p>Kelas: <strong>{classroomName}</strong></p><p>NISN: <strong>{nisn}</strong></p></div><p className="lead">Baca informasi ini sebelum mengirim permintaan kepada pengawas.</p>
            {sessionState === "saved_elsewhere" && <p role="status">Riwayat sesi tersimpan di browser lain, tetapi tidak ada heartbeat aktif. Untuk melanjutkan dari sini, minta persetujuan pengawas setelah 60 detik.</p>}
            <div className="admission-information"><p>Selama ujian, pelanggaran yang terdeteksi dapat dicatat dan diperiksa oleh pengawas sesuai pengaturan ujian. Sesi Anda dapat terkunci sementara jika terjadi pelanggaran.</p><p>Sesuai pengaturan ujian, kehilangan fokus, keluar dari layar penuh, perubahan IP, dan shortcut devtools dapat dicatat sebagai pelanggaran.</p><p>Shortcut screenshot tertentu dapat terdeteksi dan langsung mengunci sesi. Browser tidak dapat memastikan apakah tangkapan layar berhasil dibuat, dan tidak semua aktivitas dapat dideteksi.</p></div>
            <motion.label className="acknowledgement" animate={{ backgroundColor: acknowledged ? "#f3eff8" : "#ffffff", borderColor: acknowledged ? "#9b7ac8" : "#e9e9ec" }} transition={{ duration: reduceMotion ? 0 : 0.22 }}><input ref={acknowledgementRef} type="checkbox" checked={acknowledged} onChange={event => { setAcknowledged(event.target.checked); setError(""); }} aria-invalid={!!error && !acknowledged} aria-describedby={error && !acknowledged ? "confirmation-error" : undefined} /><span>Saya sudah membaca dan memahami informasi di atas.</span></motion.label>
            {error && <p className="error" id="confirmation-error" role="alert">{error}</p>}
            {transferPending && <p role="status">Browser sebelumnya tidak aktif. Tunggu pengawas menyetujui perpindahan, lalu periksa lagi.</p>}
            <MotionButton className="primary-button" type="button" disabled={busy} aria-busy={busy} onClick={() => void join()}>{busy ? "Mengirim permintaan…" : transferPending ? "Periksa persetujuan pengawas" : studentStatus === "rejected" ? "Ajukan ulang" : "Ajukan masuk"}</MotionButton>
          </>}
          {step === "waiting" && <><h1 id="entry-title" ref={headingRef} tabIndex={-1}>{title}</h1><p className="lead">{waiting?.exam.title}</p>{studentStatus === "waiting" && !ended && !sessionUnavailable && !waitingError && <div className="waiting-indicator" role="status"><motion.span className="waiting-spinner" aria-hidden="true" animate={reduceMotion ? { rotate: 0 } : { rotate: 360 }} transition={reduceMotion ? { duration: 0 } : { duration: 1, ease: "linear", repeat: Infinity }} /><span>Menunggu respons pengawas…</span></div>}<div className="waiting-details"><p><strong>{waiting?.student.name}</strong><span>NISN {waiting?.student.nisn}</span></p><p role="status">{sessionUnavailable ? "Sesi berakhir atau telah digantikan. Hubungi pengawas jika Anda memerlukan bantuan." : ended ? "Waktu ujian sudah berakhir." : studentStatus === "rejected" ? waiting?.student.latestAdmissionAction?.reason || "Anda dapat memperbaiki data dan mengajukan ulang." : studentStatus === "accepted" ? "Tunggu pengawas memulai ujian. Halaman akan berpindah otomatis." : studentStatus === "kicked" ? waiting?.student.kickReason || "Hubungi pengawas untuk informasi lebih lanjut." : "Permintaan Anda telah dikirim. Tunggu pengawas memeriksa identitas Anda."}</p></div>
            {waitingError && <p className="error" role="alert">{waitingError} Status akan diperiksa kembali.</p>}
            {studentStatus === "rejected" && !ended && !sessionUnavailable && <MotionButton className="primary-button" type="button" onClick={() => { moveToStep("identity"); setError(""); requestAnimationFrame(() => nisnRef.current?.focus()); }}>Ajukan ulang</MotionButton>}
            {(ended || studentStatus === "kicked" || sessionUnavailable) && <MotionButton className="secondary-button" type="button" onClick={() => { interacted.current = true; moveToStep("identity"); setNisn(""); setCode(""); setWaiting(null); setWaitingError(""); setSessionUnavailable(false); }}>Masukkan kode lain</MotionButton>}
          </>}
        </motion.div>
        </AnimatePresence></motion.div>
        {(step === "identity" || step === "code") && <div className="staff-entry-link"><Link className="entry-switch-link" href="/login">Masuk sebagai guru</Link></div>}
      </motion.section>
      {notice && <p className="notice" role="status">{notice}</p>}
      </LayoutGroup>
      <div className="scroll-cue-wrap">
        <button type="button" className="scroll-cue-button" onClick={scrollToHistory}>
          <span>Riwayat ujian</span>
          <span aria-hidden="true">↓</span>
        </button>
      </div>
    </motion.div>
    <History revision={revision} onResume={restore} />
  </main>;
}
