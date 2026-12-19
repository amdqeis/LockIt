/** Destructive fixture lifecycle is restricted to a disposable PostgreSQL database and loopback HTTP. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { calculateScore, type ScoredAnswer, type ScoredQuestion } from "@/services/score-calculation";

type PrismaClientType = typeof import("@/lib/prisma")["prisma"];
type HashPasswordFn = typeof import("@/lib/auth")["hashPassword"];

let prismaClient!: PrismaClientType;
let hashPasswordFn!: HashPasswordFn;

type SocketLike = {
  connected: boolean;
  active: boolean;
  id?: string;
  io: {
    on(event: string, listener: (...args: any[]) => void): unknown;
    off(event: string, listener?: (...args: any[]) => void): unknown;
  };
  on(event: string, listener: (...args: any[]) => void): SocketLike;
  once(event: string, listener: (...args: any[]) => void): SocketLike;
  off(event: string, listener?: (...args: any[]) => void): SocketLike;
  emit(event: string, ...args: any[]): SocketLike;
  connect(): SocketLike;
  disconnect(): SocketLike;
};

type SocketFactory = (uri: string, opts?: Record<string, unknown>) => SocketLike;

const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const { io: createSocket }: { io: SocketFactory } = frontendRequire("socket.io-client");

type SaveMode = "batch" | "single";
type EndMode = "simultaneous" | "spread" | "deadline" | "teacher";

interface RunnerConfig {
  url: URL;
  socketUrl: URL;
  counts: number[];
  durationSec: number;
  smoke: boolean;
  saveMode: SaveMode;
  batchPath: string;
  endMode: EndMode;
  preEndSubmitRatio: number;
  submitSpreadMs: number;
  arrivalRate: number;
  arrivalConcurrency: number;
  heartbeatMs: number;
  autosaveMs: number;
  teacherPollMs: number;
  proctorRatio: number;
  recoveryRatio: number;
  reconnectRatio: number;
  rejoinRatio: number;
  socketReconnectAttempts: number;
  transports: string[];
  gradingTimeoutMs: number;
  backendPid?: number;
  pgPid?: number;
  pgData?: string;
  caddyPid?: number;
  cgroupPath?: string;
  cgroupFile?: string;
  procIntervalMs: number;
  outputJson?: string;
  sloSubmitP95Ms: number;
  sloAutosaveP95Ms: number;
  sloGradingP95Ms: number;
  maxClickToWaitingMs: number;
  enforceSlo: boolean;
}

interface HttpResult {
  code: number;
  body: any;
  elapsedMs: number;
  cacheControl?: string;
  headers: http.IncomingHttpHeaders;
}

interface EditItem {
  questionId: string;
  selectedOption: string;
  baseEditId: string | null;
  editId: string;
}

interface ProcSample {
  timestamp: string;
  rssMb: number | null;
  hwmMb: number | null;
  threads: number | null;
  fds: number | null;
  cpuUserSec: number | null;
  cpuSysSec: number | null;
}

interface CgroupSample {
  timestamp: string;
  usageUsec: number | null;
  userUsec: number | null;
  systemUsec: number | null;
  nrThrottled: number | null;
  throttledUsec: number | null;
  memoryCurrentMb: number | null;
  memoryPeakMb: number | null;
  oomKill: number | null;
}

interface TeacherAuthContext {
  teacherId: string;
  email: string;
  password: string;
  accessToken: string;
  issuedAtMs: number;
  jar: CookieJar;
  refreshInFlight?: Promise<void>;
  refreshFailures: Array<{ at: string; kind: string; code: number; error: string }>;
  reloginCount: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DISPOSABLE_DB_RE = /^\/eduquas_[a-z0-9_]*test$/;

function assertLoopbackUrl(target: URL, label: string) {
  assert.ok(
    (target.protocol === "http:" || target.protocol === "https:") && LOOPBACK_HOSTS.has(target.hostname),
    `${label} must target a loopback HTTP(S) endpoint (got ${target.href})`
  );
}

function assertDisposableDbEnv() {
  const db = new URL(process.env.DATABASE_URL ?? "postgresql://invalid.invalid/");
  const host = db.searchParams.get("host") ?? "";
  assert.ok(
    DISPOSABLE_DB_RE.test(db.pathname) && host.startsWith("/tmp/eduquas-"),
    `DATABASE_URL must target a disposable /tmp/eduquas-* Unix-socket test database (got pathname=${db.pathname}, host=${host})`
  );
}

function printUsage() {
  console.log(`Usage: tsx --env-file=.env scripts/load-exam.ts [options]

Options:
  --url <url>                     Loopback HTTP/proxy URL (default: EDUQUAS_LOAD_URL or http://127.0.0.1:3041)
  --socket-url <url>              Loopback Socket.IO URL (default: --url)
  --counts <n1,n2,...>            Participant ladder (default: 100,250,500,750,1000)
  --duration-sec <sec>            Active exam duration in seconds (default: 900)
  --smoke                         Short smoke preset (count=100 unless --counts set, duration=20s)
  --save-mode <batch|single>      Autosave mode: batch {edits:[...]} or baseline single (default: batch)
  --legacy-save                   Alias for --save-mode single (pre-batch baseline compatibility)
  --batch-path <path>             Batch autosave endpoint path (default: /api/exam-session/answer)
  --end-mode <mode>               simultaneous | spread | deadline | teacher (default: simultaneous)
  --pre-end-submit-ratio <0..1>   Fraction submitting before deadline/teacher end (default: 0.5)
  --submit-spread-ms <ms>         Spread window for spread end-mode (default: 15000)
  --arrival-rate <rps>            Target join issuance rate in req/s from common click (default: 70)
  --arrival-concurrency <n>       Max concurrent join workers (default: 20)
  --max-click-to-waiting-ms <ms>  Enforced max common-click-to-waiting latency in ms (default: 30000)
  --heartbeat-ms <ms>             Participant heartbeat interval in ms (default: 12000)
  --autosave-ms <ms>              Participant autosave flush interval in ms (default: 15000)
  --teacher-poll-ms <ms>          Teacher dashboard poll interval in ms (default: 12000)
  --proctor-ratio <0..1>          Fraction sending benign fullscreen_denied reports (default: 0.15)
  --recovery-ratio <0..1>         Fraction exercising 2-violation recovery flow (default: 0.05)
  --reconnect-ratio <0..1>        Fraction exercising socket + session reconnect flow (default: 0.05)
  --rejoin-ratio <0..1>           Fraction of reconnects simulating lost session cookie needing /api/join (default: 0.2)
  --socket-reconnect-attempts <n> Max Socket.IO reconnect retries per connect/reconnect (default: 6)
  --transports <csv>              Socket.IO transports (default: polling,websocket)
  --grading-timeout-ms <ms>       Timeout waiting for grading_jobs completion (default: 120000)
  --backend-pid <pid>             Optional external backend PID for /proc sampling
  --pg-pid <pid>                  Optional external PostgreSQL postmaster PID for /proc sampling
  --pg-data <dir>                 Optional PG data dir to read postmaster.pid
  --caddy-pid <pid>               Optional external Caddy PID for /proc sampling
  --cgroup-path <dir>             Optional cgroup v2 directory (e.g. /sys/fs/cgroup/...)
  --cgroup-file <path>            Optional file containing cgroup scope path (e.g. <db_root>/cgroup)
  --proc-interval-ms <ms>         External process/cgroup sampling interval in ms (default: 5000)
  --output-json <path>            Optional path to write full JSON summary report
  --slo-submit-p95-ms <ms>        Optional SLO threshold for submit p95 (default: 2000)
  --slo-autosave-p95-ms <ms>      Optional SLO threshold for autosave p95 (default: 1500)
  --slo-grading-p95-ms <ms>       Optional SLO threshold for grading lag p95 (default: 60000)
  --enforce-slo                   Exit non-zero if SLO thresholds are exceeded (integrity always checked)
  -h, --help                      Show this help
`);
}

function parseCliArgs(argv: string[]): RunnerConfig {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      printUsage();
      process.exit(0);
    }
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const eq = token.indexOf("=");
    if (eq !== -1) {
      args.set(token.slice(2, eq), token.slice(eq + 1));
    } else if (["smoke", "enforce-slo", "legacy-save"].includes(token.slice(2))) {
      args.set(token.slice(2), true);
    } else {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${token}`);
      args.set(token.slice(2), next);
    }
  }

  const smoke = args.get("smoke") === true;
  const str = (key: string, fallback: string) => {
    const v = args.get(key);
    return typeof v === "string" ? v : fallback;
  };
  const num = (key: string, fallback: number, min = 0) => {
    const raw = args.get(key);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    assert.ok(Number.isFinite(parsed) && parsed >= min, `Invalid --${key}: ${raw}`);
    return parsed;
  };

  const url = new URL(str("url", process.env.EDUQUAS_LOAD_URL ?? "http://127.0.0.1:3041"));
  const socketUrl = new URL(str("socket-url", process.env.EDUQUAS_LOAD_SOCKET_URL ?? url.href));
  assertLoopbackUrl(url, "target url");
  assertLoopbackUrl(socketUrl, "socket url");

  const defaultCounts = smoke && !args.has("counts") ? "100" : (process.env.EDUQUAS_LOAD_COUNTS ?? "100,250,500,750,1000");
  const counts = str("counts", defaultCounts).split(",").map(s => Number(s.trim()));
  assert.ok(counts.length > 0 && counts.every(n => Number.isInteger(n) && n > 0 && n <= 2000), "Invalid --counts");

  const legacySave = args.get("legacy-save") === true;
  const saveMode = (legacySave ? "single" : str("save-mode", "batch")) as SaveMode;
  assert.ok(saveMode === "batch" || saveMode === "single", "Invalid --save-mode");

  const endMode = str("end-mode", "simultaneous") as EndMode;
  assert.ok(["simultaneous", "spread", "deadline", "teacher"].includes(endMode), "Invalid --end-mode");

  return {
    url,
    socketUrl,
    counts,
    durationSec: num("duration-sec", smoke ? 20 : 900, 5),
    smoke,
    saveMode,
    batchPath: str("batch-path", "/api/exam-session/answer"),
    endMode,
    preEndSubmitRatio: num("pre-end-submit-ratio", 0.5, 0),
    submitSpreadMs: num("submit-spread-ms", smoke ? 3000 : 15000, 100),
    arrivalRate: num("arrival-rate", 70, 1),
    arrivalConcurrency: num("arrival-concurrency", 20, 1),
    heartbeatMs: num("heartbeat-ms", smoke ? 4000 : 12000, 1000),
    autosaveMs: num("autosave-ms", smoke ? 4000 : 15000, 1000),
    teacherPollMs: num("teacher-poll-ms", smoke ? 4000 : 12000, 1000),
    proctorRatio: Math.min(1, num("proctor-ratio", 0.15, 0)),
    recoveryRatio: Math.min(1, num("recovery-ratio", 0.05, 0)),
    reconnectRatio: Math.min(1, num("reconnect-ratio", 0.05, 0)),
    rejoinRatio: Math.min(1, num("rejoin-ratio", 0.2, 0)),
    socketReconnectAttempts: Math.floor(num("socket-reconnect-attempts", 6, 0)),
    transports: str("transports", "polling,websocket").split(",").map(s => s.trim()).filter(Boolean),
    gradingTimeoutMs: num("grading-timeout-ms", 120_000, 5000),
    backendPid: args.has("backend-pid") ? num("backend-pid", 0, 1) : undefined,
    pgPid: args.has("pg-pid") ? num("pg-pid", 0, 1) : undefined,
    pgData: typeof args.get("pg-data") === "string" ? String(args.get("pg-data")) : undefined,
    caddyPid: args.has("caddy-pid") ? num("caddy-pid", 0, 1) : undefined,
    cgroupPath: typeof args.get("cgroup-path") === "string" ? String(args.get("cgroup-path")) : undefined,
    cgroupFile: typeof args.get("cgroup-file") === "string" ? String(args.get("cgroup-file")) : undefined,
    procIntervalMs: num("proc-interval-ms", 5000, 500),
    outputJson: typeof args.get("output-json") === "string" ? String(args.get("output-json")) : undefined,
    sloSubmitP95Ms: num("slo-submit-p95-ms", 2000, 1),
    sloAutosaveP95Ms: num("slo-autosave-p95-ms", 1500, 1),
    sloGradingP95Ms: num("slo-grading-p95-ms", 60_000, 1),
    maxClickToWaitingMs: num("max-click-to-waiting-ms", 30_000, 1000),
    enforceSlo: args.get("enforce-slo") === true,
  };
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarizeLatencies(values: number[]) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    min: Math.round(sorted[0] * 100) / 100,
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
    mean: Math.round((sum / sorted.length) * 100) / 100,
  };
}

class CookieJar {
  private cookies = new Map<string, { value: string; path: string }>();

  ingest(setCookies: string[] | string | undefined) {
    if (!setCookies) return;
    const list = Array.isArray(setCookies) ? setCookies : [setCookies];
    for (const raw of list) {
      const parts = raw.split(";").map(p => p.trim());
      const pair = parts[0];
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const pathAttr = parts.find(p => /^path=/i.test(p));
      const path = pathAttr ? pathAttr.slice(5) || "/" : "/";
      if (!value || /max-age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, { value, path });
      }
    }
  }

  get(name: string) {
    return this.cookies.get(name)?.value;
  }

  delete(name: string) {
    this.cookies.delete(name);
  }

  header(requestPath = "/") {
    return [...this.cookies.entries()]
      .filter(([, entry]) => requestPath.startsWith(entry.path))
      .map(([k, entry]) => `${k}=${entry.value}`)
      .join("; ");
  }
}

interface EndpointMetrics {
  requests: number;
  attempts: number;
  retries: number;
  timeouts: number;
  statusCounts: Record<string, number>;
  statusPairs: Record<string, number>;
  errorCodes: Record<string, number>;
  okLatenciesMs: number[];
  allLatenciesMs: number[];
  endToEndLatenciesMs: number[];
  startedAtMs: number;
  endedAtMs: number;
}

class MetricsRegistry {
  private endpoints = new Map<string, EndpointMetrics>();

  private ensure(label: string): EndpointMetrics {
    let entry = this.endpoints.get(label);
    if (!entry) {
      const now = performance.now();
      entry = {
        requests: 0,
        attempts: 0,
        retries: 0,
        timeouts: 0,
        statusCounts: {},
        statusPairs: {},
        errorCodes: {},
        okLatenciesMs: [],
        allLatenciesMs: [],
        endToEndLatenciesMs: [],
        startedAtMs: now,
        endedAtMs: now,
      };
      this.endpoints.set(label, entry);
    }
    return entry;
  }

  recordAttempt(label: string, res: HttpResult) {
    const entry = this.ensure(label);
    entry.attempts += 1;
    entry.endedAtMs = performance.now();
    const codeKey = String(res.code);
    entry.statusCounts[codeKey] = (entry.statusCounts[codeKey] ?? 0) + 1;
    entry.allLatenciesMs.push(res.elapsedMs);
    if (res.code >= 200 && res.code < 300) {
      entry.okLatenciesMs.push(res.elapsedMs);
    } else {
      const errCode = res.body?.error?.code ?? (res.code === 0 ? "TRANSPORT_ERROR" : `HTTP_${res.code}`);
      if (errCode === "request timeout") entry.timeouts += 1;
      entry.errorCodes[errCode] = (entry.errorCodes[errCode] ?? 0) + 1;
    }
  }

  recordOutcome(label: string, initialCode: number, finalCode: number, retries: number, endToEndMs: number) {
    const entry = this.ensure(label);
    entry.requests += 1;
    entry.retries += retries;
    entry.endToEndLatenciesMs.push(endToEndMs);
    entry.endedAtMs = performance.now();
    const pairKey = initialCode === finalCode ? String(finalCode) : `${initialCode}->${finalCode}`;
    entry.statusPairs[pairKey] = (entry.statusPairs[pairKey] ?? 0) + 1;
  }

  totals() {
    let server5xx = 0;
    let transportErrors = 0;
    let httpTimeouts = 0;
    let requests = 0;
    let attempts = 0;
    for (const entry of this.endpoints.values()) {
      requests += entry.requests;
      attempts += entry.attempts;
      httpTimeouts += entry.timeouts;
      for (const [codeStr, count] of Object.entries(entry.statusCounts)) {
        const code = Number(codeStr);
        if (code === 0) transportErrors += count;
        else if (code >= 500) server5xx += count;
      }
    }
    return { requests, attempts, server5xx, transportErrors, httpTimeouts };
  }

  snapshot() {
    const out: Record<string, unknown> = {};
    for (const [label, entry] of this.endpoints.entries()) {
      const elapsedSec = Math.max(0.001, (entry.endedAtMs - entry.startedAtMs) / 1000);
      const okCount = Object.entries(entry.statusCounts)
        .filter(([code]) => Number(code) >= 200 && Number(code) < 300)
        .reduce((acc, [, n]) => acc + n, 0);
      out[label] = {
        requests: entry.requests,
        attempts: entry.attempts,
        retries: entry.retries,
        timeouts: entry.timeouts,
        statusCounts: entry.statusCounts,
        statusPairs: entry.statusPairs,
        errorCodes: entry.errorCodes,
        latencyOkMs: summarizeLatencies(entry.okLatenciesMs),
        latencyAllMs: summarizeLatencies(entry.allLatenciesMs),
        latencyEndToEndMs: summarizeLatencies(entry.endToEndLatenciesMs),
        rates: {
          rps: Math.round((entry.attempts / elapsedSec) * 100) / 100,
          successRate: entry.attempts ? Math.round((okCount / entry.attempts) * 10000) / 10000 : 1,
          retryRate: entry.requests ? Math.round((entry.retries / entry.requests) * 10000) / 10000 : 0,
        },
      };
    }
    return out;
  }
}

class HttpClient {
  private httpAgent = new http.Agent({ keepAlive: true, maxSockets: 1200, keepAliveMsecs: 30_000 });
  private httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 1200, keepAliveMsecs: 30_000 });

  constructor(private baseUrl: URL, private metrics: MetricsRegistry) {}

  requestOnce(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts?: { jar?: CookieJar; bearer?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number }
  ): Promise<HttpResult> {
    const started = performance.now();
    const target = new URL(path, this.baseUrl);
    const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const isHttps = target.protocol === "https:";
    const transport = isHttps ? https : http;
    const cookieHeader = opts?.jar?.header(target.pathname);
    const headers: Record<string, string | number> = {
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      ...(opts?.bearer ? { Authorization: `Bearer ${opts.bearer}` } : {}),
      ...(payload !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      ...(opts?.headers ?? {}),
    };

    return new Promise<HttpResult>(resolve => {
      const req = transport.request(
        target,
        { method, headers, agent: isHttps ? this.httpsAgent : this.httpAgent },
        res => {
          opts?.jar?.ingest(res.headers["set-cookie"]);
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", chunk => { raw += chunk; });
          res.on("end", () => {
            let parsed: any = null;
            try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
            const cacheHeader = res.headers["cache-control"];
            resolve({
              code: res.statusCode ?? 0,
              body: parsed,
              elapsedMs: performance.now() - started,
              cacheControl: Array.isArray(cacheHeader) ? cacheHeader.join(", ") : cacheHeader,
              headers: res.headers,
            });
          });
        }
      );
      req.setTimeout(opts?.timeoutMs ?? 60_000, () => req.destroy(new Error("request timeout")));
      req.on("error", err => {
        const code = "code" in err && typeof err.code === "string" ? err.code : err.message;
        resolve({
          code: 0,
          body: { error: { code } },
          elapsedMs: performance.now() - started,
          headers: {},
        });
      });
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  }

  async requestMeasured(
    label: string,
    method: "GET" | "POST" | "PUT",
    path: string,
    opts?: {
      jar?: CookieJar;
      bearer?: string;
      body?: unknown;
      headers?: Record<string, string>;
      maxRetries?: number;
      retryStatuses?: number[];
      timeoutMs?: number;
    }
  ): Promise<HttpResult> {
    const logicalStartedAt = performance.now();
    const maxRetries = opts?.maxRetries ?? 0;
    const retryStatuses = new Set(opts?.retryStatuses ?? [429]);
    let initialCode = -1;
    let retries = 0;
    let last: HttpResult = { code: 0, body: null, elapsedMs: 0, headers: {} };

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      last = await this.requestOnce(method, path, opts);
      this.metrics.recordAttempt(label, last);
      if (initialCode === -1) initialCode = last.code;
      const shouldRetry = attempt < maxRetries && (retryStatuses.has(last.code) || (last.code === 409 && last.body?.error?.code === "JOIN_CONFLICT"));
      if (!shouldRetry) break;
      retries += 1;
      const retryAfterSec = Number(last.headers["retry-after"] ?? last.body?.error?.details?.retryAfter ?? 1);
      const waitMs = Math.max(150, (Number.isFinite(retryAfterSec) ? retryAfterSec : 1) * 1000) + Math.random() * 400;
      await delay(waitMs);
    }

    this.metrics.recordOutcome(label, initialCode, last.code, retries, performance.now() - logicalStartedAt);
    return last;
  }

  destroy() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

async function readProcSample(pid: number): Promise<ProcSample> {
  const timestamp = new Date().toISOString();
  let rssMb: number | null = null;
  let hwmMb: number | null = null;
  let threads: number | null = null;
  let fds: number | null = null;
  let cpuUserSec: number | null = null;
  let cpuSysSec: number | null = null;

  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const rssKb = /VmRSS:\s+(\d+)\s+kB/.exec(status)?.[1];
    const hwmKb = /VmHWM:\s+(\d+)\s+kB/.exec(status)?.[1];
    const thr = /Threads:\s+(\d+)/.exec(status)?.[1];
    if (rssKb) rssMb = Math.round((Number(rssKb) / 1024) * 100) / 100;
    if (hwmKb) hwmMb = Math.round((Number(hwmKb) / 1024) * 100) / 100;
    if (thr) threads = Number(thr);
  } catch { /* process may have exited or permission denied */ }

  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen !== -1) {
      const fields = stat.slice(rparen + 2).trim().split(/\s+/);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      if (Number.isFinite(utime)) cpuUserSec = Math.round((utime / 100) * 100) / 100;
      if (Number.isFinite(stime)) cpuSysSec = Math.round((stime / 100) * 100) / 100;
    }
  } catch { /* ignore */ }

  try {
    fds = (await readdir(`/proc/${pid}/fd`)).length;
  } catch { /* ignore */ }

  return { timestamp, rssMb, hwmMb, threads, fds, cpuUserSec, cpuSysSec };
}

async function resolveCgroupPath(config: RunnerConfig): Promise<string | null> {
  if (config.cgroupPath) return config.cgroupPath;
  if (!config.cgroupFile) return null;
  try {
    const scope = (await readFile(config.cgroupFile, "utf8")).trim();
    if (!scope) return null;
    return scope.startsWith("/sys/fs/cgroup") ? scope : `/sys/fs/cgroup${scope}`;
  } catch {
    return null;
  }
}

async function readCgroupSample(cgroupDir: string): Promise<CgroupSample> {
  const timestamp = new Date().toISOString();
  const readNum = async (file: string) => {
    try {
      const raw = (await readFile(`${cgroupDir}/${file}`, "utf8")).trim();
      const val = Number(raw);
      return Number.isFinite(val) ? val : null;
    } catch {
      return null;
    }
  };
  const readKv = async (file: string) => {
    const out = new Map<string, number>();
    try {
      const raw = await readFile(`${cgroupDir}/${file}`, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const [k, v] = line.trim().split(/\s+/);
        if (k && v && Number.isFinite(Number(v))) out.set(k, Number(v));
      }
    } catch { /* ignore */ }
    return out;
  };

  const [cpuKv, memCur, memPeak, memEvents] = await Promise.all([
    readKv("cpu.stat"),
    readNum("memory.current"),
    readNum("memory.peak"),
    readKv("memory.events"),
  ]);

  return {
    timestamp,
    usageUsec: cpuKv.get("usage_usec") ?? null,
    userUsec: cpuKv.get("user_usec") ?? null,
    systemUsec: cpuKv.get("system_usec") ?? null,
    nrThrottled: cpuKv.get("nr_throttled") ?? null,
    throttledUsec: cpuKv.get("throttled_usec") ?? null,
    memoryCurrentMb: memCur !== null ? Math.round((memCur / (1024 * 1024)) * 100) / 100 : null,
    memoryPeakMb: memPeak !== null ? Math.round((memPeak / (1024 * 1024)) * 100) / 100 : null,
    oomKill: memEvents.get("oom_kill") ?? null,
  };
}

function summarizeCgroupSamples(samples: CgroupSample[]) {
  if (!samples.length) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const delta = (a: number | null, b: number | null) => (a !== null && b !== null ? b - a : null);
  const maxVal = (arr: Array<number | null>) => {
    const nums = arr.filter((n): n is number => n !== null);
    return nums.length ? Math.max(...nums) : null;
  };
  const usageDeltaUsec = delta(first.usageUsec, last.usageUsec);
  return {
    sampleCount: samples.length,
    cpuDeltaSec: usageDeltaUsec !== null ? Math.round((usageDeltaUsec / 1_000_000) * 100) / 100 : null,
    throttledCountDelta: delta(first.nrThrottled, last.nrThrottled),
    throttledSecDelta: (() => {
      const us = delta(first.throttledUsec, last.throttledUsec);
      return us !== null ? Math.round((us / 1_000_000) * 100) / 100 : null;
    })(),
    memoryPeakMb: maxVal(samples.map(s => s.memoryPeakMb ?? s.memoryCurrentMb)),
    finalMemoryMb: last.memoryCurrentMb,
    oomKill: last.oomKill,
  };
}

async function resolveExternalPids(config: RunnerConfig) {
  const targets: Array<{ name: string; pid: number }> = [];
  if (config.backendPid) targets.push({ name: "backend", pid: config.backendPid });
  if (config.caddyPid) targets.push({ name: "caddy", pid: config.caddyPid });
  if (config.pgPid) {
    targets.push({ name: "postgres", pid: config.pgPid });
  } else if (config.pgData) {
    try {
      const pidText = await readFile(`${config.pgData}/postmaster.pid`, "utf8");
      const firstLine = Number(pidText.split(/\r?\n/, 1)[0]?.trim());
      if (Number.isInteger(firstLine) && firstLine > 0) targets.push({ name: "postgres", pid: firstLine });
    } catch { /* ignore missing postmaster.pid */ }
  }
  return targets;
}

function summarizeProcSamples(samples: ProcSample[]) {
  if (!samples.length) return null;
  const maxNum = (arr: Array<number | null>) => {
    const valid = arr.filter((v): v is number => v !== null);
    return valid.length ? Math.max(...valid) : null;
  };
  const first = samples[0];
  const last = samples[samples.length - 1];
  return {
    sampleCount: samples.length,
    peakRssMb: maxNum(samples.map(s => s.rssMb)),
    peakHwmMb: maxNum(samples.map(s => s.hwmMb)),
    finalRssMb: last.rssMb,
    maxThreads: maxNum(samples.map(s => s.threads)),
    maxFds: maxNum(samples.map(s => s.fds)),
    cpuUserDeltaSec: first.cpuUserSec !== null && last.cpuUserSec !== null
      ? Math.round((last.cpuUserSec - first.cpuUserSec) * 100) / 100
      : last.cpuUserSec,
    cpuSysDeltaSec: first.cpuSysSec !== null && last.cpuSysSec !== null
      ? Math.round((last.cpuSysSec - first.cpuSysSec) * 100) / 100
      : last.cpuSysSec,
  };
}

function buildFixtureQuestions() {
  const questions: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 38; i++) {
    questions.push({
      orderIndex: i + 1,
      type: "single_choice",
      questionText: `Synthetic Single Choice ${i + 1}`,
      points: 2,
      options: [
        { label: "A", text: "Correct option A", isCorrect: true },
        { label: "B", text: "Option B", isCorrect: false },
        { label: "C", text: "Option C", isCorrect: false },
        { label: "D", text: "Option D", isCorrect: false },
      ],
      correctAnswer: "A",
    });
  }
  questions.push({
    orderIndex: 39,
    type: "multi_select",
    questionText: "Synthetic Multi Select 39",
    points: 4,
    options: [
      { label: "A", text: "Correct A", isCorrect: true },
      { label: "B", text: "Wrong B", isCorrect: false },
      { label: "C", text: "Correct C", isCorrect: true },
      { label: "D", text: "Wrong D", isCorrect: false },
    ],
    correctAnswers: ["A", "C"],
  });
  questions.push({
    orderIndex: 40,
    type: "short_answer",
    questionText: "Synthetic Short Answer 40",
    points: 20,
    options: [],
    correctAnswer: "",
  });
  return questions;
}

interface SocketTracker {
  currentConnected: number;
  peakConnected: number;
  wiredCount: number;
  connectAttempts: number;
  retriesTotal: number;
  retryHistogram: Record<string, number>;
  connectTimeouts: number;
  connectErrors: number;
  connectErrorMessages: Record<string, number>;
  lifecycleDisconnects: number;
  timeoutCloses: number;
  unexpectedDisconnects: number;
  unexpectedReconnects: number;
  disconnectReasons: Record<string, number>;
}

interface ParticipantState {
  index: number;
  nisn: string;
  name: string;
  jar: CookieJar;
  studentId: string;
  sessionToken?: string;
  socket: SocketLike | null;
  socketConnected: boolean;
  socketWired: boolean;
  socketClosingReason: "none" | "lifecycle" | "timeout";
  socketConnectLatenciesMs: number[];
  reconnectTotalLatenciesMs: number[];
  socketConnectAttempts: number;
  socketRetries: number;
  socketTimeouts: number;
  socketErrors: number;
  socketDisconnects: number;
  socketReconnects: number;
  eventsReceived: Record<string, number>;
  questions: Array<{ id: string; type: string; orderIndex: number }>;
  plannedAnswers: Map<string, string>;
  committedEditIds: Map<string, string | null>;
  dirtyEdits: Map<string, EditItem>;
  acknowledgedAnswers: Map<string, string>;
  submittedRemainingEdits: Map<string, string>;
  submitMethod: "none" | "manual" | "auto_collected";
  submitAccepted: boolean;
  stagedReady: boolean;
  waitingVerified: boolean;
  pacingDelayMs: number | null;
  dispatchToWaitingMs: number | null;
  clickToWaitingMs: number | null;
  receiptVerified: boolean;
  receiptScore: number | null;
  receiptCacheValid: boolean;
  isProctorReporter: boolean;
  isRecoveryParticipant: boolean;
  isReconnectParticipant: boolean;
  isRejoinParticipant: boolean;
  recoveryVerified: boolean;
  reconnectVerified: boolean;
}

const TERMINAL_SOCKET_ERROR_RE = /^(Token sesi|Sesi ujian tidak valid|Sesi peserta tidak|Sesi NISN ini|Ujian telah selesai|Ujian tidak sedang berlangsung)/;

function planAnswerForQuestion(studentIndex: number, q: { id: string; type: string; orderIndex: number }): string {
  const bucket = studentIndex % 3;
  if (q.type === "short_answer") {
    return bucket === 0 ? "Jawaban singkat penuh" : bucket === 1 ? "Jawaban parsial" : "Jawaban singkat lain";
  }
  if (q.type === "multi_select") {
    return bucket === 0 ? "A,C" : bucket === 1 ? "A" : "B,D";
  }
  if (bucket === 0) return "A";
  if (bucket === 1) return q.orderIndex <= 20 ? "A" : "B";
  return "B";
}

function disconnectParticipantSocket(participant: ParticipantState, reason: "lifecycle" | "timeout" = "lifecycle") {
  if (!participant.socket) return;
  participant.socketClosingReason = reason;
  participant.socket.disconnect();
  if (!participant.socketConnected) {
    participant.socketClosingReason = "none";
  }
}

function browserBackoffJitterMs(attemptZeroIndexed: number): number {
  const base = Math.min(5000, 1000 * 2 ** Math.min(attemptZeroIndexed, 4));
  const jitter = base * 0.5 * (Math.random() * 2 - 1);
  return Math.max(500, Math.round(base + jitter));
}

function connectParticipantSocket(
  socketUrl: URL,
  transports: string[],
  participant: ParticipantState,
  tracker: SocketTracker,
  maxRetries = 6
): Promise<{ ok: boolean; authRejected: boolean }> {
  return new Promise<{ ok: boolean; authRejected: boolean }>(resolve => {
    let settled = false;
    let sockWasConnected = false;
    let attemptStarted = performance.now();
    let retriesThisFlow = 0;
    let manualRetryTimer: NodeJS.Timeout | null = null;
    let authRejected = false;
    const cookieHeader = participant.jar.header("/socket.io");
    const token = participant.jar.get("studentSession") ?? participant.sessionToken;

    tracker.connectAttempts += 1;
    participant.socketConnectAttempts += 1;

    const sock = createSocket(`${socketUrl.origin}/student-session`, {
      transports,
      forceNew: true,
      extraHeaders: cookieHeader ? { Cookie: cookieHeader } : undefined,
      auth: token ? { token } : undefined,
      reconnection: true,
      reconnectionAttempts: maxRetries,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.5,
      timeout: 20_000,
    });
    participant.socket = sock;
    participant.socketClosingReason = "none";

    const guardMs = Math.min(90_000, Math.max(30_000, (maxRetries + 1) * 22_000));
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      if (manualRetryTimer) {
        clearTimeout(manualRetryTimer);
        manualRetryTimer = null;
      }
      const key = String(retriesThisFlow);
      tracker.retryHistogram[key] = (tracker.retryHistogram[key] ?? 0) + 1;
      resolve({ ok, authRejected });
    };

    const guardTimer = setTimeout(() => {
      tracker.connectTimeouts += 1;
      participant.socketTimeouts += 1;
      disconnectParticipantSocket(participant, "timeout");
      finish(false);
    }, guardMs);

    for (const evt of ["student_accepted", "exam_started", "exam_ended", "student_locked", "student_unlocked", "student_recovered", "session_unavailable"]) {
      sock.on(evt, () => {
        participant.eventsReceived[evt] = (participant.eventsReceived[evt] ?? 0) + 1;
      });
    }

    sock.io.on("reconnect_attempt", () => {
      attemptStarted = performance.now();
      tracker.connectAttempts += 1;
      tracker.retriesTotal += 1;
      participant.socketConnectAttempts += 1;
      participant.socketRetries += 1;
      if (!settled) retriesThisFlow += 1;
    });

    sock.io.on("reconnect_failed", () => {
      disconnectParticipantSocket(participant, "timeout");
      finish(false);
    });

    sock.on("connect", () => {
      if (manualRetryTimer) {
        clearTimeout(manualRetryTimer);
        manualRetryTimer = null;
      }
      const wasInitiallySettled = settled;
      if (!sockWasConnected) {
        sockWasConnected = true;
        tracker.currentConnected += 1;
        if (tracker.currentConnected > tracker.peakConnected) {
          tracker.peakConnected = tracker.currentConnected;
        }
      }
      if (!participant.socketWired) {
        participant.socketWired = true;
        tracker.wiredCount += 1;
      }
      if (wasInitiallySettled) {
        tracker.unexpectedReconnects += 1;
      }
      participant.socketClosingReason = "none";
      participant.socketConnected = true;
      participant.socketConnectLatenciesMs.push(performance.now() - attemptStarted);
      finish(true);
    });

    sock.on("connect_error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err || "unknown");
      const isTimeout = msg === "timeout";
      if (isTimeout) {
        tracker.connectTimeouts += 1;
        participant.socketTimeouts += 1;
      } else {
        tracker.connectErrors += 1;
        participant.socketErrors += 1;
        tracker.connectErrorMessages[msg] = (tracker.connectErrorMessages[msg] ?? 0) + 1;
      }

      if (TERMINAL_SOCKET_ERROR_RE.test(msg)) {
        authRejected = true;
        disconnectParticipantSocket(participant, "lifecycle");
        finish(false);
        return;
      }

      // PacketType.CONNECT_ERROR destroys Socket (active === false); mirror browser jittered backoff retry.
      if (!settled && !sock.active && !manualRetryTimer) {
        if (retriesThisFlow < maxRetries) {
          const waitMs = browserBackoffJitterMs(retriesThisFlow);
          retriesThisFlow += 1;
          tracker.connectAttempts += 1;
          tracker.retriesTotal += 1;
          participant.socketConnectAttempts += 1;
          participant.socketRetries += 1;
          manualRetryTimer = setTimeout(() => {
            manualRetryTimer = null;
            if (settled) return;
            attemptStarted = performance.now();
            sock.connect();
          }, waitMs);
        } else {
          disconnectParticipantSocket(participant, "timeout");
          finish(false);
        }
      }
    });

    sock.on("disconnect", (reason: string) => {
      if (sockWasConnected) {
        sockWasConnected = false;
        tracker.currentConnected = Math.max(0, tracker.currentConnected - 1);
      }
      participant.socketConnected = false;
      participant.socketDisconnects += 1;
      const reasonKey = typeof reason === "string" && reason ? reason : "unknown";
      tracker.disconnectReasons[reasonKey] = (tracker.disconnectReasons[reasonKey] ?? 0) + 1;
      if (participant.socketClosingReason === "lifecycle") {
        tracker.lifecycleDisconnects += 1;
      } else if (participant.socketClosingReason === "timeout") {
        tracker.timeoutCloses += 1;
      } else {
        tracker.unexpectedDisconnects += 1;
      }
      participant.socketClosingReason = "none";
    });
  });
}

async function ensureFreshTeacherToken(
  ctx: TeacherAuthContext,
  client: HttpClient
): Promise<void> {
  if (performance.now() - ctx.issuedAtMs < 9 * 60_000) return;
  if (ctx.refreshInFlight) {
    return ctx.refreshInFlight;
  }

  ctx.refreshInFlight = (async () => {
    const refreshRes = await client.requestMeasured("auth_refresh", "POST", "/api/auth/refresh", {
      jar: ctx.jar,
    });
    if (refreshRes.code === 200 && refreshRes.body?.data?.accessToken) {
      ctx.accessToken = refreshRes.body.data.accessToken;
      ctx.issuedAtMs = performance.now();
      return;
    }

    const refreshErr = refreshRes.body?.error?.code ?? refreshRes.body?.error?.message ?? `HTTP_${refreshRes.code}`;
    ctx.refreshFailures.push({
      at: new Date().toISOString(),
      kind: "auth_refresh_failed",
      code: refreshRes.code,
      error: String(refreshErr),
    });

    const reloginRes = await client.requestMeasured("auth_relogin", "POST", "/api/auth/login", {
      jar: ctx.jar,
      body: { email: ctx.email, password: ctx.password, rememberMe: false },
    });
    if (reloginRes.code === 200 && reloginRes.body?.data?.accessToken) {
      ctx.accessToken = reloginRes.body.data.accessToken;
      ctx.issuedAtMs = performance.now();
      ctx.reloginCount += 1;
      return;
    }

    const reloginErr = reloginRes.body?.error?.code ?? reloginRes.body?.error?.message ?? `HTTP_${reloginRes.code}`;
    ctx.refreshFailures.push({
      at: new Date().toISOString(),
      kind: "auth_relogin_failed",
      code: reloginRes.code,
      error: String(reloginErr),
    });
    throw new Error(`Teacher token refresh and relogin failed (refresh=${refreshRes.code}:${refreshErr}, relogin=${reloginRes.code}:${reloginErr})`);
  })().finally(() => {
    ctx.refreshInFlight = undefined;
  });

  return ctx.refreshInFlight;
}

async function startTeacherDashboard(
  name: string,
  examId: string,
  config: RunnerConfig,
  client: HttpClient,
  teacherAuth: TeacherAuthContext
) {
  const eventsReceived: Record<string, number> = {};
  let joined = false;
  let socketErrors = 0;
  let stopped = false;

  const cookieHeader = teacherAuth.jar.header("/socket.io");
  const sock = createSocket(`${config.socketUrl.origin}/teacher-dashboard`, {
    transports: config.transports,
    forceNew: true,
    extraHeaders: cookieHeader ? { Cookie: cookieHeader } : undefined,
    auth: { token: teacherAuth.accessToken },
    reconnection: true,
    timeout: 20_000,
  });

  const trackedEvents = [
    "joined_exam_dashboard",
    "student_joined_waiting",
    "all_students_accepted",
    "exam_started",
    "student_presence",
    "student_answer_progress",
    "student_violation",
    "student_violation_batch",
    "student_recovered",
    "student_submitted",
    "grading_updated",
    "exam_ended",
    "error",
  ];
  for (const evt of trackedEvents) {
    sock.on(evt, () => {
      eventsReceived[evt] = (eventsReceived[evt] ?? 0) + 1;
      if (evt === "joined_exam_dashboard") joined = true;
    });
  }

  let debounceTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let refreshInFlight = false;
  let refreshPending = false;

  const pollOnce = async () => {
    if (stopped) return;
    if (refreshInFlight) {
      refreshPending = true;
      return;
    }
    refreshInFlight = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    try {
      do {
        refreshPending = false;
        if (stopped) break;
        await Promise.all([
          client.requestMeasured(`${name}_dashboard`, "GET", `/api/exams/${examId}/dashboard`, { jar: teacherAuth.jar, bearer: teacherAuth.accessToken }),
          client.requestMeasured(`${name}_students`, "GET", `/api/exams/${examId}/students?page=1&pageSize=40&filter=all`, { jar: teacherAuth.jar, bearer: teacherAuth.accessToken }),
        ]);
      } while (refreshPending && !stopped);
    } finally {
      refreshInFlight = false;
      if (!stopped) {
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void pollOnce();
        }, config.teacherPollMs);
        pollTimer.unref();
      }
    }
  };
  const scheduleRefresh = () => {
    if (stopped || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void pollOnce();
    }, 2500);
    debounceTimer.unref();
  };
  for (const evt of ["student_joined_waiting", "student_submitted", "grading_updated", "student_recovered", "exam_started", "exam_ended"]) {
    sock.on(evt, scheduleRefresh);
  }

  const wired = await new Promise<boolean>(resolve => {
    const started = performance.now();
    const timer = setTimeout(() => resolve(false), 15_000);
    sock.on("connect", () => {
      sock.emit("join_exam_dashboard", { examId });
    });
    sock.on("joined_exam_dashboard", () => {
      clearTimeout(timer);
      eventsReceived["connect_ms"] = Math.round(performance.now() - started);
      resolve(true);
    });
    sock.on("connect_error", () => {
      socketErrors += 1;
      clearTimeout(timer);
      resolve(false);
    });
  });

  await pollOnce();

  return {
    name,
    wired,
    stop: () => {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      sock.disconnect();
    },
    summary: () => ({ name, wired, joined, socketErrors, eventsReceived }),
  };
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<void>) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function flushParticipantEdits(
  p: ParticipantState,
  client: HttpClient,
  config: RunnerConfig,
  reserveForSubmit: number,
  maxItems = Infinity
) {
  const dirty = [...p.dirtyEdits.values()];
  if (!dirty.length) return;
  const sendCount = Math.min(maxItems, 50, Math.max(0, dirty.length - reserveForSubmit));
  if (sendCount === 0) return;
  const batch = dirty.slice(0, sendCount);

  if (config.saveMode === "batch") {
    const res = await client.requestMeasured("autosave_batch", "POST", config.batchPath, {
      jar: p.jar,
      body: { edits: batch },
      maxRetries: 2,
      retryStatuses: [429],
    });
    if (res.code === 200) {
      const ackItems = Array.isArray(res.body?.data?.answers)
        ? res.body.data.answers
        : Array.isArray(res.body?.data?.results)
        ? res.body.data.results
        : Array.isArray(res.body?.data?.edits)
        ? res.body.data.edits
        : null;
      const staleIds = new Set<string>();
      const serverEditIds = new Map<string, string>();
      if (ackItems) {
        for (const item of ackItems) {
          if (item?.questionId && (item.stale === true || item.status === "stale")) {
            staleIds.add(String(item.questionId));
          } else if (item?.questionId && typeof item.editId === "string") {
            serverEditIds.set(String(item.questionId), item.editId);
          }
        }
      }
      for (const edit of batch) {
        if (staleIds.has(edit.questionId)) continue;
        p.committedEditIds.set(edit.questionId, serverEditIds.get(edit.questionId) ?? edit.editId);
        p.acknowledgedAnswers.set(edit.questionId, edit.selectedOption);
        if (p.dirtyEdits.get(edit.questionId)?.editId === edit.editId) {
          p.dirtyEdits.delete(edit.questionId);
        }
      }
    }
  } else {
    for (const edit of batch) {
      const res = await client.requestMeasured("autosave_single", "POST", "/api/exam-session/answer", {
        jar: p.jar,
        body: { questionId: edit.questionId, selectedOption: edit.selectedOption },
        maxRetries: 2,
        retryStatuses: [429],
      });
      if (res.code === 200) {
        p.committedEditIds.set(edit.questionId, edit.editId);
        p.acknowledgedAnswers.set(edit.questionId, edit.selectedOption);
        if (p.dirtyEdits.get(edit.questionId)?.editId === edit.editId) {
          p.dirtyEdits.delete(edit.questionId);
        }
      }
    }
  }
}

async function createTeacherSession(config: RunnerConfig): Promise<TeacherAuthContext> {
  const metrics = new MetricsRegistry();
  const client = new HttpClient(config.url, metrics);
  const jar = new CookieJar();
  const runId = randomUUID().slice(0, 8);
  const password = `LoadPass-${randomUUID()}`;

  try {
    const healthRes = await client.requestMeasured("health", "GET", "/api/health");
    assert.equal(healthRes.code, 200, `Health check failed with ${healthRes.code}`);

    const teacher = await prismaClient.teacher.create({
      data: {
        email: `load-exam-${runId}@example.invalid`,
        fullName: `Load Exam Teacher ${runId}`,
        passwordHash: await hashPasswordFn(password),
        role: "ADMIN",
      },
    });

    const loginRes = await client.requestMeasured("auth_login", "POST", "/api/auth/login", {
      jar,
      body: { email: teacher.email, password, rememberMe: false },
    });
    assert.equal(loginRes.code, 200, `Teacher login failed: ${JSON.stringify(loginRes.body)}`);

    return {
      teacherId: teacher.id,
      email: teacher.email,
      password,
      accessToken: loginRes.body.data.accessToken,
      issuedAtMs: performance.now(),
      jar,
      refreshFailures: [],
      reloginCount: 0,
    };
  } finally {
    client.destroy();
  }
}

async function runScenario(count: number, config: RunnerConfig, teacherAuth: TeacherAuthContext) {
  const runId = randomUUID().slice(0, 8);
  const metrics = new MetricsRegistry();
  const client = new HttpClient(config.url, metrics);
  const nisnPrefix = randomUUID().replace(/\D/g, "").padEnd(6, "7").slice(0, 6);

  const createdIds = {
    gradeLevelId: "",
    classroomId: "",
    subjectId: "",
    examId: "",
    nisns: [] as string[],
  };

  const procPids = await resolveExternalPids(config);
  const cgroupDir = await resolveCgroupPath(config);
  const procSamples = new Map<string, ProcSample[]>(procPids.map(p => [p.name, []]));
  const cgroupSamples: CgroupSample[] = [];
  let procTimer: NodeJS.Timeout | null = null;
  if (procPids.length || cgroupDir) {
    const sampleAll = async () => {
      await Promise.all([
        ...procPids.map(async t => {
          procSamples.get(t.name)?.push(await readProcSample(t.pid));
        }),
        ...(cgroupDir ? [readCgroupSample(cgroupDir).then(s => cgroupSamples.push(s))] : []),
      ]);
    };
    await sampleAll();
    procTimer = setInterval(() => void sampleAll(), config.procIntervalMs);
    procTimer.unref();
  }

  let dashboards: Array<Awaited<ReturnType<typeof startTeacherDashboard>>> = [];
  const socketTracker: SocketTracker = {
    currentConnected: 0,
    peakConnected: 0,
    wiredCount: 0,
    connectAttempts: 0,
    retriesTotal: 0,
    retryHistogram: {},
    connectTimeouts: 0,
    connectErrors: 0,
    connectErrorMessages: {},
    lifecycleDisconnects: 0,
    timeoutCloses: 0,
    unexpectedDisconnects: 0,
    unexpectedReconnects: 0,
    disconnectReasons: {},
  };
  const participants: ParticipantState[] = Array.from({ length: count }, (_, index) => {
    const nisn = nisnPrefix + String(index).padStart(4, "0");
    createdIds.nisns.push(nisn);
    return {
      index,
      nisn,
      name: `Load Siswa ${String(index + 1).padStart(4, "0")}`,
      jar: new CookieJar(),
      studentId: "",
      socket: null,
      socketConnected: false,
      socketWired: false,
      socketClosingReason: "none",
      socketConnectLatenciesMs: [],
      reconnectTotalLatenciesMs: [],
      socketConnectAttempts: 0,
      socketRetries: 0,
      socketTimeouts: 0,
      socketErrors: 0,
      socketDisconnects: 0,
      socketReconnects: 0,
      eventsReceived: {},
      questions: [],
      plannedAnswers: new Map(),
      committedEditIds: new Map(),
      dirtyEdits: new Map(),
      acknowledgedAnswers: new Map(),
      submittedRemainingEdits: new Map(),
      submitMethod: "none",
      submitAccepted: false,
      stagedReady: false,
      waitingVerified: false,
      pacingDelayMs: null,
      dispatchToWaitingMs: null,
      clickToWaitingMs: null,
      receiptVerified: false,
      receiptScore: null,
      receiptCacheValid: false,
      isProctorReporter: false,
      isRecoveryParticipant: false,
      isReconnectParticipant: false,
      isRejoinParticipant: false,
      recoveryVerified: false,
      reconnectVerified: false,
    };
  });

  const proctorCount = Math.floor(count * config.proctorRatio);
  const recoveryCount = count >= 20 ? Math.max(2, Math.floor(count * config.recoveryRatio)) : Math.floor(count * config.recoveryRatio);
  const reconnectCount = count >= 20 ? Math.max(2, Math.floor(count * config.reconnectRatio)) : Math.floor(count * config.reconnectRatio);
  const rejoinCount = reconnectCount > 0 && config.rejoinRatio > 0 ? Math.max(1, Math.floor(reconnectCount * config.rejoinRatio)) : 0;
  for (let i = 0; i < count; i++) {
    if (i < proctorCount) participants[i].isProctorReporter = true;
    if (i >= proctorCount && i < proctorCount + recoveryCount) participants[i].isRecoveryParticipant = true;
    if (i >= proctorCount + recoveryCount && i < proctorCount + recoveryCount + reconnectCount) {
      participants[i].isReconnectParticipant = true;
      if (i - (proctorCount + recoveryCount) < rejoinCount) {
        participants[i].isRejoinParticipant = true;
      }
    }
  }

  try {
    // 1. Bootstrap (measured)
    const bootstrapStarted = performance.now();
    const healthRes = await client.requestMeasured("health", "GET", "/api/health");
    assert.equal(healthRes.code, 200, `Health check failed with ${healthRes.code}`);
    await ensureFreshTeacherToken(teacherAuth, client);

    const gradeRes = await client.requestMeasured("bootstrap_grade", "POST", "/api/academic/grade-levels", {
      jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: { name: `LoadGrade-${runId}-${count}` },
    });
    assert.ok(gradeRes.code === 201 || gradeRes.code === 200, `Grade create failed: ${gradeRes.code}`);
    createdIds.gradeLevelId = gradeRes.body.data.id;

    const classRes = await client.requestMeasured("bootstrap_class", "POST", "/api/academic/classrooms", {
      jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: { gradeLevelId: createdIds.gradeLevelId, name: `LoadClass-${runId}-${count}` },
    });
    assert.ok(classRes.code === 201 || classRes.code === 200, `Classroom create failed: ${classRes.code}`);
    createdIds.classroomId = classRes.body.data.id;

    const subjectRes = await client.requestMeasured("bootstrap_subject", "POST", "/api/subjects", {
      jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: { gradeLevelId: createdIds.gradeLevelId, name: `LoadSubject-${runId}-${count}` },
    });
    assert.ok(subjectRes.code === 201 || subjectRes.code === 200, `Subject create failed: ${subjectRes.code}`);
    createdIds.subjectId = subjectRes.body.data.id;

    const rosterRes = await client.requestMeasured("bootstrap_roster", "POST", "/api/admin/students", {
      jar: teacherAuth.jar,
      bearer: teacherAuth.accessToken,
      body: {
        students: participants.map(p => ({ classroomId: createdIds.classroomId, nisn: p.nisn, name: p.name })),
      },
    });
    assert.equal(rosterRes.code, 201, `Roster create failed: ${JSON.stringify(rosterRes.body)}`);

    const examDurationMinutes = Math.max(5, Math.min(360, Math.ceil(config.durationSec / 60) + 5));
    const examRes = await client.requestMeasured("bootstrap_exam", "POST", "/api/exams", {
      jar: teacherAuth.jar,
      bearer: teacherAuth.accessToken,
      body: {
        title: `Load Exam ${count} (${runId})`,
        durationMinutes: examDurationMinutes,
        classroomId: createdIds.classroomId,
        subjectId: createdIds.subjectId,
        settings: {
          randomize_questions: false,
          randomize_choices: false,
          display_mode: "one_by_one",
          auto_save_interval_seconds: Math.max(5, Math.min(120, Math.round(config.autosaveMs / 1000))),
          show_score_to_student: true,
          allow_answer_review: true,
          question_selection: { mode: "manual" },
        },
        violationPolicy: {
          max_violations: 3,
          action: "lock",
          detect_right_click: true,
          detect_devtools: true,
          detect_tab_switch: true,
          detect_fullscreen_exit: true,
          detect_screenshot: true,
          detect_ip_change: true,
          detect_focus_loss: true,
          detect_split_screen: true,
        },
        questions: buildFixtureQuestions(),
      },
    });
    assert.equal(examRes.code, 201, `Exam create failed: ${JSON.stringify(examRes.body)}`);
    createdIds.examId = examRes.body.data.id;
    const accessCode: string = examRes.body.data.accessCode;
    const bootstrapMs = Math.round(performance.now() - bootstrapStarted);

    let examEndCondition: "teacher_ended" | "deadline_ended" | "already_ended" | "pending" = "pending";
    let phaseError: string | null = null;
    let wiringMs = 0;
    let commonClickEpochIso = "";
    let commonClickWindowMs = 0;
    let connectedBeforeSubmit = 0;
    let connectedAfterEnd = 0;
    let admitted: ParticipantState[] = [];

    try {
      // 2. Wiring: two teacher dashboards + staged pre-click checks + common-click bounded admission + sockets
      const wiringStarted = performance.now();
      dashboards = await Promise.all([
        startTeacherDashboard("teacher_dash_1", createdIds.examId, config, client, teacherAuth),
        startTeacherDashboard("teacher_dash_2", createdIds.examId, config, client, teacherAuth),
      ]);

      const stagingRateIntervalMs = 1000 / config.arrivalRate;
      const stagingStarted = performance.now();
      await runPool(participants, config.arrivalConcurrency, async (p, idx) => {
        const targetAt = stagingStarted + idx * stagingRateIntervalMs;
        const wait = targetAt - performance.now();
        if (wait > 0) await delay(wait);

        await client.requestMeasured("session_check_initial", "GET", "/api/exam-session/check", { jar: p.jar });

        const checkRes = await client.requestMeasured("join_check_nisn", "POST", "/api/join/check-nisn", {
          jar: p.jar, body: { nisn: p.nisn }, maxRetries: 6, retryStatuses: [429],
        });
        if (checkRes.code !== 200) return;

        const valRes = await client.requestMeasured("join_validate", "POST", "/api/join/validate", {
          jar: p.jar, body: { code: accessCode, nisn: p.nisn }, maxRetries: 6, retryStatuses: [429],
        });
        if (valRes.code !== 200) return;
        p.stagedReady = true;
      });

      commonClickEpochIso = new Date().toISOString();
      const commonClickAt = performance.now();
      const joinIntervalMs = 1000 / config.arrivalRate;
      await runPool(participants, config.arrivalConcurrency, async (p, idx) => {
        if (!p.stagedReady) return;
        const targetAt = commonClickAt + idx * joinIntervalMs;
        const wait = targetAt - performance.now();
        if (wait > 0) await delay(wait);

        const dispatchedAt = performance.now();
        p.pacingDelayMs = Math.round((dispatchedAt - commonClickAt) * 100) / 100;

        const joinRes = await client.requestMeasured("join", "POST", "/api/join", {
          jar: p.jar, body: { accessCode, nisn: p.nisn }, maxRetries: 8, retryStatuses: [429],
        });
        if (joinRes.code !== 200) return;

        p.studentId = joinRes.body?.data?.student?.id ?? "";
        p.sessionToken = p.jar.get("studentSession");
        const waitRes = await client.requestMeasured("waiting_poll", "GET", "/api/exam-session/waiting", {
          jar: p.jar, maxRetries: 4, retryStatuses: [429],
        });
        if (waitRes.code === 200 && waitRes.body?.data?.student?.id === p.studentId) {
          const verifiedAt = performance.now();
          p.waitingVerified = true;
          p.dispatchToWaitingMs = Math.round((verifiedAt - dispatchedAt) * 100) / 100;
          p.clickToWaitingMs = Math.round((verifiedAt - commonClickAt) * 100) / 100;
        }
      });
      commonClickWindowMs = Math.round((performance.now() - commonClickAt) * 100) / 100;

      // 3. Approve-all & Start exam
      await ensureFreshTeacherToken(teacherAuth, client);
      const acceptRes = await client.requestMeasured("accept_all", "POST", `/api/exams/${createdIds.examId}/students/accept-all`, {
        jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: {},
      });
      const startRes = await client.requestMeasured("exam_start", "POST", `/api/exams/${createdIds.examId}/start`, {
        jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: {},
      });
      assert.equal(acceptRes.code, 200, `accept-all failed: ${acceptRes.code}`);
      assert.equal(startRes.code, 200, `exam start failed: ${startRes.code}`);

      // Load session questions, send initial session heartbeat, and connect participant sockets;
      // start each participant's heartbeat loop as soon as their active session opens (matching exam/session/page.tsx).
      admitted = participants.filter(p => Boolean(p.studentId));
      const participantHeartbeats = new Map<string, { stop: () => void; done: Promise<void> }>();
      const startParticipantHeartbeat = (p: ParticipantState) => {
        if (!p.studentId || participantHeartbeats.has(p.studentId)) return;
        let stop = false;
        const done = (async () => {
          await delay(config.heartbeatMs + Math.random() * Math.min(4000, config.heartbeatMs * 0.25));
          while (!stop) {
            await client.requestMeasured("heartbeat", "POST", "/api/exam-session/heartbeat", { jar: p.jar });
            if (stop) break;
            await delay(config.heartbeatMs + Math.random() * Math.min(4000, config.heartbeatMs * 0.25));
          }
        })();
        participantHeartbeats.set(p.studentId, { stop: () => { stop = true; }, done });
      };

      await runPool(admitted, Math.min(48, Math.max(16, config.arrivalConcurrency)), async (p, idx) => {
        await delay(Math.min(10, Math.floor(2500 / Math.max(1, admitted.length))) * (idx % 100));
        const [sessionRes] = await Promise.all([
          client.requestMeasured("session_load", "GET", "/api/exam-session?limit=200&offset=0", {
            jar: p.jar, maxRetries: 2, retryStatuses: [429],
          }),
          client.requestMeasured("session_initial_heartbeat", "POST", "/api/exam-session/heartbeat", {
            jar: p.jar,
          }),
          connectParticipantSocket(config.socketUrl, config.transports, p, socketTracker, config.socketReconnectAttempts).then(r => r.ok),
        ]);
        if (sessionRes.code === 200 && Array.isArray(sessionRes.body?.data?.questions)) {
          p.questions = sessionRes.body.data.questions.map((q: any) => ({
            id: q.id, type: q.type, orderIndex: q.orderIndex,
          }));
          for (const q of p.questions) {
            p.plannedAnswers.set(q.id, planAnswerForQuestion(p.index, q));
            p.committedEditIds.set(q.id, null);
          }
        }
        startParticipantHeartbeat(p);
      });
      wiringMs = Math.round(performance.now() - wiringStarted);

    // 4. Steady active exam phase: heartbeats, autosave edits, benign proctor reports, recovery & reconnect
    const steadyStarted = performance.now();
    const steadyStopAt = steadyStarted + config.durationSec * 1000;
    const willSubmitManually = (p: ParticipantState) => {
      if (config.endMode === "simultaneous" || config.endMode === "spread") return true;
      return p.index < Math.floor(admitted.length * config.preEndSubmitRatio);
    };

    const refreshWatcher = setInterval(() => {
      void ensureFreshTeacherToken(teacherAuth, client).catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!teacherAuth.refreshFailures.some(f => f.error === msg)) {
          teacherAuth.refreshFailures.push({
            at: new Date().toISOString(),
            kind: "refresh_watcher_error",
            code: 0,
            error: msg,
          });
        }
      });
    }, 60_000);
    refreshWatcher.unref();

    try {
      await runPool(admitted, admitted.length, async (p) => {
        const hbHandle = participantHeartbeats.get(p.studentId);
        if (!p.questions.length) {
          hbHandle?.stop();
          await hbHandle?.done;
          return;
        }
        const manualSubmit = willSubmitManually(p);
        const editSteps: Array<{ qIdx: number; optionOverride?: string }> = [
          ...p.questions.map((_, qIdx) => ({ qIdx })),
          { qIdx: 0, optionOverride: p.index % 3 === 2 ? "C" : "A" },
          { qIdx: 1, optionOverride: p.index % 3 === 2 ? "D" : "A" },
        ];
        for (const step of editSteps) {
          if (step.optionOverride) {
            p.plannedAnswers.set(p.questions[step.qIdx].id, step.optionOverride);
          }
        }

        const stepCount = editSteps.length;
        const stepSpacingMs = Math.max(50, Math.floor((config.durationSec * 1000 * 0.75) / stepCount));
        let nextEditIdx = 0;
        let nextAutosaveAt = steadyStarted + config.autosaveMs * (0.25 + Math.random() * 0.5);
        let nextEditAt = steadyStarted + Math.random() * stepSpacingMs;
        let proctorDone = !p.isProctorReporter;
        let recoveryDone = !p.isRecoveryParticipant;
        let reconnectDone = !p.isReconnectParticipant;
        const midPointAt = steadyStarted + config.durationSec * 450;

        const runProctorReport = async () => {
          if (proctorDone) return;
          proctorDone = true;
          const res = await client.requestMeasured("proctor_benign", "POST", "/api/proctoring/event", {
            jar: p.jar,
            body: {
              eventType: "fullscreen_denied",
              incidentId: randomUUID(),
              metadata: { source: "compatibility_mode", reason: "api_unsupported" },
            },
          });
          if (res.code === 200 && p.index % 2 === 0) {
            await client.requestMeasured("proctor_benign_batch", "POST", "/api/proctoring/events/batch", {
              jar: p.jar,
              body: {
                events: [{
                  eventType: "fullscreen_denied",
                  incidentId: randomUUID(),
                  metadata: { source: "compatibility_mode", reason: "batch_check" },
                }],
              },
            });
          }
        };

        const runRecoveryFlow = async () => {
          if (recoveryDone) return;
          recoveryDone = true;
          for (let v = 0; v < 2; v++) {
            await client.requestMeasured("proctor_recovery_trigger", "POST", "/api/proctoring/event", {
              jar: p.jar,
              body: {
                eventType: "window_blur",
                incidentId: randomUUID(),
                durationMs: 1200,
                metadata: { source: "synthetic_recovery_check" },
              },
            });
          }
          const recRes = await client.requestMeasured("recover", "POST", "/api/exam-session/recover", {
            jar: p.jar,
            body: { acknowledgedCycleCount: 2 },
          });
          if (recRes.code === 200 && recRes.body?.data?.recoveryRequired === false && !recRes.body?.data?.isLocked) {
            p.recoveryVerified = true;
          }
        };

        const runReconnectFlow = async () => {
          if (reconnectDone) return;
          reconnectDone = true;
          const reconnectStarted = performance.now();
          disconnectParticipantSocket(p, "lifecycle");
          await delay(250 + Math.random() * 500);

          if (p.isRejoinParticipant) {
            // Simulate lost studentSession cookie while retaining browser identity so POST /api/join is genuinely required.
            p.jar.delete("studentSession");
            p.sessionToken = undefined;
          }

          let needsJoin = !p.jar.get("studentSession");
          let sockOutcome: { ok: boolean; authRejected: boolean } = { ok: false, authRejected: false };

          if (!needsJoin) {
            sockOutcome = await connectParticipantSocket(
              config.socketUrl,
              config.transports,
              p,
              socketTracker,
              config.socketReconnectAttempts
            );
            if (!sockOutcome.ok && sockOutcome.authRejected) {
              needsJoin = true;
            }
          }

          if (needsJoin) {
            const rejoinRes = await client.requestMeasured("reconnect_join", "POST", "/api/join", {
              jar: p.jar,
              body: { accessCode, nisn: p.nisn },
              maxRetries: 4,
              retryStatuses: [429],
            });
            if (rejoinRes.code === 200) {
              p.sessionToken = p.jar.get("studentSession");
              sockOutcome = await connectParticipantSocket(
                config.socketUrl,
                config.transports,
                p,
                socketTracker,
                config.socketReconnectAttempts
              );
            }
          }

          if (sockOutcome.ok) p.socketReconnects += 1;

          // Match exam/session/page.tsx reconnect sequence: heartbeat + sync(waiting + session load).
          const [hbRes, waitRes, reloadRes] = await Promise.all([
            client.requestMeasured("reconnect_heartbeat", "POST", "/api/exam-session/heartbeat", { jar: p.jar }),
            client.requestMeasured("reconnect_waiting", "GET", "/api/exam-session/waiting", { jar: p.jar }),
            client.requestMeasured("reconnect_session_load", "GET", "/api/exam-session?limit=200&offset=0", { jar: p.jar }),
          ]);

          p.reconnectTotalLatenciesMs.push(performance.now() - reconnectStarted);

          if (
            sockOutcome.ok &&
            hbRes.code === 200 &&
            waitRes.code === 200 &&
            reloadRes.code === 200 &&
            Array.isArray(reloadRes.body?.data?.answers)
          ) {
            const reloadedMap = new Map<string, string>(
              reloadRes.body.data.answers.map((a: any) => [String(a.questionId), String(a.selectedOption ?? "")])
            );
            let allAckPresent = true;
            for (const [qId, opt] of p.acknowledgedAnswers.entries()) {
              if (reloadedMap.get(qId) !== opt) {
                allAckPresent = false;
                break;
              }
            }
            p.reconnectVerified = allAckPresent;
          }
        };

        try {
          while (performance.now() < steadyStopAt) {
            const now = performance.now();

            while (nextEditIdx < stepCount && performance.now() >= nextEditAt) {
              const step = editSteps[nextEditIdx++];
              const q = p.questions[step.qIdx];
              const selectedOption = step.optionOverride ?? p.plannedAnswers.get(q.id) ?? "A";
              const existingDirty = p.dirtyEdits.get(q.id);
              const baseEditId = existingDirty ? existingDirty.baseEditId : (p.committedEditIds.get(q.id) ?? null);
              p.dirtyEdits.set(q.id, {
                questionId: q.id,
                selectedOption,
                baseEditId,
                editId: randomUUID(),
              });
              nextEditAt += stepSpacingMs;
            }

            if (now >= nextAutosaveAt && p.dirtyEdits.size > 0) {
              const reserve = manualSubmit && config.saveMode === "batch" && nextEditIdx >= stepCount - 2 ? 2 : 0;
              const maxPerTick = config.saveMode === "single" ? 8 : Infinity;
              await flushParticipantEdits(p, client, config, reserve, maxPerTick);
              nextAutosaveAt = performance.now() + config.autosaveMs + Math.random() * Math.min(3000, config.autosaveMs * 0.2);
            }

            if (now >= midPointAt) {
              await runProctorReport();
              await runRecoveryFlow();
              await runReconnectFlow();
            }

            const nextEventAt = Math.min(steadyStopAt, nextAutosaveAt, nextEditAt);
            const sleepMs = Math.max(100, Math.min(500, nextEventAt - performance.now()));
            await delay(sleepMs);
          }

          await runProctorReport();
          await runRecoveryFlow();
          await runReconnectFlow();

          // Ensure all planned edits exist as dirty edits before submission
          while (nextEditIdx < stepCount) {
            const step = editSteps[nextEditIdx++];
            const q = p.questions[step.qIdx];
            const selectedOption = step.optionOverride ?? p.plannedAnswers.get(q.id) ?? "A";
            const existingDirty = p.dirtyEdits.get(q.id);
            const baseEditId = existingDirty ? existingDirty.baseEditId : (p.committedEditIds.get(q.id) ?? null);
            p.dirtyEdits.set(q.id, {
              questionId: q.id,
              selectedOption,
              baseEditId,
              editId: randomUUID(),
            });
          }

          if (manualSubmit) {
            if (config.saveMode === "batch") {
              await flushParticipantEdits(p, client, config, Math.min(3, p.dirtyEdits.size));
            } else {
              await flushParticipantEdits(p, client, config, 0);
            }
          } else {
            await flushParticipantEdits(p, client, config, 0);
          }
        } finally {
          hbHandle?.stop();
          await hbHandle?.done;
        }
      });
    } finally {
      clearInterval(refreshWatcher);
      for (const hb of participantHeartbeats.values()) {
        hb.stop();
      }
      await Promise.all([...participantHeartbeats.values()].map(hb => hb.done));
    }

    // 5. End phase: simultaneous submit, spread submit, deadline auto-end, or teacher end
    connectedBeforeSubmit = socketTracker.currentConnected;
    const manualSubmitters = admitted.filter(willSubmitManually);
    const submitSpread = config.endMode === "spread" ? config.submitSpreadMs : 0;

    await runPool(manualSubmitters, manualSubmitters.length, async (p, idx) => {
      if (submitSpread > 0) {
        await delay((idx / Math.max(1, manualSubmitters.length)) * submitSpread);
      }
      const remainingEdits = [...p.dirtyEdits.values()];
      const submitBody = config.saveMode === "batch" ? { edits: remainingEdits } : undefined;
      const submitRes = await client.requestMeasured("submit", "POST", "/api/exam-session/submit", {
        jar: p.jar,
        body: submitBody,
        maxRetries: 2,
        retryStatuses: [429],
      });
      p.submitMethod = "manual";
      if (submitRes.code === 200 && submitRes.body?.data?.submittedAt) {
        p.submitAccepted = true;
        if (config.saveMode === "batch") {
          for (const edit of remainingEdits) {
            p.submittedRemainingEdits.set(edit.questionId, edit.selectedOption);
            p.dirtyEdits.delete(edit.questionId);
          }
        }
        // Align with exam/session/page.tsx navigating to /exam/done on acknowledged submit.
        disconnectParticipantSocket(p);
      }
    });

    await ensureFreshTeacherToken(teacherAuth, client);
    if (config.endMode === "deadline") {
      const deadlineAt = new Date(Date.now() + 6000).toISOString();
      const updRes = await client.requestMeasured("exam_update_deadline", "PUT", `/api/exams/${createdIds.examId}`, {
        jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: { endTime: deadlineAt },
      });
      if (updRes.code === 200) {
        const waitDeadline = performance.now() + 25_000;
        while (performance.now() < waitDeadline) {
          const currentExam = await prismaClient.exam.findUnique({ where: { id: createdIds.examId }, select: { status: true } });
          if (currentExam?.status === "ended") {
            examEndCondition = "deadline_ended";
            break;
          }
          await delay(250);
        }
      } else {
        const examRead = await client.requestMeasured("exam_status_check", "GET", `/api/exams/${createdIds.examId}`, {
          jar: teacherAuth.jar, bearer: teacherAuth.accessToken,
        });
        if (examRead.body?.data?.status === "ended") {
          examEndCondition = "already_ended";
        } else {
          throw new Error(`Failed to update exam endTime: ${updRes.code} ${JSON.stringify(updRes.body)}`);
        }
      }
    } else {
      const endRes = await client.requestMeasured("exam_end", "PUT", `/api/exams/${createdIds.examId}/status`, {
        jar: teacherAuth.jar, bearer: teacherAuth.accessToken, body: { status: "ended" },
      });
      if (endRes.code === 200) {
        examEndCondition = "teacher_ended";
      } else {
        const examRead = await client.requestMeasured("exam_status_check", "GET", `/api/exams/${createdIds.examId}`, {
          jar: teacherAuth.jar, bearer: teacherAuth.accessToken,
        });
        if (examRead.body?.data?.status === "ended") {
          examEndCondition = "already_ended";
        } else {
          throw new Error(`Teacher end failed: ${endRes.code} ${JSON.stringify(endRes.body)}`);
        }
      }
    }

    for (const p of admitted) {
      if (p.submitMethod === "none") p.submitMethod = "auto_collected";
    }
    // Allow brief window for exam_ended broadcast, then close remaining participant sockets like navigating to /exam/done.
    await delay(250);
    for (const p of admitted) {
      disconnectParticipantSocket(p);
    }
    await delay(50);
    connectedAfterEnd = socketTracker.currentConnected;

    } catch (err) {
      phaseError = err instanceof Error ? err.message : String(err);
      for (const p of admitted) {
        disconnectParticipantSocket(p);
      }
    }

    // 6. Wait for grading_jobs completion (preserved even if teacher end confirmation failed after students submitted)
    try {
      const submittedCountInDb = admitted.length
        ? await prismaClient.student.count({ where: { examId: createdIds.examId, status: "submitted" } })
        : 0;
      if (submittedCountInDb > 0) {
        const expectedJobs = examEndCondition === "pending" ? submittedCountInDb : admitted.length;
        const gradingWaitDeadline = performance.now() + config.gradingTimeoutMs;
        while (performance.now() < gradingWaitDeadline) {
          const pending = await prismaClient.gradingJob.count({
            where: { student: { examId: createdIds.examId }, status: { in: ["queued", "processing"] } },
          });
          const totalJobs = await prismaClient.gradingJob.count({ where: { student: { examId: createdIds.examId } } });
          if (totalJobs >= expectedJobs && pending === 0) break;
          await delay(250);
        }

        // 7. Grading receipts + post-submit isolation checks
        const receiptParticipants = examEndCondition === "pending"
          ? admitted.filter(p => p.submitAccepted)
          : admitted;
        await runPool(receiptParticipants, Math.min(64, Math.max(16, receiptParticipants.length)), async p => {
          const receiptRes = await client.requestMeasured("receipt", "GET", "/api/exam-session/receipt", { jar: p.jar });
          if (receiptRes.code === 200) {
            p.receiptVerified = receiptRes.body?.data?.gradingStatus === "completed";
            p.receiptScore = receiptRes.body?.data?.score ?? null;
            p.receiptCacheValid = Boolean(receiptRes.cacheControl?.includes("no-store"));
          }
        });

        if (receiptParticipants.length >= 2) {
          const crossReceipt = await client.requestMeasured("receipt_isolation_check", "GET", `/api/exam-session/receipt?studentId=${receiptParticipants[1].studentId}`, { jar: receiptParticipants[0].jar });
          assert.equal(crossReceipt.code, 404, "Cross-student receipt access must return 404");
          const postSubmitSave = await client.requestMeasured("post_submit_answer_deny", "POST", "/api/exam-session/answer", {
            jar: receiptParticipants[0].jar,
            body: { questionId: receiptParticipants[0].questions[0]?.id ?? randomUUID(), selectedOption: "B" },
          });
          assert.equal(postSubmitSave.code, 403, "Post-submit answer must return 403");
        }
      }
    } catch (err) {
      const postEndErr = err instanceof Error ? err.message : String(err);
      phaseError = phaseError ? `${phaseError} | post_end: ${postEndErr}` : postEndErr;
    }

    // 8. Independent Failure Evidence, Loss Checks, Queue/PG/Socket/Process Outcomes
    const [dbQuestions, dbStudents, dbJobs, dbEvents, dbStatusCounts, dbActivity, dbStats, pgStatements] = await Promise.all([
      prismaClient.question.findMany({
        where: { examId: createdIds.examId },
        select: { id: true, type: true, points: true, correctAnswer: true, options: true },
      }),
      prismaClient.student.findMany({
        where: { examId: createdIds.examId },
        select: {
          id: true,
          status: true,
          isLocked: true,
          recoveryRequired: true,
          recoveredCycleCount: true,
          submittedAt: true,
          answers: { select: { questionId: true, selectedOption: true, isCorrect: true } },
        },
      }),
      prismaClient.gradingJob.findMany({
        where: { student: { examId: createdIds.examId } },
        include: { student: { select: { submittedAt: true } } },
      }),
      prismaClient.proctoringEvent.groupBy({
        by: ["eventType"],
        where: { examId: createdIds.examId },
        _count: { id: true },
      }),
      prismaClient.student.groupBy({
        by: ["status"],
        where: { examId: createdIds.examId },
        _count: { id: true },
      }),
      prismaClient.$queryRaw<Array<{ state: string | null; count: number }>>`
        SELECT state, count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() GROUP BY state
      `,
      prismaClient.$queryRaw<Array<Record<string, unknown>>>`
        SELECT numbackends::int, xact_commit::bigint::text, xact_rollback::bigint::text,
               blks_read::bigint::text, blks_hit::bigint::text, deadlocks::bigint::text,
               temp_bytes::bigint::text
        FROM pg_stat_database WHERE datname = current_database()
      `,
      prismaClient.$queryRaw<Array<{ extname: string }>>`
        SELECT extname FROM pg_extension WHERE extname = 'pg_stat_statements'
      `.then(rows => rows.length ? prismaClient.$queryRaw<Array<{ calls: string; totalMs: number; meanMs: number; query: string }>>`
        SELECT calls::bigint::text AS calls, round(total_exec_time::numeric, 2)::float8 AS "totalMs",
               round(mean_exec_time::numeric, 2)::float8 AS "meanMs", left(query, 120) AS query
        FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 8
      ` : null),
    ]);

    const dbStudentMap = new Map(dbStudents.map(s => [s.id, s]));
    const dbJobMap = new Map(dbJobs.map(j => [j.studentId, j]));
    const scoredQuestions: ScoredQuestion[] = dbQuestions;

    const failureEvidence: Array<Record<string, unknown>> = [];
    let ackExpected = 0;
    let ackMatched = 0;
    let ackMissing = 0;
    let ackMismatched = 0;
    let submitEditsExpected = 0;
    let submitEditsMatched = 0;
    let submitEditsMissing = 0;
    let submitEditsMismatched = 0;
    let scoreMismatches = 0;
    let receiptMismatches = 0;
    let recoveryFailures = 0;
    let reconnectFailures = 0;

    for (const p of participants) {
      if (!p.studentId) {
        if (failureEvidence.length < 20) failureEvidence.push({ kind: "admission_missing", index: p.index, nisn: p.nisn });
        continue;
      }
      const dbStudent = dbStudentMap.get(p.studentId);
      const dbAnswersMap = new Map((dbStudent?.answers ?? []).map(a => [a.questionId, a.selectedOption ?? ""]));

      for (const [qId, opt] of p.acknowledgedAnswers.entries()) {
        if (p.submittedRemainingEdits.has(qId)) continue;
        ackExpected += 1;
        const actual = dbAnswersMap.get(qId);
        if (actual === undefined) {
          ackMissing += 1;
          if (failureEvidence.length < 20) failureEvidence.push({ kind: "ack_autosave_missing", studentId: p.studentId, questionId: qId, expected: opt });
        } else if (actual !== opt) {
          ackMismatched += 1;
          if (failureEvidence.length < 20) failureEvidence.push({ kind: "ack_autosave_mismatch", studentId: p.studentId, questionId: qId, expected: opt, actual });
        } else {
          ackMatched += 1;
        }
      }

      if (p.submitAccepted && config.saveMode === "batch") {
        for (const [qId, opt] of p.submittedRemainingEdits.entries()) {
          submitEditsExpected += 1;
          const actual = dbAnswersMap.get(qId);
          if (actual === undefined) {
            submitEditsMissing += 1;
            if (failureEvidence.length < 20) failureEvidence.push({ kind: "submit_edit_missing", studentId: p.studentId, questionId: qId, expected: opt });
          } else if (actual !== opt) {
            submitEditsMismatched += 1;
            if (failureEvidence.length < 20) failureEvidence.push({ kind: "submit_edit_mismatch", studentId: p.studentId, questionId: qId, expected: opt, actual });
          } else {
            submitEditsMatched += 1;
          }
        }
      }

      const job = dbJobMap.get(p.studentId);
      if (job?.status === "completed") {
        const expectedGrade = calculateScore(scoredQuestions, (dbStudent?.answers ?? []) as ScoredAnswer[]);
        if (
          job.finalScore !== expectedGrade.finalScore ||
          job.pendingManualCount !== expectedGrade.pendingManualCount ||
          job.totalQuestions !== scoredQuestions.length
        ) {
          scoreMismatches += 1;
          if (failureEvidence.length < 20) {
            failureEvidence.push({
              kind: "grading_score_mismatch",
              studentId: p.studentId,
              jobScore: job.finalScore,
              expectedScore: expectedGrade.finalScore,
            });
          }
        }
        if (!p.receiptVerified || !p.receiptCacheValid || p.receiptScore !== job.finalScore) {
          receiptMismatches += 1;
          if (failureEvidence.length < 20) {
            failureEvidence.push({
              kind: "receipt_mismatch",
              studentId: p.studentId,
              receiptVerified: p.receiptVerified,
              receiptCacheValid: p.receiptCacheValid,
              receiptScore: p.receiptScore,
              jobScore: job.finalScore,
            });
          }
        }
      }

      if (p.isRecoveryParticipant && (!p.recoveryVerified || dbStudent?.isLocked || dbStudent?.recoveryRequired)) {
        recoveryFailures += 1;
        if (failureEvidence.length < 20) {
          failureEvidence.push({
            kind: "recovery_failure",
            studentId: p.studentId,
            recoveryVerified: p.recoveryVerified,
            isLocked: dbStudent?.isLocked,
            recoveryRequired: dbStudent?.recoveryRequired,
          });
        }
      }

      if (p.isReconnectParticipant && !p.reconnectVerified) {
        reconnectFailures += 1;
        if (failureEvidence.length < 20) {
          failureEvidence.push({ kind: "reconnect_failure", studentId: p.studentId });
        }
      }
    }

    const jobStatusCounts: Record<string, number> = {};
    const gradingLagMs: number[] = [];
    let jobRetries = 0;
    for (const job of dbJobs) {
      jobStatusCounts[job.status] = (jobStatusCounts[job.status] ?? 0) + 1;
      jobRetries += Math.max(0, job.attempts - 1);
      if (job.completedAt && job.student.submittedAt) {
        gradingLagMs.push(job.completedAt.getTime() - job.student.submittedAt.getTime());
      }
    }

    const totals = metrics.totals();
    const submittedDbCount = dbStudents.filter(s => s.status === "submitted").length;
    const completedJobs = jobStatusCounts.completed ?? 0;

    const integrityChecks = {
      noPhaseError: phaseError === null,
      allAdmitted: admitted.length === count,
      allSubmitted: submittedDbCount === count,
      autosaveLossFree: ackMissing === 0 && ackMismatched === 0 && ackMatched === ackExpected,
      submitRemainingEditsLossFree: submitEditsMissing === 0 && submitEditsMismatched === 0 && submitEditsMatched === submitEditsExpected,
      allGradingCompleted: completedJobs === count && (jobStatusCounts.failed ?? 0) === 0,
      gradingScoreExact: scoreMismatches === 0,
      receiptsConsistent: receiptMismatches === 0,
      recoveryPassed: recoveryFailures === 0,
      reconnectPassed: reconnectFailures === 0,
      zeroServer5xx: totals.server5xx === 0,
      zeroTransportErrors: totals.transportErrors === 0,
    };
    const integrityPassed = Object.values(integrityChecks).every(Boolean);

    const endpointSnapshot = metrics.snapshot() as Record<string, any>;
    const autosaveMetricKey = config.saveMode === "batch" ? "autosave_batch" : "autosave_single";
    const submitP95 = endpointSnapshot.submit?.latencyOkMs?.p95 ?? null;
    const autosaveP95 = endpointSnapshot[autosaveMetricKey]?.latencyOkMs?.p95 ?? null;
    const gradingLagStats = summarizeLatencies(gradingLagMs);

    const clickToWaitingStats = summarizeLatencies(
      participants.map(p => p.clickToWaitingMs).filter((v): v is number => v !== null)
    );
    const pacingDelayStats = summarizeLatencies(
      participants.map(p => p.pacingDelayMs).filter((v): v is number => v !== null)
    );
    const dispatchToWaitingStats = summarizeLatencies(
      participants.map(p => p.dispatchToWaitingMs).filter((v): v is number => v !== null)
    );
    const waitingVerifiedCount = participants.filter(p => p.waitingVerified).length;
    const clickToWaitingPassed =
      waitingVerifiedCount === count &&
      clickToWaitingStats.max !== null &&
      clickToWaitingStats.max <= config.maxClickToWaitingMs;

    const sloEvaluation = {
      independentFromIntegrity: true,
      thresholdsMs: {
        clickToWaitingMax: config.maxClickToWaitingMs,
        submitP95: config.sloSubmitP95Ms,
        autosaveP95: config.sloAutosaveP95Ms,
        gradingP95: config.sloGradingP95Ms,
      },
      observedMs: {
        clickToWaitingMax: clickToWaitingStats.max,
        dispatchToWaitingP95: dispatchToWaitingStats.p95,
        submitP95,
        autosaveP95,
        gradingP95: gradingLagStats.p95,
      },
      passed: {
        clickToWaitingMax: clickToWaitingPassed,
        submitP95: submitP95 === null ? null : submitP95 <= config.sloSubmitP95Ms,
        autosaveP95: autosaveP95 === null ? null : autosaveP95 <= config.sloAutosaveP95Ms,
        gradingP95: gradingLagStats.p95 === null ? null : gradingLagStats.p95 <= config.sloGradingP95Ms,
      },
    };

    const socketConnectLatencies = participants.flatMap(p => p.socketConnectLatenciesMs);
    const reconnectTotalLatencies = participants.flatMap(p => p.reconnectTotalLatenciesMs);
    const socketEventsAgg: Record<string, number> = {};
    for (const p of participants) {
      for (const [k, v] of Object.entries(p.eventsReceived)) {
        socketEventsAgg[k] = (socketEventsAgg[k] ?? 0) + v;
      }
    }

    const externalProcessSummary: Record<string, unknown> = {};
    for (const [name, samples] of procSamples.entries()) {
      externalProcessSummary[name] = summarizeProcSamples(samples);
    }
    if (cgroupSamples.length) {
      externalProcessSummary.cgroup = summarizeCgroupSamples(cgroupSamples);
    }

    const report = {
      count,
      config: {
        url: config.url.href,
        socketUrl: config.socketUrl.href,
        saveMode: config.saveMode,
        batchPath: config.batchPath,
        endMode: config.endMode,
        durationSec: config.durationSec,
        transports: config.transports,
        socketReconnectAttempts: config.socketReconnectAttempts,
        rejoinRatio: config.rejoinRatio,
      },
      bootstrapMs,
      wiringMs,
      examEndCondition,
      phaseError,
      admission: {
        commonClickEpochIso,
        commonClickWindowMs,
        stagedCount: participants.filter(p => p.stagedReady).length,
        admittedCount: admitted.length,
        waitingVerifiedCount,
        maxClickToWaitingBudgetMs: config.maxClickToWaitingMs,
        withinBudget: clickToWaitingPassed,
        clickToWaitingMs: clickToWaitingStats,
        pacing: {
          arrivalRateRps: config.arrivalRate,
          arrivalConcurrency: config.arrivalConcurrency,
          pacingDelayMs: pacingDelayStats,
        },
        dispatchToWaitingMs: dispatchToWaitingStats,
        differencesFromRealBrowser: [
          "Pre-stages /api/exam-session/check, /api/join/check-nisn, and /api/join/validate before a shared commonClickAt timestamp rather than interleaved human typing",
          "Uses bounded issuance (arrivalRate + arrivalConcurrency + Retry-After jitter) from commonClickAt: clickToWaitingMs measures the full paced wave from commonClickAt (including pacingDelayMs), whereas dispatchToWaitingMs measures per-client POST /api/join through waiting verification",
          "Shares Node http.Agent sockets and loopback IP unless fronted by distinct client IPs, and skips browser DOM/React/MathLive rendering",
        ],
      },
      http: endpointSnapshot,
      sockets: {
        participants: {
          attempted: admitted.length,
          wiredCount: socketTracker.wiredCount,
          peakConnected: socketTracker.peakConnected,
          connectedBeforeSubmit,
          connectedAfterEnd,
          connectedFinal: participants.filter(p => p.socketConnected).length,
          connectAttempts: socketTracker.connectAttempts,
          retriesTotal: socketTracker.retriesTotal,
          retryHistogram: socketTracker.retryHistogram,
          connectLatenciesMs: summarizeLatencies(socketConnectLatencies),
          reconnectTotalLatenciesMs: summarizeLatencies(reconnectTotalLatencies),
          timeouts: socketTracker.connectTimeouts,
          errors: socketTracker.connectErrors,
          errorMessages: socketTracker.connectErrorMessages,
          disconnects: participants.reduce((acc, p) => acc + p.socketDisconnects, 0),
          lifecycleDisconnects: socketTracker.lifecycleDisconnects,
          timeoutCloses: socketTracker.timeoutCloses,
          unexpectedDisconnects: socketTracker.unexpectedDisconnects,
          unexpectedReconnects: socketTracker.unexpectedReconnects,
          disconnectReasons: socketTracker.disconnectReasons,
          reconnects: participants.reduce((acc, p) => acc + p.socketReconnects, 0),
          rejoinViaJoinCount: rejoinCount,
          eventsReceived: socketEventsAgg,
        },
        teacherDashboards: dashboards.map(d => d.summary()),
        teacherAuth: {
          refreshFailureCount: teacherAuth.refreshFailures.length,
          reloginCount: teacherAuth.reloginCount,
          refreshFailures: teacherAuth.refreshFailures,
        },
      },
      queue: {
        jobsTotal: dbJobs.length,
        statusCounts: jobStatusCounts,
        retriesTotal: jobRetries,
        gradingLagMs: gradingLagStats,
      },
      pg: {
        studentsByStatus: Object.fromEntries(dbStatusCounts.map(r => [r.status, r._count.id])),
        answersTotal: dbStudents.reduce((acc, s) => acc + s.answers.length, 0),
        proctoringEventsByType: Object.fromEntries(dbEvents.map(e => [e.eventType, e._count.id])),
        activity: dbActivity,
        databaseStats: dbStats[0] ?? null,
        topStatements: pgStatements,
      },
      externalProcesses: externalProcessSummary,
      integrity: {
        passed: integrityPassed,
        checks: integrityChecks,
        counts: {
          admitted: admitted.length,
          submittedDb: submittedDbCount,
          ackExpected,
          ackMatched,
          ackMissing,
          ackMismatched,
          submitEditsExpected,
          submitEditsMatched,
          submitEditsMissing,
          submitEditsMismatched,
          scoreMismatches,
          receiptMismatches,
          recoveryCount,
          recoveryFailures,
          reconnectCount,
          reconnectFailures,
          server5xx: totals.server5xx,
          transportErrors: totals.transportErrors,
          httpTimeouts: totals.httpTimeouts,
        },
        failureEvidenceSamples: failureEvidence,
      },
      slo: sloEvaluation,
    };

    console.log(JSON.stringify(report));
    return report;
  } finally {
    if (procTimer) clearInterval(procTimer);
    for (const d of dashboards) d.stop();
    for (const p of participants) p.socket?.disconnect();
    client.destroy();

    if (createdIds.examId) {
      const browserIds = (await prismaClient.student.findMany({
        where: { examId: createdIds.examId, browserIdentityId: { not: null } },
        select: { browserIdentityId: true },
      })).map(s => s.browserIdentityId!).filter(Boolean);

      await prismaClient.$transaction([
        prismaClient.proctoringEvent.deleteMany({ where: { examId: createdIds.examId } }),
        prismaClient.warning.deleteMany({ where: { examId: createdIds.examId } }),
        prismaClient.answer.deleteMany({ where: { student: { examId: createdIds.examId } } }),
        prismaClient.gradingJob.deleteMany({ where: { student: { examId: createdIds.examId } } }),
        prismaClient.studentBrowserLease.deleteMany({ where: { nisn: { in: createdIds.nisns } } }),
        prismaClient.browserStudent.deleteMany({ where: { student: { examId: createdIds.examId } } }),
        prismaClient.student.deleteMany({ where: { examId: createdIds.examId } }),
        ...(browserIds.length ? [prismaClient.browserIdentity.deleteMany({ where: { id: { in: browserIds } } })] : []),
        prismaClient.exam.deleteMany({ where: { id: createdIds.examId } }),
      ]);
    }
    if (createdIds.classroomId) {
      await prismaClient.classroomStudent.deleteMany({ where: { classroomId: createdIds.classroomId } });
      await prismaClient.classroom.deleteMany({ where: { id: createdIds.classroomId } });
    }
    if (createdIds.subjectId) await prismaClient.subject.deleteMany({ where: { id: createdIds.subjectId } });
    if (createdIds.gradeLevelId) await prismaClient.gradeLevel.deleteMany({ where: { id: createdIds.gradeLevelId } });
  }
}

async function main() {
  const config = parseCliArgs(process.argv.slice(2));
  assertDisposableDbEnv();
  const [{ prisma }, { hashPassword }] = await Promise.all([import("@/lib/prisma"), import("@/lib/auth")]);
  prismaClient = prisma;
  hashPasswordFn = hashPassword;

  const [target] = await prismaClient.$queryRaw<Array<{ name: string; localSocket: boolean }>>`
    SELECT current_database() AS name, inet_server_addr() IS NULL AS "localSocket"
  `;
  assert.ok(target?.localSocket === true && DISPOSABLE_DB_RE.test("/" + target.name), `Refusing non-disposable DB: ${JSON.stringify(target)}`);

  const teacherAuth = await createTeacherSession(config);
  const reports = [];
  let anyIntegrityFail = false;
  let anySloFail = false;

  try {
    for (const count of config.counts) {
      const report = await runScenario(count, config, teacherAuth);
      reports.push(report);
      if (!report.integrity.passed) anyIntegrityFail = true;
      if (!report.admission.withinBudget) anySloFail = true;
      const sloValues = Object.values(report.slo.passed);
      if (sloValues.some(v => v === false)) anySloFail = true;
    }
  } finally {
    if (config.outputJson) {
      await writeFile(config.outputJson, JSON.stringify({ generatedAt: new Date().toISOString(), reports }, null, 2));
    }
    await prismaClient.refreshToken.deleteMany({ where: { teacherId: teacherAuth.teacherId } });
    await prismaClient.teacher.deleteMany({ where: { id: teacherAuth.teacherId } });
  }

  const anyClickBudgetFail = reports.some(r => !r.admission.withinBudget);
  if (anyIntegrityFail || anyClickBudgetFail) {
    process.exitCode = 1;
  } else if (config.enforceSlo && anySloFail) {
    process.exitCode = 2;
  }
}

main()
  .catch(err => {
    console.error(err instanceof Error ? err.stack ?? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (prismaClient) await prismaClient.$disconnect();
  });
