"use client";

import { useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { Dialog } from "@/components/Dialog";
import { MotionButton } from "@/components/MotionButton";
import { staffSend } from "@/lib/staff-api";

type Grade = { id: string; name: string };
type Classroom = { id: string; name: string; gradeLevelId: string };
type Entry = { key: number; nisn: string; name: string; gradeId: string; classId: string; unknownGrade?: string; unknownClass?: string };
type SaveResult = { added: number; skipped: number };

const LIMIT = 5000;
const PAGE_SIZE = 25;
const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const hasData = (row: Entry) => Boolean(row.nisn.trim() || row.name.trim() || row.unknownGrade || row.unknownClass);

function readClipboardTable(text: string) {
  const table: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"' && quoted) {
      if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else {
        quoted = false;
      }
    } else if (char === '"' && !cell) {
      quoted = true;
    } else if (!quoted && (char === "\t" || char === "\n")) {
      row.push(cell.trim());
      cell = "";
      if (char === "\n") {
        if (row.some(Boolean)) table.push(row);
        row = [];
      }
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) table.push(row);

  const header = table[0]?.map(normalize);
  if (header?.[0] === "nisn" && ["nama", "nama siswa"].includes(header[1])) table.shift();
  return table;
}

function validate(row: Entry) {
  return {
    nisn: /^\d{10}$/.test(row.nisn.trim()) ? "" : "NISN harus 10 angka.",
    name: row.name.trim().length >= 2 && row.name.trim().length <= 100 ? "" : "Nama harus berisi 2–100 karakter.",
    grade: row.gradeId ? "" : "Pilih tingkat yang terdaftar.",
    classroom: row.classId ? "" : "Pilih kelas yang terdaftar.",
  };
}

export function StudentEntryGrid({ grades, classrooms, gradeId, classId, onClose, onSaved }: {
  grades: Grade[];
  classrooms: Classroom[];
  gradeId: string;
  classId: string;
  onClose: () => void;
  onSaved: (result: SaveResult) => void;
}) {
  const nextKey = useRef(1);
  const [rows, setRows] = useState<Entry[]>([{ key: 0, nisn: "", name: "", gradeId, classId }]);
  const [page, setPage] = useState(0);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pageCount = Math.ceil(rows.length / PAGE_SIZE);
  const count = rows.filter(hasData).length;
  const start = page * PAGE_SIZE;

  function change(key: number, patch: Partial<Entry>) {
    setRows(current => current.map(row => row.key === key ? { ...row, ...patch } : row));
    setError("");
  }

  function addRow() {
    if (rows.length >= LIMIT) return;
    const row = { key: nextKey.current++, nisn: "", name: "", gradeId, classId };
    setRows([...rows, row]);
    setPage(Math.floor(rows.length / PAGE_SIZE));
  }

  function removeRow(index: number) {
    const remaining = rows.filter((_, rowIndex) => rowIndex !== index);
    setRows(remaining);
    setPage(Math.min(page, Math.ceil(remaining.length / PAGE_SIZE) - 1));
    setError("");
  }

  function paste(event: ClipboardEvent, index: number) {
    const text = event.clipboardData.getData("text/plain").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!/[\t\n]/.test(text)) return;
    event.preventDefault();
    const cells = readClipboardTable(text);
    if (!cells.length) return;
    if (cells.some(row => row.slice(4).some(Boolean))) {
      setError("Salin maksimal empat kolom dengan urutan NISN, Nama siswa, Tingkat, dan Kelas.");
      return;
    }

    const target = rows[index];
    const replace = hasData(target) ? 0 : 1;
    const offset = index + (replace ? 0 : 1);
    if (rows.length - replace + cells.length > LIMIT) {
      setError("Maksimal 5.000 baris dalam satu kali penyimpanan.");
      return;
    }

    const pasted = cells.map(([nisn = "", name = "", gradeName = "", className = ""]) => {
      const selectedGrade = gradeName ? grades.find(grade => normalize(grade.name) === normalize(gradeName))?.id || "" : target.gradeId;
      const selectedClass = className
        ? classrooms.find(classroom => classroom.gradeLevelId === selectedGrade && normalize(classroom.name) === normalize(className))?.id || ""
        : !gradeName || selectedGrade === target.gradeId ? target.classId : "";
      return {
        key: nextKey.current++, nisn, name, gradeId: selectedGrade, classId: selectedClass,
        unknownGrade: gradeName && !selectedGrade ? gradeName : undefined,
        unknownClass: className && !selectedClass ? className : undefined,
      };
    });
    setRows([...rows.slice(0, offset), ...pasted, ...rows.slice(offset + replace)]);
    setPage(Math.floor(offset / PAGE_SIZE));
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!count || busy) return;
    setChecked(true);
    const invalid = rows.findIndex(row => hasData(row) && Object.values(validate(row)).some(Boolean));
    if (invalid >= 0) {
      setPage(Math.floor(invalid / PAGE_SIZE));
      setError(`Periksa data di baris ${invalid + 1} sebelum menyimpan.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const students = rows.filter(hasData).map(row => ({ nisn: row.nisn.trim(), name: row.name.trim(), classroomId: row.classId }));
      onSaved(await staffSend<SaveResult>("/api/admin/students", "POST", { students }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Daftar siswa gagal disimpan.");
      setBusy(false);
    }
  }

  return <Dialog open title="Tambah siswa" variant="wide" className="student-excel-dialog" onClose={() => { if (!busy) onClose(); }}>
    <form className="student-import-flow" onSubmit={event => void save(event)}>
      <p id="student-entry-help">Isi tabel atau tempel dari Excel dengan urutan NISN, Nama siswa, Tingkat, dan Kelas. Tempel mulai dari sel NISN.</p>
      <fieldset className="student-entry-fields" disabled={busy}>
        <div className="student-import-table-wrap" role="region" aria-label="Tabel tambah siswa" tabIndex={0}>
          <table className="student-import-table student-entry-table" aria-describedby="student-entry-help">
            <thead><tr><th scope="col">Baris</th><th scope="col">NISN</th><th scope="col">Nama siswa</th><th scope="col">Tingkat</th><th scope="col">Kelas</th><th scope="col">Aksi</th></tr></thead>
            <tbody>{rows.slice(start, start + PAGE_SIZE).map((row, position) => {
              const index = start + position;
              const number = index + 1;
              const errors = checked && hasData(row) ? validate(row) : null;
              return <tr key={row.key} onPaste={event => paste(event, index)}>
                <th scope="row">{number}</th>
                <td><input aria-label={`NISN baris ${number}`} inputMode="numeric" autoComplete="off" value={row.nisn} aria-invalid={!!errors?.nisn} onChange={event => change(row.key, { nisn: event.target.value })} />{errors?.nisn && <small>{errors.nisn}</small>}</td>
                <td><input aria-label={`Nama siswa baris ${number}`} autoComplete="off" value={row.name} aria-invalid={!!errors?.name} onChange={event => change(row.key, { name: event.target.value })} />{errors?.name && <small>{errors.name}</small>}</td>
                <td><select aria-label={`Tingkat baris ${number}`} value={row.gradeId} aria-invalid={!!(row.unknownGrade || errors?.grade)} onChange={event => change(row.key, { gradeId: event.target.value, classId: "", unknownGrade: undefined, unknownClass: undefined })}><option value="">{row.unknownGrade ? `Tidak ditemukan: ${row.unknownGrade}` : "Pilih tingkat"}</option>{grades.map(grade => <option key={grade.id} value={grade.id}>{grade.name}</option>)}</select>{errors?.grade && <small>{errors.grade}</small>}</td>
                <td><select aria-label={`Kelas baris ${number}`} value={row.classId} disabled={!row.gradeId} aria-invalid={!!(row.unknownClass || errors?.classroom)} onChange={event => change(row.key, { classId: event.target.value, unknownClass: undefined })}><option value="">{row.unknownClass ? `Tidak ditemukan: ${row.unknownClass}` : "Pilih kelas"}</option>{classrooms.filter(classroom => classroom.gradeLevelId === row.gradeId).map(classroom => <option key={classroom.id} value={classroom.id}>{classroom.name}</option>)}</select>{errors?.classroom && <small>{errors.classroom}</small>}</td>
                <td><button type="button" className="action-link student-delete-link" disabled={rows.length === 1} onClick={() => removeRow(index)} aria-label={`Hapus baris ${number}`}>Hapus</button></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <div className="student-entry-controls">
          <button type="button" className="staff-secondary" onClick={addRow} disabled={rows.length >= LIMIT}>Tambah baris</button>
          {pageCount > 1 && <nav className="staff-pagination" aria-label="Halaman tabel tambah siswa"><span>Halaman {page + 1} dari {pageCount}</span><div><button type="button" className="staff-secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Sebelumnya</button><button type="button" className="staff-secondary" disabled={page + 1 === pageCount} onClick={() => setPage(page + 1)}>Berikutnya</button></div></nav>}
        </div>
      </fieldset>
      {error && <p className="staff-error" role="alert">{error}</p>}
      <div className="staff-dialog-actions">
        <MotionButton type="button" className="staff-secondary" disabled={busy} onClick={onClose}>Batal</MotionButton>
        <MotionButton type="submit" className="staff-primary" disabled={!count || busy}>{busy ? "Menyimpan…" : `Simpan ${count} siswa`}</MotionButton>
      </div>
    </form>
  </Dialog>;
}
