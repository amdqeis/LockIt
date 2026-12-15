"use client";
import { MotionButton } from "@/components/MotionButton";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from "framer-motion";
import { Dialog } from "@/components/Dialog";
import { staffApi, staffSend } from "@/lib/staff-api";
import { queryCache } from "@/lib/data-cache";
import { motionTokens } from "@/lib/motion";
import { ListRowsSkeleton } from "@/components/skeletons";
import { ErrorText, Icon, message } from "./Dashboard";
import type { Teacher } from "./types";

type BulkTeacherRow = {
  id: string;
  fullName: string;
  email: string;
  password: string;
  error?: string;
};

let rowSeq = 1;
function makeEmptyRow(fullName = "", email = "", password = ""): BulkTeacherRow {
  return { id: `row-${rowSeq++}`, fullName, email, password };
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export function Teachers() {
  const reduce = useReducedMotion();
  const [teachers, setTeachers] = useState<Teacher[]>(() => {
    const initial = queryCache.get<{ data: Teacher[]; meta: { total: number; totalPages: number } }>(
      "/api/admin/teachers?page=1&limit=25"
    );
    return initial ? initial.data.data : [];
  });
  const [target, setTarget] = useState<Teacher | null>(null);
  const [mode, setMode] = useState<"create" | "edit" | "reset" | null>(null);
  const [createMode, setCreateMode] = useState<"single" | "bulk">("single");

  // Single / Edit / Reset fields
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [active, setActive] = useState(true);

  // Bulk fields
  const [sharedPassword, setSharedPassword] = useState("");
  const [perRowPassword, setPerRowPassword] = useState(false);
  const [bulkRows, setBulkRows] = useState<BulkTeacherRow[]>(() => [makeEmptyRow(), makeEmptyRow()]);
  const [bulkProgress, setBulkProgress] = useState<{ current: number; total: number } | null>(null);

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [totalPages, setTotalPages] = useState(0);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(() => {
    const initial = queryCache.get<{ data: Teacher[]; meta: { total: number; totalPages: number } }>(
      "/api/admin/teachers?page=1&limit=25"
    );
    return !initial;
  });
  const requestNumber = useRef(0);

  const load = useCallback(async (force = false) => {
    const request = ++requestNumber.current;
    const params = new URLSearchParams({ page: String(page), limit: "25" });
    if (query.trim()) params.set("search", query.trim());
    const cacheKey = `/api/admin/teachers?${params}`;
    const cached = queryCache.get<{ data: Teacher[]; meta: { total: number; totalPages: number } }>(cacheKey);
    if (!cached || force) {
      if (!teachers.length) setLoading(true);
    }
    try {
      const data = await queryCache.fetch<{ data: Teacher[]; meta: { total: number; totalPages: number } }>(
        cacheKey,
        () => staffApi<{ data: Teacher[]; meta: { total: number; totalPages: number } }>(cacheKey),
        60000
      );
      if (request === requestNumber.current) {
        setTeachers(data.data);
        setTotal(data.meta.total);
        setTotalPages(data.meta.totalPages);
        setError("");
      }
    } catch (e) {
      if (request === requestNumber.current) setError(message(e));
    } finally {
      if (request === requestNumber.current) setLoading(false);
    }
  }, [page, query, teachers.length]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 180);
    const counter = requestNumber;
    return () => {
      clearTimeout(timer);
      counter.current++;
    };
  }, [load]);

  function open(next: "create" | "edit" | "reset", t?: Teacher) {
    setTarget(t || null);
    setMode(next);
    setCreateMode("single");
    setName(t?.fullName || "");
    setEmail(t?.email || "");
    setPassword("");
    setActive(t?.isActive ?? true);
    setSharedPassword("");
    setPerRowPassword(false);
    setBulkRows([makeEmptyRow(), makeEmptyRow()]);
    setBulkProgress(null);
    setError("");
    setNotice("");
  }

  function updateRow(id: string, patch: Partial<BulkTeacherRow>) {
    setBulkRows((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...patch, error: undefined } : row))
    );
    setError("");
  }

  function addRow() {
    setBulkRows((rows) => [...rows, makeEmptyRow()]);
  }

  function removeRow(id: string) {
    setBulkRows((rows) => (rows.length <= 1 ? rows : rows.filter((row) => row.id !== id)));
  }

  async function saveBulk() {
    const filled = bulkRows.filter(
      (row) => row.fullName.trim() || row.email.trim() || (perRowPassword && row.password)
    );
    if (!filled.length) {
      setError("Isi minimal satu akun guru.");
      return;
    }

    if (!perRowPassword && sharedPassword.length < 8) {
      setError("Password awal bersama minimal 8 karakter.");
      return;
    }

    const seenEmails = new Set<string>();
    let hasValidationError = false;
    const validated = bulkRows.map((row) => {
      const isFilled = Boolean(
        row.fullName.trim() || row.email.trim() || (perRowPassword && row.password)
      );
      if (!isFilled) return { ...row, error: undefined };

      const normalizedEmail = row.email.trim().toLowerCase();
      let rowError: string | undefined;
      if (row.fullName.trim().length < 2) {
        rowError = "Nama minimal 2 karakter";
      } else if (!isEmailLike(normalizedEmail)) {
        rowError = "Format email tidak valid";
      } else if (seenEmails.has(normalizedEmail)) {
        rowError = "Email duplikat di daftar";
      } else if (perRowPassword && row.password.length < 8) {
        rowError = "Password minimal 8 karakter";
      }
      seenEmails.add(normalizedEmail);
      if (rowError) hasValidationError = true;
      return { ...row, error: rowError };
    });

    if (hasValidationError) {
      setBulkRows(validated);
      setError("Periksa baris yang ditandai merah sebelum melanjutkan.");
      return;
    }

    setBusy(true);
    setError("");
    setBulkProgress({ current: 0, total: filled.length });

    let createdCount = 0;
    const failedRows: BulkTeacherRow[] = [];

    for (let index = 0; index < filled.length; index++) {
      const row = filled[index];
      setBulkProgress({ current: index + 1, total: filled.length });
      try {
        await staffSend("/api/admin/teachers", "POST", {
          fullName: row.fullName.trim(),
          email: row.email.trim(),
          password: perRowPassword ? row.password : sharedPassword,
          role: "TEACHER",
        });
        createdCount++;
      } catch (err) {
        failedRows.push({ ...row, error: message(err) });
      }
    }

    setBusy(false);
    setBulkProgress(null);

    if (createdCount > 0) {
      queryCache.invalidate("/api/admin/teachers");
      if (page !== 1) setPage(1);
      else await load(true);
    }

    if (failedRows.length === 0) {
      setNotice(`${createdCount} akun guru berhasil dibuat.`);
      setMode(null);
    } else {
      setBulkRows(failedRows);
      setError(
        createdCount > 0
          ? `${createdCount} akun berhasil dibuat, ${failedRows.length} gagal dan perlu diperbaiki.`
          : "Gagal membuat akun. Periksa keterangan pada tiap baris."
      );
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (mode === "create" && createMode === "bulk") {
      await saveBulk();
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (mode === "create") {
        await staffSend("/api/admin/teachers", "POST", { fullName: name, email, password, role: "TEACHER" });
      } else if (mode === "edit" && target) {
        await staffSend(`/api/admin/teachers/${target.id}`, "PUT", { fullName: name, email, isActive: active });
      } else if (mode === "reset" && target) {
        await staffSend(`/api/admin/teachers/${target.id}/reset-password`, "POST", { newPassword: password });
      }
      setNotice(mode === "reset" ? "Password berhasil direset." : "Data guru berhasil disimpan.");
      setMode(null);
      queryCache.invalidate("/api/admin/teachers");
      if (mode === "create" && page !== 1) setPage(1);
      else await load(true);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const filledBulkCount = bulkRows.filter(
    (row) => row.fullName.trim().length > 0 || row.email.trim().length > 0
  ).length;

  return (
    <>
      <div className="staff-section-head">
        <div>
          <h2>Manajemen guru</h2>
          <p>Kelola akun yang dapat membuat dan memantau ujian.</p>
        </div>
        <MotionButton className="staff-primary" onClick={() => open("create")}>
          <Icon name="plus" size={16} /> Tambah guru
        </MotionButton>
      </div>
      {notice && <p role="status">{notice}</p>}
      <ErrorText error={!mode ? error : ""} />
      <input
        className="staff-search"
        aria-label="Cari guru"
        placeholder="Cari nama atau email"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setPage(1);
        }}
      />
      {loading && !teachers.length ? (
        <ListRowsSkeleton label="Memuat daftar guru..." />
      ) : teachers.length ? (
        <>
          <div className="staff-list">
            {teachers.map((t) => (
              <div className="staff-row staff-exam-row" key={t.id}>
                <span>
                  <strong>{t.fullName}</strong>
                  <small>
                    {t.email} · {t.role === "ADMIN" ? "Administrator" : "Guru"}
                  </small>
                </span>
                <span className="staff-status">{t.isActive ? "Aktif" : "Nonaktif"}</span>
                <div className="staff-row-actions">
                  <MotionButton onClick={() => open("edit", t)}>Edit</MotionButton>
                  <MotionButton onClick={() => open("reset", t)}>Reset password</MotionButton>
                </div>
              </div>
            ))}
          </div>
          <nav className="staff-pagination" aria-label="Halaman guru">
            <span>
              Halaman {page} dari {totalPages} · {total} akun
            </span>
            <div>
              <MotionButton className="staff-secondary" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>
                Sebelumnya
              </MotionButton>
              <MotionButton
                className="staff-secondary"
                disabled={page >= totalPages}
                onClick={() => setPage((value) => value + 1)}
              >
                Berikutnya
              </MotionButton>
            </div>
          </nav>
        </>
      ) : (
        <div className="staff-empty">
          <h3>{query ? "Guru tidak ditemukan" : "Belum ada data guru"}</h3>
          <p>{query ? "Coba kata pencarian lain." : "Tambahkan akun guru untuk mulai bekerja bersama."}</p>
        </div>
      )}

      <Dialog
        open={!!mode}
        title={mode === "create" ? "Tambah guru" : mode === "edit" ? "Ubah guru" : "Reset password"}
        onClose={() => {
          if (!busy) setMode(null);
        }}
      >
        <form className="staff-form" onSubmit={save} noValidate={mode === "create" && createMode === "bulk"}>
          {mode === "create" && (
            <LayoutGroup id="teacher-create-tabs">
              <div className="teacher-mode-tabs" role="tablist" aria-label="Mode tambah guru">
                {(
                  [
                    { id: "single", label: "Satu akun" },
                    { id: "bulk", label: "Banyak sekaligus" },
                  ] as const
                ).map((tab) => {
                  const isActive = createMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      disabled={busy}
                      className={`teacher-mode-tab${isActive ? " is-active" : ""}`}
                      onClick={() => {
                        setCreateMode(tab.id);
                        setError("");
                      }}
                    >
                      {isActive && (
                        <motion.span
                          layoutId={reduce ? undefined : "teacher-create-pill"}
                          className="teacher-mode-pill"
                          transition={motionTokens.navSpring}
                        />
                      )}
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            </LayoutGroup>
          )}

          {mode === "create" ? (
            <AnimatePresence mode="wait" initial={false}>
              {createMode === "single" ? (
                <motion.div
                  key="single"
                  className="teacher-mode-panel"
                  initial={reduce ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4 }}
                  transition={{ duration: reduce ? 0 : motionTokens.fast, ease: motionTokens.ease }}
                >
                  <label>
                    Nama lengkap
                    <input required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
                  </label>
                  <label>
                    Email
                    <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                  </label>
                  <label>
                    Password awal
                    <input
                      required
                      minLength={8}
                      type="password"
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                </motion.div>
              ) : (
                <motion.div
                  key="bulk"
                  className="teacher-mode-panel"
                  initial={reduce ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4 }}
                  transition={{ duration: reduce ? 0 : motionTokens.fast, ease: motionTokens.ease }}
                >
                  <div className="teacher-bulk-pw-group">
                    <div className="teacher-bulk-label-row">
                      <label htmlFor="bulk-shared-password">Password awal</label>
                      <label className="teacher-bulk-toggle">
                        <input
                          type="checkbox"
                          checked={perRowPassword}
                          disabled={busy}
                          onChange={(e) => {
                            setPerRowPassword(e.target.checked);
                            setError("");
                          }}
                        />
                        <span>Berbeda per baris</span>
                      </label>
                    </div>
                    {!perRowPassword && (
                      <input
                        id="bulk-shared-password"
                        type="password"
                        autoComplete="new-password"
                        placeholder="Minimal 8 karakter (untuk semua akun)"
                        value={sharedPassword}
                        disabled={busy}
                        onChange={(e) => {
                          setSharedPassword(e.target.value);
                          setError("");
                        }}
                      />
                    )}
                  </div>

                  <div className="teacher-bulk-list-head">
                    <span>Daftar akun</span>
                  </div>

                  <div className="teacher-bulk-rows">
                    <AnimatePresence initial={false}>
                      {bulkRows.map((row) => (
                        <motion.div
                          key={row.id}
                          layout={reduce ? undefined : "position"}
                          className="teacher-bulk-row-wrap"
                          initial={reduce ? false : { opacity: 0, y: -6, scale: 0.985 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={reduce ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
                          transition={{ duration: reduce ? 0 : 0.18, ease: motionTokens.ease }}
                        >
                          <div className={`teacher-bulk-row${perRowPassword ? " has-pw" : ""}`}>
                            <input
                              aria-label="Nama lengkap"
                              placeholder="Nama lengkap"
                              value={row.fullName}
                              disabled={busy}
                              aria-invalid={!!row.error}
                              onChange={(e) => updateRow(row.id, { fullName: e.target.value })}
                            />
                            <input
                              aria-label="Email"
                              type="email"
                              placeholder="email@sekolah.sch.id"
                              value={row.email}
                              disabled={busy}
                              aria-invalid={!!row.error}
                              onChange={(e) => updateRow(row.id, { email: e.target.value })}
                            />
                            {perRowPassword && (
                              <input
                                aria-label="Password awal"
                                type="password"
                                autoComplete="new-password"
                                placeholder="Password"
                                value={row.password}
                                disabled={busy}
                                aria-invalid={!!row.error}
                                onChange={(e) => updateRow(row.id, { password: e.target.value })}
                              />
                            )}
                            <button
                              type="button"
                              className="teacher-bulk-remove"
                              aria-label="Hapus baris"
                              disabled={busy || bulkRows.length <= 1}
                              onClick={() => removeRow(row.id)}
                            >
                              ×
                            </button>
                          </div>
                          {row.error && (
                            <p className="staff-error teacher-bulk-row-error" role="alert">
                              {row.error}
                            </p>
                          )}
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </div>

                  <button
                    type="button"
                    className="teacher-bulk-add"
                    disabled={busy}
                    onClick={addRow}
                  >
                    <Icon name="plus" size={13} /> Tambah baris
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          ) : mode === "edit" ? (
            <>
              <label>
                Nama lengkap
                <input required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label>
                Email
                <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              </label>
              <label className="staff-check">
                <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
                Akun aktif
              </label>
            </>
          ) : (
            <>
              <p>Atur password baru untuk {target?.fullName}.</p>
              <label>
                Password baru
                <input
                  required
                  minLength={8}
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
            </>
          )}

          <ErrorText error={error} />
          <div className="staff-dialog-actions">
            <MotionButton type="button" className="staff-secondary" disabled={busy} onClick={() => setMode(null)}>
              Batal
            </MotionButton>
            <MotionButton className="staff-primary" disabled={busy}>
              {busy
                ? bulkProgress
                  ? `Membuat ${bulkProgress.current}/${bulkProgress.total}…`
                  : "Menyimpan…"
                : mode === "create" && createMode === "bulk"
                  ? `Buat ${filledBulkCount || 0} akun`
                  : "Simpan"}
            </MotionButton>
          </div>
        </form>
      </Dialog>
    </>
  );
}
