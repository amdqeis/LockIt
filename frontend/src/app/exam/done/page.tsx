"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { api, ApiError, post } from "@/lib/api";
import { MotionButton } from "@/components/MotionButton";
import { DoneResultSkeleton } from "@/components/skeletons";

type Result = { studentId: string; studentName: string; status: string; score: number | null; pendingManualCount?: number; canReview: boolean; gradingStatus?: "queued" | "processing" | "completed" | "failed"; exam: { title: string } };
type HistoryPage = { items: Result[]; nextCursor: string | null };

export default function ExamDonePage() {
  const reduceMotion = useReducedMotion();
  const [result, setResult] = useState<Result | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (poll = false) => {
    if (!poll) { setLoading(true); setError(""); }
    try {
      const studentId = new URLSearchParams(window.location.search).get("studentId");
      const receiptUrl = `/api/exam-session/receipt${studentId ? `?studentId=${encodeURIComponent(studentId)}` : ""}`;
      try {
        setResult(await api<Result>(receiptUrl));
        setError("");
        return;
      } catch (err) {
        if (poll || !(err instanceof ApiError) || ![401, 403, 404, 409].includes(err.status)) throw err;
      }
      await post("/api/student-history");
      let cursor: string | null = null;
      let found: Result | undefined;
      let pageCount = 0;
      do {
        const page: HistoryPage = await api(`/api/student-history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
        found = page.items.find(item => item.status === "submitted" && (!studentId || item.studentId === studentId));
        cursor = page.nextCursor;
        pageCount += 1;
      } while (!found && cursor && studentId && pageCount < 10);
      setResult(found || null);
    } catch (err) { if (!poll) setError(err instanceof Error ? err.message : "Hasil ujian belum dapat dimuat."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const timer = setTimeout(() => void load(), 0); return () => clearTimeout(timer); }, [load]);
  useEffect(() => {
    if (result?.gradingStatus !== "queued" && result?.gradingStatus !== "processing") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => { timer = setTimeout(async () => { await load(true); if (active) schedule(); }, 5000 + Math.random() * 3000); };
    schedule();
    return () => { active = false; clearTimeout(timer); };
  }, [load, result?.gradingStatus]);

  return <motion.main className="done-page" initial={reduceMotion ? false : { opacity: 0.75, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: reduceMotion ? 0 : 0.32 }}>
    <Image className="done-logo" src="/eduquas-logo.png" width={176} height={42} alt="EduQuas" priority />
    <section className="done-content" aria-labelledby="done-title">
      <div className="done-symbol" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12 4 4L19 6" /></svg></div>
      <h1 id="done-title">{loading ? "Memeriksa hasil ujian" : result ? "Ujian selesai" : "Hasil ujian belum tersedia"}</h1>
      {result && <p>Jawaban Anda sudah dikumpulkan. Terima kasih telah mengerjakan ujian.</p>}
      {loading ? <DoneResultSkeleton /> : error ? <p className="error" role="alert">{error} <MotionButton className="text-button" onClick={() => void load()}>Coba lagi</MotionButton></p> : result ? <div className="done-result"><h2>{result.exam.title}</h2><p>{result.studentName}</p>{(result.gradingStatus === "queued" || result.gradingStatus === "processing") && <p role="status">Nilai sedang diproses.</p>}{result.gradingStatus === "failed" && <p role="status">Nilai belum tersedia. Hubungi pengawas jika diperlukan.</p>}{result.score !== null && <p className="done-score"><span>Nilai Anda</span><strong>{result.score}</strong></p>}{!!result.pendingManualCount && <p>Sebagian jawaban masih menunggu penilaian guru.</p>}{result.canReview && <Link className="secondary-button" href={`/exam/review/${encodeURIComponent(result.studentId)}`}>Review jawaban</Link>}</div> : <p>Hasil belum tersedia di browser ini. Anda dapat memeriksa riwayat ujian.</p>}
      <Link className="primary-button done-home" href="/">Kembali ke halaman utama</Link>
    </section>
  </motion.main>;
}
