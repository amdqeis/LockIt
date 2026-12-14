"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { staffApi, staffSend } from "@/lib/staff-api";
import { queryCache } from "@/lib/data-cache";
import { Dialog } from "@/components/Dialog";
import { MotionButton } from "@/components/MotionButton";
import { ErrorText, Icon, message } from "./Dashboard";
import { HierarchyBreadcrumb, HierarchyCard, useHierarchyNavigation } from "./HierarchyNavigation";

type GradeLevel = {
  id: string;
  name: string;
  normalizedName: string;
  isArchived: boolean;
  createdAt: string;
  updatedAt: string;
  _count?: { classrooms: number; subjects: number };
};

type Classroom = {
  id: string;
  gradeLevelId: string;
  name: string;
  normalizedName: string;
  isArchived: boolean;
  gradeLevel?: { id: string; name: string };
  _count?: { exams: number };
};

type Subject = {
  id: string;
  gradeLevelId: string | null;
  name: string;
  normalizedName: string;
  isArchived: boolean;
  gradeLevel?: { id: string; name: string } | null;
  _count?: { banks: number; exams: number };
};

type Props = {
  teacherRole?: "ADMIN" | "TEACHER";
};

function subjectNameDistance(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    for (let column = 0; column <= right.length; column += 1) previous[column] = current[column];
  }
  return previous[right.length];
}

export function AcademicManagement({ teacherRole }: Props = {}) {
  void teacherRole;
  const reduceMotion = useReducedMotion();
  const [gradeLevels, setGradeLevels] = useState<GradeLevel[]>([]);
  const { selectedGradeId, selectedClassroomId, setSelectedGradeId, setSelectedClassroomId } = useHierarchyNavigation();
  const selectedGradeRef = useRef(selectedGradeId);
  const [loadedGradeId, setLoadedGradeId] = useState("");
  const [gradeLoadError, setGradeLoadError] = useState("");
  const [gradeLoadVersion, setGradeLoadVersion] = useState(0);

  const [classrooms, setClassrooms] = useState<Classroom[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [successNotice, setSuccessNotice] = useState("");

  // Dialogs
  const [gradeModalOpen, setGradeModalOpen] = useState(false);
  const [gradeNameInput, setGradeNameInput] = useState("");
  const [editingGrade, setEditingGrade] = useState<GradeLevel | null>(null);

  const [classroomModalOpen, setClassroomModalOpen] = useState(false);
  const [classroomNameInput, setClassroomNameInput] = useState("");
  const [editingClassroom, setEditingClassroom] = useState<Classroom | null>(null);

  const [subjectModalOpen, setSubjectModalOpen] = useState(false);
  const [subjectNameInput, setSubjectNameInput] = useState("");
  const [editingSubject, setEditingSubject] = useState<Subject | null>(null);
  const [subjectError, setSubjectError] = useState("");
  const [subjectBusy, setSubjectBusy] = useState(false);

  const loadGradeLevels = useCallback(async () => {
    try {
      const data = await staffApi<GradeLevel[]>("/api/academic/grade-levels");
      setGradeLevels(data);
    } catch (err) {
      setError(message(err));
    }
  }, []);

  const loadClassrooms = useCallback(async (gradeId: string) => {
    if (!gradeId) return;
    try {
      const data = await staffApi<Classroom[]>(`/api/academic/classrooms?gradeLevelId=${encodeURIComponent(gradeId)}&includeArchived=true`);
      if (selectedGradeRef.current === gradeId) setClassrooms(data);
    } catch (err) {
      setError(message(err));
    }
  }, []);

  const loadSubjects = useCallback(async (gradeId: string) => {
    if (!gradeId) return;
    try {
      const data = await staffApi<Subject[]>(`/api/subjects?gradeLevelId=${encodeURIComponent(gradeId)}&includeArchived=true`);
      if (selectedGradeRef.current === gradeId) setSubjects(data);
    } catch (err) {
      setError(message(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    staffApi<GradeLevel[]>("/api/academic/grade-levels")
      .then((data) => {
        if (!active) return;
        setGradeLevels(data);
      })
      .catch((err) => {
        if (active) setError(message(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!selectedGradeId) return;
    selectedGradeRef.current = selectedGradeId;
    let active = true;
    Promise.all([
      staffApi<Classroom[]>(`/api/academic/classrooms?gradeLevelId=${encodeURIComponent(selectedGradeId)}&includeArchived=true`),
      staffApi<Subject[]>(`/api/subjects?gradeLevelId=${encodeURIComponent(selectedGradeId)}&includeArchived=true`),
    ])
      .then(([cls, subs]) => {
        if (!active) return;
        setClassrooms(cls);
        setSubjects(subs);
        setGradeLoadError("");
        setLoadedGradeId(selectedGradeId);
      })
      .catch((err) => {
        if (active) { setClassrooms([]); setSubjects([]); setGradeLoadError(message(err)); setLoadedGradeId(selectedGradeId); }
      });
    return () => { active = false; };
  }, [selectedGradeId, gradeLoadVersion]);

  const selectedGrade = gradeLevels.find(g => g.id === selectedGradeId);
  const selectedClassroom = classrooms.find(c => c.id === selectedClassroomId);
  const gradeContentLoading = !!selectedGradeId && loadedGradeId !== selectedGradeId;
  const activeSubjects = subjects.filter(subject => !subject.isArchived);
  const normalizedSubjectInput = subjectNameInput.trim().replace(/\s+/g, " ").toLowerCase();
  const existingSubjectMatch = activeSubjects.find(subject => subject.normalizedName === normalizedSubjectInput);
  const similarSubjectMatch = normalizedSubjectInput.length >= 6
    ? activeSubjects.find(subject => {
      const normalizedName = subject.normalizedName;
      const threshold = Math.min(normalizedSubjectInput.length, normalizedName.length) >= 9 ? 2 : 1;
      return normalizedSubjectInput !== normalizedName && subjectNameDistance(normalizedSubjectInput, normalizedName) <= threshold;
    })
    : undefined;

  // Grade CRUD
  async function handleSaveGrade(e: React.FormEvent) {
    e.preventDefault();
    if (!gradeNameInput.trim()) return;
    setError("");
    try {
      if (editingGrade) {
        await staffSend(`/api/academic/grade-levels/${editingGrade.id}`, "PUT", { name: gradeNameInput.trim() });
        setSuccessNotice(`Tingkat "${gradeNameInput.trim()}" berhasil diperbarui.`);
      } else {
        const created = await staffSend<GradeLevel>("/api/academic/grade-levels", "POST", { name: gradeNameInput.trim() });
        setSuccessNotice(`Tingkat "${gradeNameInput.trim()}" berhasil dibuat.`);
        selectedGradeRef.current = created.id;
        setSelectedGradeId(created.id);
        setSubjectError("");
      }
      setGradeModalOpen(false);
      setGradeNameInput("");
      setEditingGrade(null);
      await loadGradeLevels();
    } catch (err) {
      setError(message(err));
    }
  }

  // Classroom CRUD
  async function handleSaveClassroom(e: React.FormEvent) {
    e.preventDefault();
    if (!classroomNameInput.trim() || !selectedGradeId) return;
    setError("");
    try {
      if (editingClassroom) {
        await staffSend(`/api/academic/classrooms/${editingClassroom.id}`, "PUT", { name: classroomNameInput.trim() });
        setSuccessNotice(`Kelas "${classroomNameInput.trim()}" berhasil diperbarui.`);
      } else {
        await staffSend("/api/academic/classrooms", "POST", {
          gradeLevelId: selectedGradeId,
          name: classroomNameInput.trim(),
        });
        setSuccessNotice(`Kelas "${classroomNameInput.trim()}" berhasil ditambahkan.`);
      }
      setClassroomModalOpen(false);
      setClassroomNameInput("");
      setEditingClassroom(null);
      await loadClassrooms(selectedGradeId);
    } catch (err) {
      setError(message(err));
    }
  }

  async function handleArchiveClassroom(classroom: Classroom) {
    setError("");
    try {
      await staffSend(`/api/academic/classrooms/${classroom.id}`, "PUT", { isArchived: !classroom.isArchived });
      setSuccessNotice(`Kelas "${classroom.name}" berhasil ${classroom.isArchived ? "dipulihkan" : "diarsipkan"}.`);
      if (selectedGradeId) await loadClassrooms(selectedGradeId);
    } catch (err) {
      setError(message(err));
    }
  }

  // Subject CRUD (Create & Edit in Modal)
  async function handleSaveSubject(e: React.FormEvent) {
    e.preventDefault();
    const name = subjectNameInput.trim();
    if (!name || !selectedGradeId || subjectBusy) return;
    if (!editingSubject && existingSubjectMatch) {
      setSubjectError(`Mata pelajaran "${existingSubjectMatch.name}" sudah tersedia di tingkat ini.`);
      return;
    }
    setSubjectBusy(true);
    setSubjectError("");
    try {
      if (editingSubject) {
        await staffSend(`/api/subjects/${editingSubject.id}`, "PUT", { name });
        setSuccessNotice(`Mata pelajaran "${name}" berhasil diperbarui.`);
      } else {
        await staffSend("/api/subjects", "POST", { name, gradeLevelId: selectedGradeId });
        setSuccessNotice(`Mata pelajaran "${name}" tersimpan di ${selectedGrade?.name}.`);
      }
      queryCache.invalidate("/api/subjects");
      setSubjectModalOpen(false);
      setSubjectNameInput("");
      setEditingSubject(null);
      await loadSubjects(selectedGradeId);
    } catch (err) {
      setSubjectError(message(err));
    } finally {
      setSubjectBusy(false);
    }
  }

  function handleOpenCreateSubject() {
    setEditingSubject(null);
    setSubjectNameInput("");
    setSubjectError("");
    setSubjectModalOpen(true);
  }

  function handleOpenEditSubject(sub: Subject) {
    setEditingSubject(sub);
    setSubjectNameInput(sub.name);
    setSubjectError("");
    setSubjectModalOpen(true);
  }

  function handleOpenCreateClassroom() {
    setEditingClassroom(null);
    setClassroomNameInput("");
    setClassroomModalOpen(true);
  }

  function handleOpenEditClassroom(cls: Classroom) {
    setEditingClassroom(cls);
    setClassroomNameInput(cls.name);
    setClassroomModalOpen(true);
  }

  async function handleArchiveSubject(subject: Subject) {
    setError("");
    try {
      await staffSend(`/api/subjects/${subject.id}`, "PUT", { isArchived: !subject.isArchived });
      queryCache.invalidate("/api/subjects");
      setSuccessNotice(`Mata pelajaran "${subject.name}" berhasil ${subject.isArchived ? "dipulihkan" : "diarsipkan"}.`);
      if (selectedGradeId) await loadSubjects(selectedGradeId);
    } catch (err) {
      setError(message(err));
    }
  }

  return (
    <div className="academic-management">
      <ErrorText error={error} />
      <HierarchyBreadcrumb grade={selectedGrade?.name} classroom={selectedClassroom?.name} onRoot={() => setSelectedGradeId(null)} onGrade={() => setSelectedClassroomId(null)} />
      {successNotice && (
        <div className="staff-success-notice" role="status">
          <span>{successNotice}</span>
          <button type="button" onClick={() => setSuccessNotice("")} aria-label="Tutup notifikasi">
            ✕
          </button>
        </div>
      )}

      {!selectedGradeId ? (
        /* TAHAP 1: PILIHAN TINGKATAN (STYLE OVERVIEW CARDS) */
        <div style={{ marginTop: "10px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
            <div>
              <h3 style={{ fontSize: "15px", fontWeight: 700, margin: 0 }}>Pilihan Tingkat</h3>
              <p style={{ fontSize: "12px", color: "var(--staff-muted)", margin: "2px 0 0" }}>
                Pilih tingkatan untuk mengelola daftar kelas dan mata pelajaran.
              </p>
            </div>
            <MotionButton
              className="staff-primary"
              onClick={() => {
                setEditingGrade(null);
                setGradeNameInput("");
                setGradeModalOpen(true);
              }}
            >
              <Icon name="plus" size={14} /> Tambah Tingkat
            </MotionButton>
          </div>

          <div className="drilldown-grid">
            {gradeLevels.map((gl, index) => <HierarchyCard key={gl.id} index={index} name={`Tingkat ${gl.name}`} count={`${gl._count?.classrooms ?? 0} kelas`} detail={`${gl._count?.subjects ?? 0} mata pelajaran`} onClick={() => { selectedGradeRef.current = gl.id; setSelectedGradeId(gl.id); setSubjectError(""); setGradeLoadError(""); setSuccessNotice(""); }} />)}
          </div>
          {gradeLevels.length === 0 && !loading && (
            <div className="staff-empty">
              <h3>Belum ada tingkatan</h3>
              <p>Tambahkan tingkat pertama Anda untuk mulai mengatur kelas dan mata pelajaran.</p>
            </div>
          )}
        </div>
      ) : (
        <div className="class-detail-heading">
          <div className="class-detail-info">
            <h3>Tingkat {selectedGrade?.name}</h3>
          </div>
          <MotionButton
            type="button"
            className="class-detail-edit"
            aria-label={`Ubah nama Tingkat ${selectedGrade?.name || ""}`}
            onClick={() => {
              setEditingGrade(selectedGrade || null);
              setGradeNameInput(selectedGrade?.name || "");
              setGradeModalOpen(true);
            }}
            title="Ubah nama tingkat"
          >
            <Icon name="pencil" size={16} />
          </MotionButton>
        </div>
      )}

      {gradeContentLoading ? (
        <div className="academic-loading-screen" role="status" aria-busy="true">
          <div className="loading-spinner-ring" />
          <div className="academic-skeleton-grid">
            <div className="academic-skeleton-card" />
            <div className="academic-skeleton-card" />
          </div>
        </div>
      ) : gradeLoadError ? (
        <p className="staff-error" role="alert">
          {gradeLoadError}{" "}
          <button
            className="action-link"
            type="button"
            onClick={() => {
              setLoadedGradeId("");
              setGradeLoadError("");
              setGradeLoadVersion((version) => version + 1);
            }}
          >
            Coba lagi
          </button>
        </p>
      ) : selectedGrade && !selectedClassroomId ? (
        <section className="hierarchy-class-section">
          <div className="staff-section-head"><div><h3>Pilih kelas</h3><p>Pilih kelas untuk mengelola mata pelajaran tingkat ini.</p></div>
            <div className="hierarchy-actions"><MotionButton className="staff-secondary" onClick={handleOpenCreateSubject}><Icon name="plus" size={14} /> Tambah Mata Pelajaran</MotionButton>
            <MotionButton className="staff-primary" onClick={handleOpenCreateClassroom}><Icon name="plus" size={14} /> Tambah Kelas</MotionButton></div>
          </div>
          <div className="drilldown-grid">
            {classrooms.map((classroom, index) => {
              const themes = ["drilldown-theme-purple", "drilldown-theme-blue", "drilldown-theme-coral", "drilldown-theme-magenta"];
              return (
                <div key={classroom.id} className={`classroom-drilldown-card ${themes[index % themes.length]}`}>
                  <motion.button
                    type="button"
                    className="classroom-drilldown-main"
                    onClick={() => setSelectedClassroomId(classroom.id)}
                    whileHover={reduceMotion ? undefined : { y: -2 }}
                    whileTap={reduceMotion ? undefined : { scale: 0.99 }}
                  >
                    <span className="classroom-drilldown-name">{classroom.name}</span>
                    <span className="classroom-drilldown-subjects">
                      <strong>{activeSubjects.length}</strong>
                      <span>mata pelajaran<small>di tingkat ini</small></span>
                    </span>
                  </motion.button>
                  {!classroom.isArchived && (
                    <MotionButton
                      type="button"
                      className="classroom-drilldown-add"
                      aria-label={`Tambah mata pelajaran untuk tingkat ${selectedGrade.name}`}
                      data-tooltip="Tambah Mapel"
                      onClick={handleOpenCreateSubject}
                    >
                      <Icon name="plus" size={16} />
                    </MotionButton>
                  )}
                </div>
              );
            })}
          </div>
          {!classrooms.length && <p className="staff-empty">Belum ada kelas pada tingkat ini. Tambahkan kelas untuk melanjutkan.</p>}
        </section>
      ) : selectedGrade ? (
        <motion.div
          key={selectedGradeId}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          style={{ display: "flex", flexDirection: "column", gap: "16px" }}
        >
          {/* Quick Stats Metric Cards (Overview style) */}
          <div className="academic-overview-stats">
            <div className="academic-stat-card">
              <span className="academic-stat-label">Total Kelas</span>
              <span className="academic-stat-value">{classrooms.filter((c) => !c.isArchived).length}</span>
              <span className="academic-stat-sub">kelas aktif di {selectedGrade.name}</span>
            </div>
            <div className="academic-stat-card">
              <span className="academic-stat-label">Mata Pelajaran</span>
              <span className="academic-stat-value">{subjects.filter((s) => !s.isArchived).length}</span>
              <span className="academic-stat-sub">mata pelajaran terdaftar</span>
            </div>
            <div className="academic-stat-card">
              <span className="academic-stat-label">Bank Soal</span>
              <span className="academic-stat-value">
                {subjects.reduce((sum, s) => sum + (s._count?.banks ?? 0), 0)}
              </span>
              <span className="academic-stat-sub">bank soal siap pakai</span>
            </div>
            <div className="academic-stat-card">
              <span className="academic-stat-label">Ujian Terkait</span>
              <span className="academic-stat-value">
                {classrooms.reduce((sum, c) => sum + (c._count?.exams ?? 0), 0)}
              </span>
              <span className="academic-stat-sub">ujian terhubung ke kelas</span>
            </div>
          </div>

          {/* Side-by-side Cards: Kelas & Mata Pelajaran */}
          <div className="academic-cards-grid">
            {/* Kolom Kiri: Kelas */}
            <section className="academic-panel-card" aria-label="Daftar Kelas">
              <div className="academic-panel-header">
                <div>
                  <h3>Daftar Kelas — {selectedGrade.name}</h3>
                  <p>Daftar kelas yang terikat pada tingkat ini. Setiap ujian ditugaskan ke satu kelas.</p>
                </div>
                <MotionButton
                  className="staff-primary"
                  onClick={handleOpenCreateClassroom}
                >
                  <Icon name="plus" size={14} /> Tambah Kelas
                </MotionButton>
              </div>

              <div className="academic-panel-body">
                <div className="academic-list">
                  {classrooms.filter((cls) => cls.id === selectedClassroomId).map((cls) => (
                    <div key={cls.id} className={`academic-item-card ${cls.isArchived ? "is-archived" : ""}`}>
                      <div className="academic-item-main">
                        <div className="academic-item-title">
                          <strong>{cls.name}</strong>
                          {cls.isArchived && <span className="status-badge archived">Arsip</span>}
                        </div>
                        <div className="academic-item-meta">
                          <span>Tingkat: {selectedGrade.name}</span>
                          <span>·</span>
                          <span>{cls._count?.exams ?? 0} ujian terkait</span>
                        </div>
                      </div>
                      <div className="academic-item-actions">
                        <MotionButton
                          type="button"
                          className="action-link"
                          onClick={() => handleOpenEditClassroom(cls)}
                        >
                          Ubah
                        </MotionButton>
                        <MotionButton
                          type="button"
                          className="action-link"
                          onClick={() => handleArchiveClassroom(cls)}
                        >
                          {cls.isArchived ? "Pulihkan" : "Arsipkan"}
                        </MotionButton>
                      </div>
                    </div>
                  ))}
                  {classrooms.length === 0 && (
                    <div className="academic-empty-state">
                      <p>Belum ada kelas pada tingkat ini.</p>
                      <MotionButton
                        type="button"
                        className="staff-primary-outline"
                        onClick={handleOpenCreateClassroom}
                      >
                        Tambah Kelas Pertama
                      </MotionButton>
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Kolom Kanan: Mata Pelajaran */}
            <section className="academic-panel-card" aria-label="Daftar Mata Pelajaran">
              <div className="academic-panel-header">
                <div>
                  <h3>Mata Pelajaran — {selectedGrade.name}</h3>
                  <p>Mata pelajaran unik per tingkat. Bank soal dan ujian mengacu pada mata pelajaran ini.</p>
                </div>
                <MotionButton
                  className="staff-primary"
                  onClick={handleOpenCreateSubject}
                >
                  <Icon name="plus" size={14} /> Tambah Mata Pelajaran
                </MotionButton>
              </div>

              <div className="academic-panel-body">
                <div className="academic-list">
                  {subjects.map((sub) => (
                    <div key={sub.id} className={`academic-item-card ${sub.isArchived ? "is-archived" : ""}`}>
                      <div className="academic-item-main">
                        <div className="academic-item-title">
                          <strong>{sub.name} · {selectedGrade.name}</strong>
                          {sub.isArchived && <span className="status-badge archived">Arsip</span>}
                        </div>
                        <div className="academic-item-meta">
                          <span>{sub._count?.banks ?? 0} bank soal</span>
                          <span>·</span>
                          <span>{sub._count?.exams ?? 0} ujian terkait</span>
                        </div>
                      </div>
                      <div className="academic-item-actions">
                        <Link
                          href={`/dashboard/bank-soal?gradeLevelId=${selectedGradeId}&classroomId=${selectedClassroomId}&subjectId=${sub.id}`}
                          className="action-link highlight"
                        >
                          Buka Bank Soal
                        </Link>
                        <MotionButton
                          type="button"
                          className="action-link"
                          onClick={() => handleOpenEditSubject(sub)}
                        >
                          Ubah
                        </MotionButton>
                        <MotionButton
                          type="button"
                          className="action-link"
                          onClick={() => handleArchiveSubject(sub)}
                        >
                          {sub.isArchived ? "Pulihkan" : "Arsipkan"}
                        </MotionButton>
                      </div>
                    </div>
                  ))}
                  {subjects.length === 0 && (
                    <div className="academic-empty-state">
                      <p>Belum ada mata pelajaran pada tingkat ini.</p>
                      <MotionButton
                        type="button"
                        className="staff-primary-outline"
                        onClick={handleOpenCreateSubject}
                      >
                        Tambah Mata Pelajaran Pertama
                      </MotionButton>
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>
        </motion.div>
      ) : null}

      {/* Grade Dialog */}
      <Dialog
        open={gradeModalOpen}
        onClose={() => setGradeModalOpen(false)}
        title={editingGrade ? "Ubah Tingkat" : "Tambah Tingkat Baru"}
      >
        <form onSubmit={handleSaveGrade} className="academic-modal-form">
          <label htmlFor="grade-name-field">Nama Tingkat</label>
          <input
            id="grade-name-field"
            type="text"
            className="staff-input"
            placeholder="Contoh: Tingkat X, Tingkat XI"
            value={gradeNameInput}
            onChange={(e) => setGradeNameInput(e.target.value)}
            required
            autoFocus
          />
          <div className="modal-actions">
            <button type="button" className="staff-secondary" onClick={() => setGradeModalOpen(false)}>
              Batal
            </button>
            <button type="submit" className="staff-primary">
              Simpan
            </button>
          </div>
        </form>
      </Dialog>

      {/* Classroom Dialog */}
      <Dialog
        open={classroomModalOpen}
        onClose={() => setClassroomModalOpen(false)}
        title={editingClassroom ? "Ubah Kelas" : `Tambah Kelas — ${selectedGrade?.name || ""}`}
      >
        <form onSubmit={handleSaveClassroom} className="academic-modal-form">
          <label htmlFor="classroom-name-field">Nama Kelas</label>
          <input
            id="classroom-name-field"
            type="text"
            className="staff-input"
            placeholder="Contoh: X-1, X-2, IPA-1"
            value={classroomNameInput}
            onChange={(e) => setClassroomNameInput(e.target.value)}
            required
            autoFocus
          />
          <div className="modal-actions">
            <button type="button" className="staff-secondary" onClick={() => setClassroomModalOpen(false)}>
              Batal
            </button>
            <button type="submit" className="staff-primary">
              Simpan
            </button>
          </div>
        </form>
      </Dialog>

      {/* Subject Dialog (Popup modal for Create and Edit) */}
      <Dialog
        open={subjectModalOpen}
        className="subject-editor-dialog"
        onClose={() => {
          if (!subjectBusy) {
            setSubjectModalOpen(false);
            setSubjectNameInput("");
            setEditingSubject(null);
            setSubjectError("");
          }
        }}
        title={editingSubject ? "Ubah Mata Pelajaran" : `Tambah Mata Pelajaran — ${selectedGrade?.name || ""}`}
      >
        <form onSubmit={handleSaveSubject} className={`academic-modal-form subject-modal-form${editingSubject ? " is-editing" : ""}`}>
          {!editingSubject && (
            <section className="subject-existing-list" aria-label={`Mata pelajaran tersedia di ${selectedGrade?.name || "tingkat ini"}`}>
              <strong>Sudah tersedia di tingkat ini</strong>
              {activeSubjects.length ? (
                <ul>
                  {activeSubjects.map(subject => <li key={subject.id}>{subject.name}</li>)}
                </ul>
              ) : (
                <p>Belum ada mata pelajaran.</p>
              )}
            </section>
          )}
          <div className="subject-new-fields">
            <label htmlFor="subject-name-field">
              Nama mata pelajaran untuk {selectedGrade?.name || "tingkat ini"}
            </label>
            <input
              id="subject-name-field"
              type="text"
              className="staff-input"
              placeholder="Contoh: Matematika, Fisika, Bahasa Indonesia"
              value={subjectNameInput}
              onChange={(e) => {
                setSubjectNameInput(e.target.value);
                setSubjectError("");
              }}
              list={!editingSubject ? `subject-suggestions-${selectedGradeId || "none"}` : undefined}
              required
              autoFocus
              maxLength={100}
              disabled={subjectBusy}
              aria-describedby={[
                subjectError ? "subject-modal-error" : "",
                !editingSubject && existingSubjectMatch ? "subject-modal-duplicate" : "",
                !editingSubject && !existingSubjectMatch && similarSubjectMatch ? "subject-modal-similar" : "",
              ].filter(Boolean).join(" ") || undefined}
            />
            {!editingSubject && (
              <datalist id={`subject-suggestions-${selectedGradeId || "none"}`}>
                {activeSubjects.map(subject => <option key={subject.id} value={subject.name} />)}
              </datalist>
            )}
            {!editingSubject && existingSubjectMatch && (
              <p id="subject-modal-duplicate" className="subject-name-hint is-duplicate" role="status">
                “{existingSubjectMatch.name}” sudah terdaftar. Pilih nama lain.
              </p>
            )}
            {!editingSubject && !existingSubjectMatch && similarSubjectMatch && (
              <p id="subject-modal-similar" className="subject-name-hint" role="status">
                Nama ini mirip dengan “{similarSubjectMatch.name}”. Periksa ejaannya sebelum menyimpan.
              </p>
            )}
            {subjectError && (
              <p id="subject-modal-error" className="staff-error" role="alert">
                {subjectError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="staff-secondary"
                disabled={subjectBusy}
                onClick={() => {
                  setSubjectModalOpen(false);
                  setSubjectNameInput("");
                  setEditingSubject(null);
                  setSubjectError("");
                }}
              >
                Batal
              </button>
              <button
                type="submit"
                className="staff-primary"
                disabled={subjectBusy || !subjectNameInput.trim() || (!editingSubject && !!existingSubjectMatch)}
              >
                {subjectBusy ? "Menyimpan..." : editingSubject ? "Simpan Perubahan" : "Tambah mata pelajaran"}
              </button>
            </div>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
