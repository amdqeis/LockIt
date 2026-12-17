"use client";
import { MotionButton } from "@/components/MotionButton";
import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { staffSend, staffApi } from "@/lib/staff-api";
import { prefetchRouteAndData } from "@/lib/prefetch";
import type { Teacher } from "@/components/dashboard/types";
import "../dashboard/dashboard.css";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (typeof document !== "undefined" && document.cookie.includes("hasTeacherSession=1")) {
      staffApi<Teacher>("/api/auth/me")
        .then(() => {
          prefetchRouteAndData("/dashboard", router);
          router.replace("/dashboard");
        })
        .catch(() => {});
    }
  }, [router]);

  async function submit(e: FormEvent) {
    e.preventDefault(); setError(""); setBusy(true);
    try {
      await staffSend("/api/auth/login", "POST", { email, password, rememberMe });
      prefetchRouteAndData("/dashboard", router);
      router.replace("/dashboard");
    }
    catch (err) { setError(err instanceof Error ? err.message : "Gagal masuk."); }
    finally { setBusy(false); }
  }
  return <main className="staff-login"><motion.div className="staff-login-panel" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: .32 }}>
    <Image src="/eduquas-logo.png" alt="EduQuas" width={126} height={32} className="staff-logo" />
    <h1>Login sebagai guru</h1>
    <form onSubmit={submit} className="staff-form">
      <label>Email<input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} /></label>
      <label>Password<div className="staff-login-password"><input type={showPassword ? "text" : "password"} autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} /><button type="button" className="staff-password-toggle" aria-label={showPassword ? "Sembunyikan password" : "Tampilkan password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{showPassword ? <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></> : <><path d="m3 3 18 18" /><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.9 5.2A10.7 10.7 0 0 1 12 5c6.4 0 10 7 10 7a14.8 14.8 0 0 1-3.1 3.8" /><path d="M6.2 6.2C3.5 8 2 12 2 12s3.6 7 10 7a10.8 10.8 0 0 0 3.1-.5" /></>}</svg></button></div></label>
      <label className="staff-check">
        <input type="checkbox" checked={rememberMe} onChange={e => setRememberMe(e.target.checked)} />
        <span>Ingat saya</span>
      </label>
      {error && <p className="staff-error" role="alert">{error}</p>}
      <MotionButton className="staff-primary" disabled={busy}>{busy ? "Memproses…" : "Masuk"}</MotionButton>
    </form>
    <Link className="entry-switch-link" href="/">Bukan guru? Masukkan kode ujian</Link>
  </motion.div></main>;
}
