import { loadEnvConfig } from "@next/env";
loadEnvConfig(process.cwd());

import { createServer } from "http";
import { parse } from "url";
import next from "next";
import { Server as SocketIOServer } from "socket.io";
import { verifyAccessToken, verifyStudentSessionToken, hashStudentToken } from "./src/lib/auth";
import { prisma } from "./src/lib/prisma";
import { CLIENT_IP_HEADER, checkRateLimit, resolveClientIp } from "./src/lib/rate-limit";
import { rescheduleActiveExamsOnBoot, cleanupExpiredTokens } from "./src/lib/scheduler";
import { hashBrowserToken } from "./src/lib/browser-identity";
import { logger } from "./src/lib/logger";
import { RESUMABLE_STUDENT_STATUSES } from "./src/lib/student-session";
import { handleSubmitNodeAdapter } from "./src/services/exam-submission";
import { startGradingWorker } from "./src/services/grading-queue";
import { recordSocketHeartbeat, sweepStaleStudentPresence } from "./src/services/student-heartbeat";

const dev = process.env.NODE_ENV !== "production";
const hostname = "localhost";
const port = parseInt(process.env.PORT || "3001", 10);
const trustedProxyHops = Number(process.env.EDUQUAS_TRUST_PROXY_HOPS ?? (dev ? "0" : "1"));
if (!Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 0) {
  throw new Error("EDUQUAS_TRUST_PROXY_HOPS must be a non-negative integer");
}

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

type RuntimeGlobals = typeof globalThis & {
  studentLastHeartbeat?: Map<string, number>;
  io?: SocketIOServer;
  __eduquasPresenceSweepTimer?: NodeJS.Timeout;
};
const runtime = globalThis as RuntimeGlobals;

// In-memory heartbeat tracker: studentId -> last timestamp
const studentLastHeartbeat = (runtime.studentLastHeartbeat ??= new Map<string, number>());

function readCookieValue(cookieHeader: string, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

app.prepare().then(async () => {
  let activeAdmissions = 0;
  const httpServer = createServer(async (req, res) => {
    req.headers[CLIENT_IP_HEADER] = resolveClientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress, trustedProxyHops);

    const rawUrl = req.url || "";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    if (req.method === "POST" && pathname === "/api/exam-session/submit") {
      await handleSubmitNodeAdapter(req, res);
      return;
    }

    const admission = req.method === "POST" && /^\/api\/join(?:\/validate|\/check-nisn)?(?:\?|$)/.test(rawUrl);
    if (admission) {
      if (activeAdmissions >= 32) {
        res.writeHead(429, { "Content-Type": "application/json", "Cache-Control": "private, no-store", "Retry-After": "1" });
        res.end(JSON.stringify({ success: false, error: { code: "TOO_MANY_REQUESTS", message: "Sedang menunggu giliran masuk.", details: { reason: "capacity", retryAfter: 1 } } }));
        return;
      }
      activeAdmissions += 1;
    }

    try {
      const parsedUrl = parse(req.url!, true);
      await handle(req, res, parsedUrl);
    } catch (err) {
      logger.error("Error occurred handling request", { url: req.url, err: err instanceof Error ? err.name : "UnknownError" });
      res.statusCode = 500;
      res.end("internal server error");
    } finally {
      if (admission) activeAdmissions -= 1;
    }
  });

  // CRIT-02: Batasi origin Socket.IO — jangan pernah gunakan "*"
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
    : ["http://localhost:3000", "http://localhost:3002"];

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  // Attach global io instance so API Route Handlers can emit events
  runtime.io = io;

  // ─── NAMESPACE: /teacher-dashboard ──────────────────────────────────────────
  const teacherNs = io.of("/teacher-dashboard");

  teacherNs.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers?.cookie || "";
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace("Bearer ", "") ||
        readCookieValue(cookieHeader, "accessToken");

      if (!token) {
        return next(new Error("Token autentikasi guru wajib disertakan"));
      }

      const payload = verifyAccessToken(token);
      if (!payload) {
        return next(new Error("Token tidak valid atau kedaluwarsa"));
      }

      const teacher = await prisma.teacher.findUnique({
        where: { id: payload.teacherId },
        select: { id: true, role: true, isActive: true, sessionVersion: true },
      });
      if (!teacher || !teacher.isActive || !payload.sessionVersion || teacher.sessionVersion !== payload.sessionVersion) {
        return next(new Error("Token tidak valid atau sesi dibatalkan"));
      }

      socket.data.teacher = { ...payload, role: teacher.role, sessionVersion: teacher.sessionVersion };
      next();
    } catch {
      next(new Error("Autentikasi gagal"));
    }
  });

  teacherNs.on("connection", (socket) => {
    const teacher = socket.data.teacher;
    logger.info("Teacher socket connected", { teacherId: teacher.teacherId, socketId: socket.id });

    socket.on("join_exam_dashboard", async (data: { examId?: unknown }) => {
      try {
        const examId = typeof data?.examId === "string" ? data.examId.trim() : "";
        if (!examId) {
          socket.emit("error", { message: "ID ujian tidak valid" });
          return;
        }
        const freshTeacher = await prisma.teacher.findUnique({
          where: { id: teacher.teacherId },
          select: { isActive: true, sessionVersion: true, role: true },
        });
        if (!freshTeacher || !freshTeacher.isActive || freshTeacher.sessionVersion !== teacher.sessionVersion) {
          socket.emit("error", { message: "Sesi telah berakhir" });
          socket.disconnect(true);
          return;
        }
        const exam = await prisma.exam.findUnique({
          where: { id: examId },
          select: { id: true, teacherId: true },
        });

        if (!exam) {
          socket.emit("error", { message: "Ujian tidak ditemukan" });
          return;
        }
        if (process.env.EDUQUAS_STRICT_EXAM_OWNERSHIP === "1" && freshTeacher.role !== "ADMIN" && exam.teacherId !== teacher.teacherId) {
          socket.emit("error", { message: "Tidak memiliki akses ke ujian ini" });
          return;
        }

        socket.join(`exam:${examId}`);
        logger.info("Teacher joined exam dashboard room", { teacherId: teacher.teacherId, examId });
        socket.emit("joined_exam_dashboard", { examId, message: "Berhasil terhubung ke dashboard ujian" });
      } catch (err: any) {
        // HIGH-03: Jangan bocorkan detail error internal ke client
        const msg =
          process.env.NODE_ENV === "production" ? "Gagal bergabung ke dashboard" : err.message;
        socket.emit("error", { message: msg });
      }
    });

    socket.on("leave_exam_dashboard", (data: { examId?: unknown }) => {
      try {
        if (typeof data?.examId === "string" && data.examId.trim()) {
          socket.leave(`exam:${data.examId.trim()}`);
        }
      } catch {
        // Ignore invalid leave payloads
      }
    });

    socket.on("disconnect", () => {
      logger.info("Teacher socket disconnected", { teacherId: teacher.teacherId, socketId: socket.id });
    });
  });

  // ─── NAMESPACE: /student-session ───────────────────────────────────────────
  const studentNs = io.of("/student-session");

  studentNs.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers?.cookie || "";
      const token =
        socket.handshake.auth?.token ||
        readCookieValue(cookieHeader, "studentSession");
      if (!token) {
        return next(new Error("Token sesi peserta wajib disertakan"));
      }

      const payload = verifyStudentSessionToken(token);
      if (!payload) {
        return next(new Error("Sesi ujian tidak valid atau telah kedaluwarsa"));
      }

      // LOW-04: Lookup dengan hash — JWT asli tidak digunakan untuk query DB
      const tokenHash = hashStudentToken(token);
      const student = await prisma.student.findFirst({
        where: {
          id: payload.studentId,
          sessionTokenHash: tokenHash,
        },
        select: {
          id: true,
          examId: true,
          nisn: true,
          name: true,
          status: true,
          isLocked: true,
          browserIdentityId: true,
          exam: { select: { status: true, endTime: true } },
        },
      });

      if (!student) {
        return next(new Error("Sesi peserta tidak ditemukan"));
      }

      if (student.browserIdentityId) {
        const browserToken = readCookieValue(cookieHeader, "studentBrowser");
        const browser = browserToken
          ? await prisma.browserIdentity.findUnique({
              where: { tokenHash: hashBrowserToken(browserToken) },
              select: { id: true, expiresAt: true },
            })
          : null;
        if (!browser || browser.expiresAt.getTime() <= Date.now() || browser.id !== student.browserIdentityId) {
          return next(new Error("Sesi NISN ini terikat ke browser lain"));
        }
        const lease = await prisma.studentBrowserLease.findUnique({
          where: { nisn: student.nisn },
          select: { ownerBrowserId: true, studentId: true },
        });
        if (!lease || lease.ownerBrowserId !== browser.id || (lease.studentId && lease.studentId !== student.id)) {
          return next(new Error("Sesi NISN ini telah dipindahkan ke browser lain"));
        }
      }

      if (["submitted", "kicked", "rejected"].includes(student.status)) {
        return next(new Error("Sesi ujian tidak lagi tersedia"));
      }
      if (!RESUMABLE_STUDENT_STATUSES.includes(student.status)) {
        return next(new Error("Sesi peserta tidak lagi aktif"));
      }
      if (!["draft", "active"].includes(student.exam.status) || (student.exam.endTime && student.exam.endTime.getTime() <= Date.now())) {
        return next(new Error("Ujian tidak sedang berlangsung"));
      }

      socket.data.student = student;
      socket.data.studentTokenHash = tokenHash;
      next();
    } catch {
      next(new Error("Autentikasi peserta gagal"));
    }
  });

  studentNs.on("connection", (socket) => {
    const student = socket.data.student;
    logger.info("Student socket connected", { studentId: student.id, examId: student.examId, socketId: socket.id });

    studentLastHeartbeat.set(student.id, Date.now());

    // Enforce single active socket per student by disconnecting stale sockets before joining
    studentNs.in(`student:${student.id}`).disconnectSockets(false);
    // Join student specific room and exam room
    socket.join(`student:${student.id}`);
    socket.join(`exam:${student.examId}`);

    // Notify teacher dashboard of online presence
    void prisma.student.findUnique({ where: { id: student.id }, select: { id: true, name: true, nisn: true, status: true, isLocked: true } })
      .then((current) => {
        if (!current) return;
        teacherNs.to(`exam:${student.examId}`).emit("student_presence", {
          studentId: current.id, name: current.name, nisn: current.nisn,
          status: current.status, isLocked: current.isLocked, lastSeen: new Date().toISOString(),
        });
      }).catch(() => {});

    // Heartbeat listener (rate-limited fallback; main heartbeat uses HTTP endpoint)
    socket.on("heartbeat", async () => {
      try {
        const row = await recordSocketHeartbeat(student.id, socket.data.studentTokenHash);
        if (!row) {
          const current = await prisma.student.findUnique({
            where: { id: student.id },
            select: { status: true, sessionTokenHash: true, exam: { select: { status: true, endTime: true } } },
          });
          if (!current || current.sessionTokenHash !== socket.data.studentTokenHash) {
            socket.emit("session_unavailable", { message: "Sesi ini telah dipindahkan ke browser lain." });
          } else {
            socket.emit("session_unavailable", { message: "Sesi ujian tidak lagi aktif." });
          }
          socket.disconnect(true);
          return;
        }
        studentLastHeartbeat.set(student.id, row.serverTime.getTime());
        teacherNs.to(`exam:${row.examId}`).emit("student_presence", {
          studentId: row.studentId,
          name: row.name,
          nisn: row.nisn,
          status: row.status,
          isLocked: row.isLocked,
          lastSeen: row.serverTime.toISOString(),
        });
      } catch (err) {
        logger.error("Socket heartbeat reconciliation failed", {
          studentId: student.id,
          err: err instanceof Error ? err.name : "UnknownError",
        });
      }
    });

    socket.on("disconnect", () => {
      logger.info("Student socket disconnected", { studentId: student.id, socketId: socket.id });
    });
  });

  // ─── BACKGROUND PRESENCE SWEEP (45s DB presence, check every 10s) ──────────
  if (!runtime.__eduquasPresenceSweepTimer) {
    runtime.__eduquasPresenceSweepTimer = setInterval(() => {
      void sweepStaleStudentPresence(io);
    }, 10_000);
    runtime.__eduquasPresenceSweepTimer.unref();
  }

  // Keep-alive timeout above common reverse-proxy defaults to avoid ECONNRESET races.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  httpServer.listen({ port, host: process.env.EDUQUAS_BIND_HOST || undefined, backlog: 2048 }, () => {
    logger.info("Server ready", { hostname, port });
    logger.info("Socket.IO namespaces ready", { namespaces: ["/teacher-dashboard", "/student-session"] });
  });

  // ─── RE-SCHEDULE ACTIVE EXAMS & CLEANUP ON BOOT (Background) ─────────────────
  startGradingWorker(io);
  rescheduleActiveExamsOnBoot(io).catch((err) => {
    logger.error("Boot error rescheduling active exams", { err: err instanceof Error ? err.name : "UnknownError" });
  });

  cleanupExpiredTokens().catch((err) => {
    logger.error("Boot error cleaning up expired tokens", { err: err instanceof Error ? err.name : "UnknownError" });
  });
});
