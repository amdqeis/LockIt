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
import { startGradingWorker } from "./src/services/grading-queue";

const dev = process.env.NODE_ENV !== "production";
const hostname = "localhost";
const port = parseInt(process.env.PORT || "3001", 10);
const trustedProxyHops = Number(process.env.EDUQUAS_TRUST_PROXY_HOPS ?? (dev ? "0" : "1"));
if (!Number.isSafeInteger(trustedProxyHops) || trustedProxyHops < 0) {
  throw new Error("EDUQUAS_TRUST_PROXY_HOPS must be a non-negative integer");
}

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

// In-memory heartbeat tracker: studentId -> last timestamp
const studentLastHeartbeat = new Map<string, number>();
(globalThis as any).studentLastHeartbeat = studentLastHeartbeat;

app.prepare().then(async () => {
  const httpServer = createServer(async (req, res) => {
    req.headers[CLIENT_IP_HEADER] = resolveClientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress, trustedProxyHops);

    try {
      const parsedUrl = parse(req.url!, true);
      await handle(req, res, parsedUrl);
    } catch (err) {
      console.error("Error occurred handling", req.url, err);
      res.statusCode = 500;
      res.end("internal server error");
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
    pingInterval: 10000,
    pingTimeout: 5000,
  });

  // Attach global io instance so API Route Handlers can emit events
  (globalThis as any).io = io;

  // ─── NAMESPACE: /teacher-dashboard ──────────────────────────────────────────
  const teacherNs = io.of("/teacher-dashboard");

  teacherNs.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace("Bearer ", "") ||
        socket.handshake.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith("accessToken="))?.slice("accessToken=".length);

      if (!token) {
        return next(new Error("Token autentikasi guru wajib disertakan"));
      }

      const payload = verifyAccessToken(token);
      if (!payload) {
        return next(new Error("Token tidak valid atau kedaluwarsa"));
      }

      const teacher = await prisma.teacher.findUnique({
        where: { id: payload.teacherId },
        select: { id: true, email: true, fullName: true, role: true, isActive: true, sessionVersion: true },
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
    console.log(`[Socket] Teacher connected: ${teacher.email} (${socket.id})`);

    socket.on("join_exam_dashboard", async (data: { examId?: unknown }) => {
      try {
        if (!data || typeof data.examId !== "string" || !data.examId) {
          socket.emit("error", { message: "ID ujian tidak valid" });
          return;
        }
        const examId = data.examId;
        const freshTeacher = await prisma.teacher.findUnique({
          where: { id: teacher.teacherId },
          select: { isActive: true, sessionVersion: true, role: true },
        });
        if (!freshTeacher || !freshTeacher.isActive || freshTeacher.sessionVersion !== teacher.sessionVersion) {
          socket.emit("error", { message: "Sesi telah berakhir" });
          socket.disconnect(true);
          return;
        }
        const exam = await prisma.exam.findUnique({ where: { id: examId } });

        if (!exam) {
          socket.emit("error", { message: "Ujian tidak ditemukan" });
          return;
        }
        if (process.env.EDUQUAS_STRICT_EXAM_OWNERSHIP === "1" && freshTeacher.role !== "ADMIN" && exam.teacherId !== teacher.teacherId) {
          socket.emit("error", { message: "Tidak memiliki akses ke ujian ini" });
          return;
        }

        socket.join(`exam:${examId}`);
        console.log(`[Socket] Teacher ${teacher.email} joined dashboard for exam ${examId}`);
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
        if (!data || typeof data.examId !== "string" || !data.examId) return;
        socket.leave(`exam:${data.examId}`);
      } catch {
        // Ignore invalid leave payloads
      }
    });

    socket.on("disconnect", () => {
      console.log(`[Socket] Teacher disconnected: ${socket.id}`);
    });
  });

  // ─── NAMESPACE: /student-session ───────────────────────────────────────────
  const studentNs = io.of("/student-session");

  studentNs.use(async (socket, next) => {
    try {
      let token = socket.handshake.auth?.token;
      if (!token && socket.handshake.headers?.cookie) {
        const rawCookies = socket.handshake.headers.cookie.split(";");
        for (const cookieItem of rawCookies) {
          const [k, v] = cookieItem.trim().split("=");
          if (k === "studentSession" && v) {
            token = decodeURIComponent(v);
            break;
          }
        }
      }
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
      });

      if (!student) {
        return next(new Error("Sesi peserta tidak ditemukan"));
      }

      const cookieHeader = socket.handshake.headers?.cookie || "";
      const browserToken = cookieHeader.split(";").map(item => item.trim()).find(item => item.startsWith("studentBrowser="))?.slice("studentBrowser=".length);
      if (student.browserIdentityId) {
        const browser = browserToken ? await prisma.browserIdentity.findUnique({ where: { tokenHash: hashBrowserToken(decodeURIComponent(browserToken)) }, select: { id: true, expiresAt: true } }) : null;
        if (!browser || browser.expiresAt.getTime() <= Date.now() || browser.id !== student.browserIdentityId) {
          return next(new Error("Sesi NISN ini terikat ke browser lain"));
        }
        const lease = await prisma.studentBrowserLease.findUnique({ where: { nisn: student.nisn }, select: { ownerBrowserId: true } });
        if (lease && lease.ownerBrowserId !== browser.id) {
          return next(new Error("Sesi NISN ini telah dipindahkan ke browser lain"));
        }
      }

      if (["submitted", "kicked", "rejected"].includes(student.status)) {
        return next(new Error("Sesi ujian tidak lagi tersedia"));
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
    console.log(`[Socket] Student connected: ${student.name} (${student.nisn})`);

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
      const rateLimit = checkRateLimit(student.id, { windowMs: 60_000, max: 12, keyPrefix: "socket:heartbeat" });
      if (!rateLimit.success) return;
      const now = Date.now();
      try {
        const current = await prisma.student.findUnique({ where: { id: student.id }, include: { exam: { select: { status: true, endTime: true } } } });
        if (!current || current.sessionTokenHash !== socket.data.studentTokenHash) {
          socket.emit("session_unavailable", { message: "Sesi ini telah dipindahkan ke browser lain." });
          socket.disconnect(true);
          return;
        }
        if (["submitted", "kicked", "rejected"].includes(current.status) || current.exam.status !== "active" || !current.exam.endTime || current.exam.endTime.getTime() <= now) {
          socket.emit("session_unavailable", { message: "Sesi ujian tidak lagi aktif." });
          socket.disconnect(true);
          return;
        }
        const heartbeatAt = new Date(now);
        await prisma.student.updateMany({ where: { id: student.id, sessionTokenHash: socket.data.studentTokenHash }, data: { browserHeartbeatAt: heartbeatAt, takeoverBrowserId: null, takeoverRequestedAt: null, takeoverApprovedUntil: null } });
        if (current.browserIdentityId) {
          await prisma.studentBrowserLease.updateMany({
            where: { nisn: current.nisn, ownerBrowserId: current.browserIdentityId, studentId: student.id },
            data: { lastHeartbeatAt: heartbeatAt, transferBrowserId: null, transferRequestedAt: null, transferApprovedUntil: null },
          });
        }
        studentLastHeartbeat.set(student.id, now);
        let presenceStatus = current.status;
        if (current.status === "disconnected") {
          const resumed = await prisma.student.updateMany({ where: { id: student.id, status: "disconnected" }, data: { status: "active" } });
          if (!resumed.count) return;
          presenceStatus = "active";
        }
        teacherNs.to(`exam:${student.examId}`).emit("student_presence", {
          studentId: current.id,
          name: current.name,
          nisn: current.nisn,
          status: presenceStatus,
          isLocked: current.isLocked,
          lastSeen: new Date(now).toISOString(),
        });
      } catch (err) {
        console.error(`[Socket] Heartbeat reconciliation failed for ${student.id}:`, err);
      }
    });

    socket.on("disconnect", () => {
      console.log(`[Socket] Student socket disconnected: ${student.id}`);
    });
  });

  // ─── BACKGROUND HEARTBEAT MONITOR (Check every 10s) ─────────────────────────
  setInterval(async () => {
    const now = Date.now();
    const staleCutoff = new Date(now - 30000);
    const candidateIds = new Set<string>();
    for (const [studentId, lastSeen] of studentLastHeartbeat.entries()) {
      if (now - lastSeen > 30000) {
        studentLastHeartbeat.delete(studentId);
        candidateIds.add(studentId);
      }
    }
    try {
      const dbStale = await prisma.student.findMany({
        where: {
          status: "active",
          browserHeartbeatAt: { lt: staleCutoff },
          exam: { status: "active", OR: [{ endTime: null }, { endTime: { gt: new Date(now) } }] },
        },
        select: { id: true },
        take: 100,
      });
      for (const s of dbStale) candidateIds.add(s.id);
    } catch {
      // Ignore transient DB query errors during background monitor sweep
    }

    for (const studentId of candidateIds) {
      const memLastSeen = studentLastHeartbeat.get(studentId);
      if (memLastSeen && now - memLastSeen <= 30000) continue;
      try {
        const student = await prisma.student.findUnique({
          where: { id: studentId },
          include: { exam: { select: { status: true, endTime: true } } },
        });
        const examActive = student?.exam.status === "active" && (!student.exam.endTime || student.exam.endTime.getTime() > now);
        if (student && student.status === "active" && examActive) {
          const lastSeenMs = student.browserHeartbeatAt?.getTime() ?? now - 30000;
          if (now - lastSeenMs <= 30000) continue;
          const changed = await prisma.student.updateMany({
            where: { id: studentId, status: "active" },
            data: { status: "disconnected" },
          });
          if (!changed.count) continue;

          await prisma.proctoringEvent.create({
            data: {
              studentId,
              examId: student.examId,
              eventType: "heartbeat_lost",
              metadata: { lastSeen: new Date(lastSeenMs).toISOString() },
            },
          });

          teacherNs.to(`exam:${student.examId}`).emit("student_presence", {
            studentId,
            name: student.name,
            nisn: student.nisn,
            status: "disconnected",
            isLocked: student.isLocked,
            lastSeen: new Date(lastSeenMs).toISOString(),
          });
        }
      } catch (err) {
        console.error(`[HeartbeatMonitor] Error updating disconnected student ${studentId}:`, err);
      }
    }
  }, 10000);

  // Keep-alive timeout above common reverse-proxy defaults to avoid ECONNRESET races.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  httpServer.listen({ port, host: process.env.EDUQUAS_BIND_HOST || undefined, backlog: 2048 }, () => {
    console.log(`> Ready on http://${hostname}:${port}`);
    console.log(`> Socket.IO server running on namespaces: /teacher-dashboard, /student-session`);
  });

  // ─── RE-SCHEDULE ACTIVE EXAMS & CLEANUP ON BOOT (Background) ─────────────────
  startGradingWorker(io);
  rescheduleActiveExamsOnBoot(io).catch((err) => {
    console.error("[Boot] Error rescheduling active exams:", err);
  });

  cleanupExpiredTokens().catch((err) => {
    console.error("[Boot] Error cleaning up expired tokens:", err);
  });
});
