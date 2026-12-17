"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Dialog } from "@/components/Dialog";
import { MotionButton } from "@/components/MotionButton";
import { staffApi, staffDownloadWithMetadata, staffSend } from "@/lib/staff-api";
import { queryCache } from "@/lib/data-cache";
import { ErrorText, Icon, message } from "./Dashboard";
import { StudentEntryGrid } from "./StudentEntryGrid";

type GradeLevel = { id: string; name: string; isArchived: boolean };
type Classroom = {
  id: string;
  name: string;
  gradeLevelId: string;
  isArchived: boolean;
  gradeLevel: { id: string; name: string; isArchived: boolean };
  _count: { students: number };
};
type StudentRecord = {
  id: string;
  nisn: string;
  name: string;
  classroomId: string;
  classroomName: string;
  classroomArchived: boolean;
  gradeLevelId: string;
  gradeLevelName: string;
  createdAt: string;
  updatedAt: string;
};
type StudentList = {
  data: StudentRecord[];
  meta: { total: number; page: number; limit: number; totalPages: number };
  summary: { totalStudents: number; activeClassrooms: number; emptyClassrooms: number };
};
type RosterRow = { nisn: string; name: string };
type ImportPreview = { rows: RosterRow[]; issues: Array<{ row: number; message: string }>; validCount: number };
type StudentForm = { gradeLevelId: string; classroomId: string; nisn: string; name: string };
type StudentErrors = Partial<Record<keyof StudentForm, string>>;

const PAGE_SIZE = 25;
const emptySummary = { totalStudents: 0, activeClassrooms: 0, emptyClassrooms: 0 };

function listKey(page: number, search: string, gradeLevelId: string, classroomId: string) {
  const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
  if (search) params.set("search", search);
  if (gradeLevelId) params.set("gradeLevelId", gradeLevelId);
  if (classroomId) params.set("classroomId", classroomId);
  return `/api/admin/students?${params}`;
}

export function Students() {
  const initialList = queryCache.get<StudentList>(listKey(1, "", "", ""))?.data;
  const [students, setStudents] = useState<StudentRecord[]>(initialList?.data ?? []);
  const [summary, setSummary] = useState(initialList?.summary ?? emptySummary);
  const [grades, setGrades] = useState<GradeLevel[]>(() => queryCache.get<GradeLevel[]>("/api/academic/grade-levels")?.data ?? []);
  const [classrooms, setClassrooms] = useState<Classroom[]>(() => queryCache.get<Classroom[]>("/api/academic/classrooms")?.data ?? []);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(initialList?.meta.total ?? 0);
  const [totalPages, setTotalPages] = useState(initialList?.meta.totalPages ?? 0);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [gradeFilter, setGradeFilter] = useState("");
  const [classroomFilter, setClassroomFilter] = useState("");
  const [loading, setLoading] = useState(!initialList);
  const [metadataLoading, setMetadataLoading] = useState(!grades.length || !classrooms.length);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const requestNumber = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [editingStudent, setEditingStudent] = useState<StudentRecord | null>(null);
  const [form, setForm] = useState<StudentForm>({ gradeLevelId: "", classroomId: "", nisn: "", name: "" });
  const [touched, setTouched] = useState<Partial<Record<keyof StudentForm, boolean>>>({});
  const [formError, setFormError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<StudentRecord | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importGradeId, setImportGradeId] = useState("");
  const [importClassroomId, setImportClassroomId] = useState("");
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importError, setImportError] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (force = false) => {
    const request = ++requestNumber.current;
    const key = listKey(page, search, gradeFilter, classroomFilter);
    if (force) queryCache.invalidate(key);
    const cached = queryCache.get<StudentList>(key);
    if (!cached && !students.length) setLoading(true);
    try {
      const result = await queryCache.fetch<StudentList>(key, () => staffApi<StudentList>(key), 60000);
      if (request !== requestNumber.current) return;
      setStudents(result.data);
      setTotal(result.meta.total);
      setTotalPages(result.meta.totalPages);
      setSummary(result.summary);
      setError("");
    } catch (err) {
      if (request === requestNumber.current) setError(message(err));
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }, [classroomFilter, gradeFilter, page, search, students.length]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => { window.clearTimeout(timer); requestNumber.current += 1; };
  }, [load, reloadVersion]);

  useEffect(() => {
    let active = true;
    Promise.all([
      queryCache.fetch<GradeLevel[]>("/api/academic/grade-levels", () => staffApi<GradeLevel[]>("/api/academic/grade-levels"), 300000),
      queryCache.fetch<Classroom[]>("/api/academic/classrooms", () => staffApi<Classroom[]>("/api/academic/classrooms"), 300000),
    ]).then(([gradeData, classroomData]) => {
      if (!active) return;
      setGrades(gradeData.filter(grade => !grade.isArchived));
      setClassrooms(classroomData.filter(classroom => !classroom.isArchived && !classroom.gradeLevel.isArchived));
    }).catch(err => { if (active) setError(message(err)); })
      .finally(() => { if (active) setMetadataLoading(false); });
    return () => { active = false; };
  }, [reloadVersion]);

  const activeClassrooms = classrooms.filter(classroom => !gradeFilter || classroom.gradeLevelId === gradeFilter);
  const formClassrooms = classrooms.filter(classroom => classroom.gradeLevelId === form.gradeLevelId);
  const importClassrooms = classrooms.filter(classroom => classroom.gradeLevelId === importGradeId);
  const occupiedClassrooms = Math.max(0, summary.activeClassrooms - summary.emptyClassrooms);

  function resetFilters() {
    setQuery("");
    setSearch("");
    setGradeFilter("");
    setClassroomFilter("");
    setPage(1);
  }

  function onStudentsAdded({ added, skipped }: { added: number; skipped: number }) {
    setCreateOpen(false);
    setNotice(`${added} siswa ditambahkan.${skipped ? ` ${skipped} baris dilewati karena NISN sudah tercatat di kelas yang sama.` : ""}`);
    queryCache.invalidate("/api/admin/students");
    queryCache.invalidate("/api/academic/classrooms");
    setPage(1);
    setReloadVersion(value => value + 1);
  }

  function openEdit(student: StudentRecord) {
    setEditingStudent(student);
    setForm({ gradeLevelId: student.gradeLevelId, classroomId: student.classroomId, nisn: student.nisn, name: student.name });
    setTouched({});
    setFormError("");
  }

  function fieldError(field: keyof StudentForm): string {
    if (field === "gradeLevelId" && !form.gradeLevelId) return "Pilih tingkat.";
    if (field === "classroomId" && !form.classroomId) return "Pilih kelas.";
    if (field === "nisn" && !/^\d{10}$/.test(form.nisn)) return "NISN harus terdiri dari 10 angka.";
    if (field === "name" && form.name.trim().length < 2) return "Nama siswa minimal 2 karakter.";
    return "";
  }

  function setFormField(field: keyof StudentForm, value: string) {
    setForm(current => ({ ...current, [field]: value }));
    setFormError("");
  }

  async function saveStudent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextErrors = (Object.keys(form) as Array<keyof StudentForm>).reduce<StudentErrors>((all, field) => {
      const errorText = fieldError(field);
      if (errorText) all[field] = errorText;
      return all;
    }, {});
    setTouched({ gradeLevelId: true, classroomId: true, nisn: true, name: true });
    if (Object.keys(nextErrors).length) return;

    setBusy(true);
    setFormError("");
    try {
      if (!editingStudent) return;
      await staffSend(`/api/admin/students/${editingStudent.id}`, "PUT", { classroomId: form.classroomId, nisn: form.nisn, name: form.name.trim() });
      setNotice(`Data ${form.name.trim()} berhasil diperbarui.`);
      setEditingStudent(null);
      queryCache.invalidate("/api/admin/students");
      setPage(1);
      setReloadVersion(value => value + 1);
    } catch (err) {
      setFormError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function deleteStudent() {
    if (!deleteTarget) return;
    setBusy(true);
    setError("");
    try {
      await staffSend(`/api/admin/students/${deleteTarget.id}`, "DELETE");
      setNotice(`${deleteTarget.name} berhasil dihapus dari database siswa.`);
      setDeleteTarget(null);
      queryCache.invalidate("/api/admin/students");
      setReloadVersion(value => value + 1);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function openImport() {
    const selectedClassroom = classrooms.find(classroom => classroom.id === classroomFilter);
    const gradeLevelId = selectedClassroom?.gradeLevelId || gradeFilter || grades[0]?.id || "";
    const classroomId = selectedClassroom?.id || classrooms.find(classroom => classroom.gradeLevelId === gradeLevelId)?.id || "";
    setImportGradeId(gradeLevelId);
    setImportClassroomId(classroomId);
    setImportPreview(null);
    setImportError("");
    setImportOpen(true);
  }

  function closeImport() {
    if (importBusy) return;
    setImportOpen(false);
    setImportPreview(null);
    setImportError("");
    if (fileRef.current) fileRef.current.value = "";
  }

  function changeImportClassroom(classroomId: string) {
    setImportClassroomId(classroomId);
    setImportPreview(null);
    setImportError("");
    if (fileRef.current) fileRef.current.value = "";
  }

  async function downloadTemplate() {
    if (!importClassroomId) return;
    try {
      const { blob, headers } = await staffDownloadWithMetadata(`/api/academic/classrooms/${importClassroomId}/students/template`);
      const disposition = headers.get("Content-Disposition") || "";
      const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || "template_siswa.xlsx";
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setImportError(message(err));
    }
  }

  async function previewFile(file?: File) {
    if (!file || !importClassroomId) return;
    if (file.size > 5 * 1024 * 1024) {
      setImportError("Ukuran file maksimal 5 MB.");
      setImportPreview(null);
      return;
    }
    setImportBusy(true);
    setImportError("");
    setImportPreview(null);
    try {
      const body = new FormData();
      body.set("file", file);
      const preview = await staffApi<ImportPreview>(`/api/academic/classrooms/${importClassroomId}/students`, { method: "POST", body });
      setImportPreview(preview);
    } catch (err) {
      setImportError(message(err));
    } finally {
      setImportBusy(false);
    }
  }

  async function saveImport() {
    if (!importPreview || !importClassroomId || !importPreview.rows.length) return;
    setImportBusy(true);
    setImportError("");
    try {
      const result = await staffSend<{ saved: number; added: number; updated: number }>(
        `/api/academic/classrooms/${importClassroomId}/students`,
        "PUT",
        { students: importPreview.rows },
      );
      const classroom = classrooms.find(item => item.id === importClassroomId);
      setNotice(`${result.saved} siswa disimpan ke ${classroom?.name || "kelas"}. ${result.added} baru, ${result.updated} diperbarui.`);
      closeImport();
      queryCache.invalidate("/api/admin/students");
      setReloadVersion(value => value + 1);
    } catch (err) {
      setImportError(message(err));
    } finally {
      setImportBusy(false);
    }
  }

  const filtersActive = Boolean(query || gradeFilter || classroomFilter);
  const pageCount = Math.max(1, totalPages);

  return <section className="student-db" aria-label="Database siswa">
    <header className="student-db-header">
      <div><p className="student-db-eyebrow">PENGELOLAAN DATA</p><p>Kelola NISN, nama, tingkat, dan kelas siswa dalam satu tempat.</p></div>
      <div className="student-db-actions"><MotionButton type="button" className="staff-secondary" onClick={openImport}><Icon name="file" size={15} /> Impor Excel</MotionButton><MotionButton type="button" className="staff-primary" onClick={() => setCreateOpen(true)}><Icon name="plus" size={15} /> Tambah siswa</MotionButton></div>
    </header>

    <div className="student-db-summary" aria-label="Ringkasan database siswa">
      <article><span>Total Siswa</span><strong>{loading && !students.length ? "—" : summary.totalStudents}</strong><small>di kelas aktif</small></article>
      <article><span>Kelas Terisi</span><strong>{summary.activeClassrooms ? occupiedClassrooms : 0}</strong><small>dari {summary.activeClassrooms} kelas aktif</small></article>
      <article><span>Kelas Belum Diisi</span><strong>{summary.emptyClassrooms}</strong><small>perlu daftar siswa</small></article>
    </div>

    <div className="student-filter-bar">
      <label className="student-search">Cari nama atau NISN<input type="search" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} placeholder="Ketik nama atau 10 digit NISN" /></label>
      <label>Tingkat<select value={gradeFilter} onChange={event => { setGradeFilter(event.target.value); setClassroomFilter(""); setPage(1); }}><option value="">Semua tingkat</option>{grades.map(grade => <option key={grade.id} value={grade.id}>{grade.name}</option>)}</select></label>
      <label>Kelas<select value={classroomFilter} onChange={event => { setClassroomFilter(event.target.value); setPage(1); }}><option value="">Semua kelas</option>{activeClassrooms.map(classroom => <option key={classroom.id} value={classroom.id}>{classroom.name} · {classroom._count.students} siswa</option>)}</select></label>
      {filtersActive && <MotionButton type="button" className="student-reset-filter" onClick={resetFilters}>Reset filter</MotionButton>}
    </div>

    {error && <ErrorText error={error} />}{notice && <p className="staff-success" role="status">{notice}</p>}

    {metadataLoading ? <p className="staff-muted" role="status">Memuat tingkat dan kelas…</p> : !grades.length || !classrooms.length ? (
      <div className="staff-empty"><h3>Siapkan struktur kelas terlebih dahulu</h3><p>Tambahkan tingkat dan kelas sebelum memasukkan data siswa.</p><Link className="action-link highlight" href="/dashboard/kelas-mapel">Buka Kelas &amp; Mapel</Link></div>
    ) : loading && !students.length ? (
      <div className="student-table-status" role="status">Memuat database siswa…</div>
    ) : students.length ? <>
      <div className="student-table-wrap" tabIndex={0} role="region" aria-labelledby="students-table-caption">
        <table className="student-table">
          <caption id="students-table-caption" className="student-sr-only">Daftar siswa terdaftar</caption>
          <thead><tr><th scope="col">Nama Siswa</th><th scope="col">NISN</th><th scope="col">Tingkat</th><th scope="col">Kelas</th><th scope="col">Aksi</th></tr></thead>
          <tbody>{students.map(student => <tr key={student.id}>
            <th scope="row" data-label="Nama Siswa">{student.name}</th>
            <td data-label="NISN" className="student-nisn">{student.nisn}</td>
            <td data-label="Tingkat">{student.gradeLevelName}</td>
            <td data-label="Kelas">{student.classroomName}{student.classroomArchived && <small className="student-archived-tag">Arsip</small>}</td>
            <td data-label="Aksi"><div className="student-row-actions"><MotionButton type="button" className="action-link" onClick={() => openEdit(student)}>Ubah</MotionButton><MotionButton type="button" className="action-link student-delete-link" onClick={() => setDeleteTarget(student)}>Hapus</MotionButton></div></td>
          </tr>)}</tbody>
        </table>
      </div>
      <nav className="staff-pagination" aria-label="Halaman database siswa"><span>Halaman {page} dari {pageCount} · {total} siswa</span><div><MotionButton type="button" className="staff-secondary" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>Sebelumnya</MotionButton><MotionButton type="button" className="staff-secondary" disabled={page >= pageCount} onClick={() => setPage(value => value + 1)}>Berikutnya</MotionButton></div></nav>
    </> : (
      <div className="staff-empty"><h3>{filtersActive ? "Siswa tidak ditemukan" : "Belum ada data siswa"}</h3><p>{filtersActive ? "Coba ubah pencarian atau filter tingkat dan kelas." : "Isi tabel siswa, tempel daftar dari Excel, atau unggah file Excel."}</p>{!filtersActive && <div className="student-db-actions"><MotionButton type="button" className="staff-primary" onClick={() => setCreateOpen(true)}><Icon name="plus" size={15} /> Tambah siswa</MotionButton><MotionButton type="button" className="staff-secondary" onClick={openImport}><Icon name="file" size={15} /> Impor Excel</MotionButton></div>}</div>
    )}

    {createOpen && <StudentEntryGrid grades={grades} classrooms={classrooms} gradeId={gradeFilter || classrooms.find(classroom => classroom.id === classroomFilter)?.gradeLevelId || ""} classId={classroomFilter} onClose={() => setCreateOpen(false)} onSaved={onStudentsAdded} />}

    <Dialog open={!!editingStudent} title="Ubah data siswa" onClose={() => { if (!busy) setEditingStudent(null); }}>
      <form className="staff-form" noValidate onSubmit={event => void saveStudent(event)}>
        <p className="student-dialog-intro">Siswa dikenali saat masuk ujian menggunakan NISN yang terdaftar di kelas.</p>
        <label>Tingkat<select required value={form.gradeLevelId} aria-invalid={!!(touched.gradeLevelId && fieldError("gradeLevelId"))} onBlur={() => setTouched(value => ({ ...value, gradeLevelId: true }))} onChange={event => { setForm(current => ({ ...current, gradeLevelId: event.target.value, classroomId: "" })); setTouched(value => ({ ...value, gradeLevelId: true, classroomId: false })); setFormError(""); }}><option value="">Pilih tingkat</option>{grades.map(grade => <option key={grade.id} value={grade.id}>{grade.name}</option>)}</select>{touched.gradeLevelId && fieldError("gradeLevelId") && <small className="student-field-hint is-error">{fieldError("gradeLevelId")}</small>}</label>
        <label>Kelas<select required disabled={!form.gradeLevelId} value={form.classroomId} aria-invalid={!!(touched.classroomId && fieldError("classroomId"))} onBlur={() => setTouched(value => ({ ...value, classroomId: true }))} onChange={event => { setFormField("classroomId", event.target.value); setTouched(value => ({ ...value, classroomId: true })); }}><option value="">Pilih kelas</option>{formClassrooms.map(classroom => <option key={classroom.id} value={classroom.id}>{classroom.name}</option>)}</select>{touched.classroomId && fieldError("classroomId") && <small className="student-field-hint is-error">{fieldError("classroomId")}</small>}</label>
        <label>NISN<input required inputMode="numeric" autoComplete="off" maxLength={10} pattern="\d{10}" value={form.nisn} aria-invalid={!!(touched.nisn && fieldError("nisn"))} onBlur={() => setTouched(value => ({ ...value, nisn: true }))} onChange={event => { setFormField("nisn", event.target.value.replace(/\D/g, "").slice(0, 10)); setTouched(value => ({ ...value, nisn: true })); }} placeholder="10 digit NISN" />{touched.nisn && fieldError("nisn") && <small className="student-field-hint is-error">{fieldError("nisn")}</small>}</label>
        <label>Nama siswa<input required minLength={2} maxLength={100} value={form.name} aria-invalid={!!(touched.name && fieldError("name"))} onBlur={() => setTouched(value => ({ ...value, name: true }))} onChange={event => { setFormField("name", event.target.value); setTouched(value => ({ ...value, name: true })); }} placeholder="Nama sesuai daftar kelas" />{touched.name && fieldError("name") && <small className="student-field-hint is-error">{fieldError("name")}</small>}</label>
        {formError && <p className="staff-error" role="alert">{formError}</p>}
        <div className="staff-dialog-actions"><MotionButton type="button" className="staff-secondary" disabled={busy} onClick={() => setEditingStudent(null)}>Batal</MotionButton><MotionButton type="submit" className="staff-primary" disabled={busy}>{busy ? "Menyimpan…" : "Simpan perubahan"}</MotionButton></div>
      </form>
    </Dialog>

    <Dialog open={importOpen} title="Impor siswa dari Excel" variant="wide" className="student-excel-dialog" onClose={closeImport}>
      <div className="student-import-flow">
        <p>Impor daftar NISN dan nama ke satu kelas. Baris yang tidak tercantum di file tidak akan dihapus.</p>
        <div className="student-import-selects">
          <label>Tingkat<select value={importGradeId} onChange={event => { setImportGradeId(event.target.value); changeImportClassroom(""); }}><option value="">Pilih tingkat</option>{grades.map(grade => <option key={grade.id} value={grade.id}>{grade.name}</option>)}</select></label>
          <label>Kelas tujuan<select value={importClassroomId} disabled={!importGradeId} onChange={event => changeImportClassroom(event.target.value)}><option value="">Pilih kelas</option>{importClassrooms.map(classroom => <option key={classroom.id} value={classroom.id}>{classroom.name} · {classroom._count.students} siswa</option>)}</select></label>
        </div>
        <div className="student-template-row"><span>Gunakan template agar nama kolom dan format NISN sesuai.</span><MotionButton type="button" className="staff-secondary" disabled={!importClassroomId || importBusy} onClick={() => void downloadTemplate()}>Unduh template Excel</MotionButton></div>
        <label className="student-file-input">Pilih file Excel (.xlsx)<input ref={fileRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={!importClassroomId || importBusy} onChange={event => void previewFile(event.target.files?.[0])} /></label>
        {importBusy && <p role="status" className="staff-muted">{importPreview ? "Menyimpan daftar siswa…" : "Membaca file Excel…"}</p>}
        {importError && <p className="staff-error" role="alert">{importError}</p>}
        {importPreview && <section className="student-import-preview" aria-label="Pratinjau daftar siswa"><div><strong>{importPreview.validCount} baris valid</strong><span>{importPreview.issues.length} baris bermasalah</span></div>{importPreview.issues.length > 0 && <div className="student-import-issues" role="status">{importPreview.issues.map(issue => <p key={`${issue.row}-${issue.message}`}>Baris {issue.row}: {issue.message}</p>)}</div>}<div className="student-import-table-wrap"><table className="student-import-table"><thead><tr><th scope="col">NISN</th><th scope="col">Nama siswa</th></tr></thead><tbody>{importPreview.rows.slice(0, 15).map(row => <tr key={row.nisn}><td>{row.nisn}</td><td>{row.name}</td></tr>)}</tbody></table></div>{importPreview.rows.length > 15 && <small>15 dari {importPreview.rows.length} siswa ditampilkan.</small>}</section>}
        <div className="staff-dialog-actions"><MotionButton type="button" className="staff-secondary" disabled={importBusy} onClick={closeImport}>Batal</MotionButton><MotionButton type="button" className="staff-primary" disabled={importBusy || !importPreview?.rows.length || !importClassroomId} onClick={() => void saveImport()}>{importBusy ? "Memproses…" : `Simpan ${importPreview?.validCount ?? 0} siswa ke kelas`}</MotionButton></div>
      </div>
    </Dialog>

    <Dialog open={!!deleteTarget} title="Hapus siswa?" onClose={() => { if (!busy) setDeleteTarget(null); }}>
      {deleteTarget && <div className="student-delete-confirm"><p>Data ini akan dihapus dari daftar kelas:</p><strong>{deleteTarget.name}</strong><span>NISN {deleteTarget.nisn}</span><span>{deleteTarget.gradeLevelName} · {deleteTarget.classroomName}</span><div className="staff-dialog-actions"><MotionButton type="button" className="staff-secondary" disabled={busy} onClick={() => setDeleteTarget(null)}>Batal</MotionButton><MotionButton type="button" className="staff-danger" disabled={busy} onClick={() => void deleteStudent()}>{busy ? "Menghapus…" : "Hapus siswa"}</MotionButton></div></div>}
    </Dialog>
  </section>;
}
