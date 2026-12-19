# Reproducible Load and Full-Lifecycle Testing

This guide documents isolated full-lifecycle load testing using `backend/scripts/load-exam.ts` and queue/grading stress testing using `backend/scripts/load-grading.ts`.

## Safety Fences

Both runners refuse non-isolated targets:

- **Loopback HTTP and Socket.IO only**: `--url` / `EDUQUAS_LOAD_URL` and `--socket-url` / `EDUQUAS_LOAD_SOCKET_URL` must use `http://` or `https://` on `127.0.0.1`, `localhost`, or `::1`.
- **Disposable Unix-socket PostgreSQL only**: `DATABASE_URL` must use a Unix socket path starting with `/tmp/eduquas-` (`?host=/tmp/eduquas-...`) and a database name matching `eduquas_*test` (for example `eduquas_queue_test` or `eduquas_exam_test`), verified at runtime via `SELECT current_database(), inet_server_addr() IS NULL`.
- **Isolated ports and directories**: keep separate ports and `/tmp/eduquas-*` directories when multiple workers or fixtures run concurrently (for example, coordinator staging fixture on `4340/4341/4342/55443` vs an independent check on `3050/3051/55453`).

## Lifecycle Coverage (`backend/scripts/load-exam.ts`)

Each rung in the participant ladder (`100,250,500,750,1000` by default) executes:

1. **Bootstrap (timed)**: `GET /api/health`, disposable ADMIN teacher login (`POST /api/auth/login`, rotated via `POST /api/auth/refresh` across long runs), academic grade/classroom/subject creation, bulk roster creation (`POST /api/admin/students`), and draft exam creation with 40 questions (`38` `single_choice`, `1` `multi_select`, `1` `short_answer`).
2. **Wiring and two teacher dashboards (timed)**: two independent `/teacher-dashboard` Socket.IO clients (`socket.io-client` from `frontend`, each with `forceNew: true` so Socket.IO's `Manager` cache never shares cookies across clients) join `exam:<id>` and poll `/api/exams/<id>/dashboard` and `/api/exams/<id>/students?page=1&pageSize=40&filter=all` using a single-flight `refreshInFlight` / `refreshPending` guard matching `Monitoring.tsx`. Long runs refresh teacher JWTs via single-flight `ensureFreshTeacherToken` (`POST /api/auth/refresh`, with explicit `auth_relogin` fallback and logged `teacherAuth.refreshFailures` so raw refresh errors are never hidden).
3. **Staged pre-click checks and common-click admission**:
   - All `count` clients pre-stage `GET /api/exam-session/check`, `POST /api/join/check-nisn`, and `POST /api/join/validate`.
   - All staged clients share one `commonClickAt` timestamp and issue `POST /api/join` via bounded issuance (`--arrival-rate 70`, `--arrival-concurrency 20`, retrying `429`/`JOIN_CONFLICT` with `Retry-After` + jitter) followed by `GET /api/exam-session/waiting` verification (releasing the admission pool slot immediately without holding it for socket wiring).
   - `clickToWaitingMs` measures the full paced wave from `commonClickAt` through `waiting` verification and continues to enforce `max <= 30,000 ms` (`--max-click-to-waiting-ms 30000`) without altering the original wave target.
   - `pacing.pacingDelayMs` (`dispatchedAt - commonClickAt`) and `dispatchToWaitingMs` (`waitingVerifiedAt - dispatchedAt`, including any `429` retry delays) are reported separately so client pacing is never conflated with single-click admission latency.
4. **Differences from real browser clicks**:
   - Real browsers interleave human typing/reading across `check-nisn`, `validate`, and `join`, whereas the runner pre-stages `check-nisn` and `validate` before `commonClickAt`.
   - Bounded issuance avoids artificial single-origin `429` retry storms while keeping peak concurrency under the backend `activeAdmissions >= 32` guard and `80 req/s` token refill.
   - `clickToWaitingMs` reflects the entire paced wave (`pacingDelayMs + dispatchToWaitingMs`); inspect `dispatchToWaitingMs` for per-client post-click latency and `http.<endpoint>.latencyEndToEndMs` for full retry-inclusive HTTP timing.
   - Node `http.Agent` multiplexes loopback connections and skips React/MathLive/DOM rendering.
5. **Admission and active exam steady phase**:
   - Teacher runs `POST /api/exams/<id>/students/accept-all` and `POST /api/exams/<id>/start`.
   - Participants load `/api/exam-session?limit=200&offset=0`, issue an initial `POST /api/exam-session/heartbeat` (matching `exam/session/page.tsx` mount so `browserHeartbeatAt` does not stay stale across the ramp), and open their `/student-session` Socket.IO connection with browser-matching defaults (`reconnection: true`, `reconnectionDelay: 1000`, `reconnectionDelayMax: 5000`, `randomizationFactor: 0.5`, `timeout: 20000`, `--socket-reconnect-attempts 6`, including jittered retries on transient `CONNECT_ERROR`), then run steady `POST /api/exam-session/heartbeat`, autosave answers, send benign `fullscreen_denied` proctoring reports (`--proctor-ratio 0.15`), and exercise 2-violation `POST /api/exam-session/recover` (`--recovery-ratio 0.05`) and reconnect (`--reconnect-ratio 0.05`).
   - Reconnects model browser behavior: normal Socket.IO reconnects keep existing session cookies and execute Socket.IO reconnect + `heartbeat` + `waiting` + `/api/exam-session` sync without calling `POST /api/join`, while `--rejoin-ratio` (default `0.2` of reconnects, plus auth-rejection fallback) clears `studentSession` to exercise `POST /api/join` only when needed.
   - Socket reporting separates `timeouts`, `timeoutCloses`, `errors` (`connect_error` excluding timeouts, with `errorMessages`), `retryHistogram`, `reconnectTotalLatenciesMs`, `lifecycleDisconnects`, and `unexpectedDisconnects` (`disconnectReasons`).
6. **Save modes**:
   - **Batch mode (default, `--save-mode batch`)**: sends `{ edits: [{ questionId, selectedOption, baseEditId, editId }] }` to `--batch-path` (default `/api/exam-session/answer`) and reuses `{ edits: remainingEdits }` on `POST /api/exam-session/submit`.
   - **Baseline legacy single-save mode (`--save-mode single` or `--legacy-save`)**: sends `{ questionId, selectedOption }` per question to `POST /api/exam-session/answer`, flushes all dirty edits before submit, and sends an empty `POST /api/exam-session/submit` body. Use this mode on pre-batch checkouts.
7. **End modes and receipts**:
   - `--end-mode simultaneous|spread|deadline|teacher` covers simultaneous submit burst, spread submit (`--submit-spread-ms`), `PUT /api/exams/<id>` `endTime` auto-end (`deadline`), and `PUT /api/exams/<id>/status` `{ status: "ended" }` (`teacher`).
   - Waits for `grading_jobs` completion, verifies `GET /api/exam-session/receipt` (`Cache-Control: private, no-store`, exact `calculateScore` match), and runs post-submit isolation checks (`404` cross-student receipt, `403` post-submit answer).
8. **Independent integrity checks and SLOs**:
   - Data loss checks (admission, acknowledged autosave persistence, submit-body remaining edits persistence, grading completeness/exactness, receipts, recovery, reconnect, zero 5xx/transport errors) run unconditionally and independently of SLO latency thresholds.
   - Default SLO thresholds: `--slo-grading-p95-ms 60000`, `--slo-submit-p95-ms 2000`, `--slo-autosave-p95-ms 1500`. Pass `--enforce-slo` to exit non-zero (`2`) on SLO misses; integrity or `maxClickToWaitingMs` failures exit `1`.

## Staging Arrangement: Caddy + 1-Core / 4 GB Aggregate

Run the server stack (PostgreSQL + Backend + Frontend + Caddy) inside one `1 vCPU / 4 GB RAM` cgroup v2 scope, and run `load-exam.ts` **outside** that cgroup so traffic generation does not steal CPU from the target:

1. Build backend and frontend first (outside shared dirty-phase edits):

```sh
cd backend && pnpm build
cd ../frontend && pnpm build
```

2. Create a loopback Caddyfile routing `/api/*`, `/socket.io`, `/socket.io/*`, and `/uploads/exams/*` to the backend port and everything else to the frontend port:

```caddyfile
{
  admin off
  auto_https off
}
http://127.0.0.1:4340 {
  @backend path /api/* /socket.io /socket.io/* /uploads/exams/*
  reverse_proxy @backend 127.0.0.1:4341
  reverse_proxy 127.0.0.1:4342
}
```

3. Start the disposable PG + backend + frontend + Caddy target inside a 1-core / 4 GB systemd user scope (for example using the coordinator fixture `target.sh`):

```sh
db_root=$(mktemp -d /tmp/eduquas-queue.XXXXXX)
systemd-run --user --scope --unit=eduquas-capacity-1c4g \
  -p CPUQuota=100% -p MemoryMax=4G -p MemorySwapMax=0 \
  /path/to/target.sh /path/to/app "$db_root" 10
```

4. Run the baseline legacy single-save smoke check or full 15-minute ladder from a separate shell (outside the cgroup):

```sh
cd backend
source /path/to/env.sh "$db_root" 10

# Baseline legacy single-save smoke (20s, 100 participants):
pnpm exec tsx scripts/load-exam.ts \
  --url http://127.0.0.1:4340 \
  --counts 100 \
  --smoke \
  --legacy-save \
  --cgroup-file "$db_root/cgroup" \
  --pg-data "$db_root/data"

# Production-like 15-minute ladder (100/250/500/750/1000) in baseline legacy mode:
pnpm exec tsx scripts/load-exam.ts \
  --url http://127.0.0.1:4340 \
  --counts 100,250,500,750,1000 \
  --duration-sec 900 \
  --legacy-save \
  --end-mode simultaneous \
  --cgroup-file "$db_root/cgroup" \
  --pg-data "$db_root/data" \
  --output-json /tmp/load-exam-legacy-pool10.json
```

For batch autosave + atomic submit once enabled, omit `--legacy-save` (defaults to `--save-mode batch` and `--batch-path /api/exam-session/answer`).

## External Process Collection

`load-exam.ts` samples external resource usage automatically during each rung when given any of:

- `--cgroup-file <db_root/cgroup>` or `--cgroup-path /sys/fs/cgroup/...`: collects `cpu.stat` (`usage_usec`, `nr_throttled`, `throttled_usec`), `memory.current`, `memory.peak`, and `memory.events` (`oom_kill`).
- `--backend-pid <pid>`, `--caddy-pid <pid>`, `--pg-pid <pid>`, or `--pg-data <db_root/data>`: samples `/proc/<pid>/{status,stat,fd}` for RSS, HWM, threads, open FDs, and CPU user/sys deltas.

## Comparison Runs and Prisma Pool Matrix (`2 / 4 / 6 / 10`)

To compare `connection_limit` values `2`, `4`, `6`, and `10` across repeated runs without mixing stale connection pools:

1. Restart the target stack for each pool size (`connection_limit=2`, `4`, `6`, `10`, keeping `pool_timeout=20`). Restarting also resets in-memory rate-limit state; if running more than 5 repeated invocations within 15 minutes against the same backend process without restarting it, `POST /api/auth/login` will enforce its 5-attempts-per-15-minutes IP limit.
2. Run repeated comparisons (for example `run=1,2,3` per pool size) and save each JSON artifact:

```sh
for pool in 2 4 6 10; do
  db_root=$(mktemp -d /tmp/eduquas-queue.XXXXXX)
  # Start target inside 1c/4G scope with pool=$pool, wait for /api/health == 200
  for run in 1 2 3; do
    cd backend
    EDUQUAS_LOAD_URL=http://127.0.0.1:4340 \
    DATABASE_URL="postgresql://$(id -un)@localhost:55443/eduquas_queue_test?host=$db_root&connection_limit=$pool&pool_timeout=20" \
    pnpm exec tsx scripts/load-exam.ts \
      --counts 100,250,500,750,1000 \
      --duration-sec 900 \
      --legacy-save \
      --cgroup-file "$db_root/cgroup" \
      --pg-data "$db_root/data" \
      --output-json "/tmp/load-exam-pool${pool}-run${run}.json"
  done
  # Stop target scope and clean up $db_root before next pool
done
```

Compare across runs using:
- `admission.clickToWaitingMs` (`p50`, `p95`, `p99`, `max`, `withinBudget`), `admission.pacing.pacingDelayMs`, and `admission.dispatchToWaitingMs`
- `http.<endpoint>.latencyOkMs` (`p50`, `p95`, `p99`), `latencyEndToEndMs`, `timeouts`, `statusPairs`, and `rates`
- `sockets.participants` (`connectAttempts`, `retriesTotal`, `retryHistogram`, `reconnectTotalLatenciesMs`, `timeouts`, `timeoutCloses`, `errors`, `lifecycleDisconnects`, `unexpectedDisconnects`, `disconnectReasons`)
- `queue.gradingLagMs` (`p50`, `p95`, `p99`, `retriesTotal`)
- `pg.activity`, `pg.databaseStats` (`deadlocks`, `xact_rollback`, `blks_read`), and `pg.topStatements`
- `externalProcesses.cgroup` (`cpuDeltaSec`, `throttledCountDelta`, `memoryPeakMb`, `oomKill`)
- `integrity.passed` and `integrity.counts` (always evaluated independently of SLOs)

## Queue-Only Stress Runner (`backend/scripts/load-grading.ts`)

Preserve and run the existing isolated submit/grading burst runner when checking queue/worker behavior alone:

```sh
cd backend
NODE_ENV=production EDUQUAS_LOAD_AUTO_END=1 pnpm exec tsx --env-file=.env scripts/load-grading.ts
```
