"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AnimatePresence,
  motion,
  useReducedMotion,
  useScroll,
  useSpring,
  useTransform,
} from "framer-motion";
import { MotionButton } from "@/components/MotionButton";
import { api, post } from "@/lib/api";
import { HistorySkeleton } from "@/components/skeletons";

type ExamType = "Quiz" | "UTS" | "UAS";

type Entry = {
  studentId: string;
  studentName: string;
  status: string;
  joinedAt: string;
  submittedAt: string | null;
  score: number | null;
  pendingManualCount?: number;
  canReview: boolean;
  canResume: boolean;
  isLocked: boolean;
  exam: {
    title: string;
    status: string;
    className: string | null;
    subjectName?: string | null;
    examType?: string | null;
  };
};

type HistoryPage = { items: Entry[]; nextCursor: string | null };

const EXAM_TYPES: ExamType[] = ["Quiz", "UTS", "UAS"];

function normalizeExamType(raw?: string | null, title?: string): ExamType {
  const value = `${raw || ""} ${title || ""}`.toLowerCase();
  if (value.includes("uts") || value.includes("tengah semester")) return "UTS";
  if (value.includes("uas") || value.includes("akhir semester")) return "UAS";
  return "Quiz";
}

function getSubjectLabel(entry: Entry): string {
  const name = entry.exam.subjectName?.trim();
  return name && name.length > 0 ? name : "Umum";
}

export function History({ revision }: { onResume?: () => Promise<void>; revision: number }) {
  const reduceMotion = useReducedMotion();
  const sectionRef = useRef<HTMLElement>(null);

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start end", "start 0.12"],
  });
  const smoothProgress = useSpring(scrollYProgress, {
    stiffness: 135,
    damping: 24,
    mass: 0.8,
  });

  const cardY = useTransform(smoothProgress, [0, 1], [110, 0]);
  const cardScale = useTransform(smoothProgress, [0, 1], [0.84, 1]);
  const cardOpacity = useTransform(smoothProgress, [0, 0.45, 1], [0.18, 0.8, 1]);
  const cardRadius = useTransform(smoothProgress, [0, 1], [32, 16]);

  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeType, setActiveType] = useState<ExamType>("Quiz");
  const [selectedSubject, setSelectedSubject] = useState<string | null>(null);

  async function load(next?: string) {
    setLoading(true);
    setError("");
    try {
      if (!next) await post("/api/student-history");
      const page = await api<HistoryPage>(
        `/api/student-history${next ? `?cursor=${encodeURIComponent(next)}` : ""}`
      );
      setItems((current) => (next ? [...current, ...page.items] : page.items));
      setCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Riwayat tidak dapat dimuat.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(timer);
  }, [revision]);

  const completedItems = useMemo(
    () => items.filter((entry) => entry.status === "submitted" || entry.submittedAt !== null),
    [items]
  );

  const itemsForType = useMemo(
    () =>
      completedItems.filter(
        (entry) => normalizeExamType(entry.exam.examType, entry.exam.title) === activeType
      ),
    [completedItems, activeType]
  );

  const subjects = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of itemsForType) {
      const label = getSubjectLabel(entry);
      if (!seen.has(label)) {
        seen.add(label);
        list.push(label);
      }
    }
    return list;
  }, [itemsForType]);

  const activeSubject =
    selectedSubject && subjects.includes(selectedSubject) ? selectedSubject : (subjects[0] ?? null);

  const visibleExams = useMemo(
    () =>
      activeSubject
        ? itemsForType.filter((entry) => getSubjectLabel(entry) === activeSubject)
        : [],
    [itemsForType, activeSubject]
  );

  return (
    <section ref={sectionRef} id="riwayat-ujian" className="history" aria-labelledby="history-title">
      <motion.div
        className="history-box"
        style={
          reduceMotion
            ? undefined
            : {
                y: cardY,
                scale: cardScale,
                opacity: cardOpacity,
                borderRadius: cardRadius,
                transformOrigin: "center top",
              }
        }
      >
        <div className="history-box-header">
          <h2 id="history-title">Riwayat ujian</h2>
        </div>

        <div className="history-type-tabs" role="tablist" aria-label="Kategori ujian">
          {EXAM_TYPES.map((type) => {
            const isActive = activeType === type;
            return (
              <button
                key={type}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`history-type-tab${isActive ? " active" : ""}`}
                onClick={() => {
                  setActiveType(type);
                  setSelectedSubject(null);
                }}
              >
                <span>{type}</span>
                {isActive && (
                  <motion.span
                    layoutId={reduceMotion ? undefined : "history-type-indicator"}
                    className="history-type-indicator"
                    transition={{ type: "spring", stiffness: 380, damping: 32 }}
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="history-split">
          <aside className="history-subjects" aria-label="Daftar mata kuliah">
            {loading && !items.length ? (
              <p className="history-muted">Memuat…</p>
            ) : subjects.length === 0 ? (
              <p className="history-muted">Belum ada mata kuliah.</p>
            ) : (
              <ul className="history-subject-list">
                {subjects.map((subject) => {
                  const isSelected = subject === activeSubject;
                  return (
                    <li key={subject}>
                      <button
                        type="button"
                        className={`history-subject-button${isSelected ? " selected" : ""}`}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => setSelectedSubject(subject)}
                      >
                        <span className="history-subject-label">
                          {subject}
                          {isSelected && (
                            <motion.span
                              layoutId={reduceMotion ? undefined : "history-subject-underline"}
                              className="history-subject-underline"
                              transition={{ type: "spring", stiffness: 360, damping: 30 }}
                            />
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          <div className="history-divider" aria-hidden="true" />

          <div className="history-results" role="tabpanel">
            {error && (
              <div className="history-state">
                <p className="error" role="alert">
                  {error}{" "}
                  <MotionButton className="text-button" type="button" onClick={() => void load()}>
                    Coba lagi
                  </MotionButton>
                </p>
              </div>
            )}

            {!items.length && loading ? (
              <div className="history-state">
                <HistorySkeleton rows={3} />
              </div>
            ) : visibleExams.length === 0 && !error ? (
              <div className="history-empty-state">
                <p className="history-empty-title">Belum ada riwayat {activeType}</p>
                <p className="history-muted">
                  Ujian yang sudah selesai dikerjakan akan muncul di sini.
                </p>
              </div>
            ) : (
              <AnimatePresence mode="wait" initial={false}>
                <motion.ul
                  key={`${activeType}-${activeSubject ?? "none"}`}
                  className="history-list"
                  initial={reduceMotion ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0 }}
                  transition={{ duration: reduceMotion ? 0 : 0.14 }}
                >
                  {visibleExams.map((entry, index) => (
                    <motion.li
                      key={entry.studentId}
                      initial={reduceMotion ? false : { opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        duration: reduceMotion ? 0 : 0.24,
                        delay: reduceMotion ? 0 : Math.min(index, 6) * 0.045,
                        ease: [0.22, 1, 0.36, 1],
                      }}
                    >
                      <div className="history-main">
                        <strong>{entry.exam.title}</strong>
                        <span>
                          {new Date(entry.submittedAt || entry.joinedAt).toLocaleDateString(
                            "id-ID",
                            {
                              day: "numeric",
                              month: "long",
                              year: "numeric",
                            }
                          )}
                        </span>
                      </div>
                      <div className="history-meta">
                        {entry.score !== null ? (
                          <strong className="history-score">Nilai {entry.score}</strong>
                        ) : (
                          <span>
                            {entry.pendingManualCount ? "Menunggu nilai" : "Selesai"}
                          </span>
                        )}
                        {entry.canReview && (
                          <Link
                            className="text-button"
                            href={`/exam/review/${encodeURIComponent(entry.studentId)}`}
                          >
                            Review jawaban
                          </Link>
                        )}
                      </div>
                    </motion.li>
                  ))}
                </motion.ul>
              </AnimatePresence>
            )}

            {cursor && (
              <div className="history-more">
                <MotionButton
                  className="secondary-button"
                  type="button"
                  disabled={loading}
                  onClick={() => void load(cursor)}
                >
                  {loading ? "Memuat…" : "Muat lebih banyak"}
                </MotionButton>
              </div>
            )}
          </div>
        </div>
      </motion.div>
    </section>
  );
}
