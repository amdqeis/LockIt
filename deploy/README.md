# Production deployment

The production workflow runs after CI succeeds for the same commit. It expects `/srv/app/EduQuas`, Docker Compose with `--wait`, the external Docker network `caddy_net`, and an existing `backend/.env`. Configure `DATABASE_URL` for a PostgreSQL server reachable from containers (on Linux, a host database can use `host.docker.internal`), three JWT secrets, and `ALLOWED_ORIGINS` with the public HTTPS origin. Compose overrides `PORT` and `NODE_ENV` for the backend. Never commit the actual environment file.

Use `Caddyfile.example` as a starting point on the existing Caddy server and attach that server to `caddy_net`. Replace the example hostname. Caddy sends `/api/` and `/socket.io/` directly to the backend. The frontend forwards `/uploads/exams/` to the backend using its build-time backend URL.

Keep the backend port private. With Caddy as the sole trusted proxy, the production default `EDUQUAS_TRUST_PROXY_HOPS=1` uses the sanitized client IP that Caddy adds to `X-Forwarded-For`. Set `0` for direct server access without a proxy. If another infrastructure proxy is added, restrict it to trusted peers at the ingress, set the actual hop count, and confirm that two client networks reach the backend with distinct IPs before serving an exam.

Admission uses a per-endpoint token bucket per public IP (160-request burst, 80 requests per second refill) across `/api/join/check-nisn`, `/api/join/validate`, and `/api/join`, backed by a 32-request server admission concurrency cap. It separately limits each known browser or join identity to eight requests per endpoint per minute and shares a budget of 20 invalid code or identity attempts per IP per five minutes. These counters live in each backend process. Check connection acquisition time, query latency and HTTP 5xx under the expected load before selecting a production Prisma pool size (10 connections performed best in 1 vCPU / 4 GiB isolated benchmarks). At 300 pupils, authenticated heartbeat and waiting-room polling use per-student limits and conditional 10-second DB writes.

## First installation on an empty database

The migration history begins with alterations to existing tables and cannot initialize an empty database. Before the first production deployment, create a dedicated empty PostgreSQL database and pull the images:

```sh
docker compose pull
docker compose run --rm --no-deps backend node scripts/bootstrap-database.mjs
docker compose up -d --wait --wait-timeout 180
```

The bootstrap refuses databases containing objects, verifies its pinned schema and migration snapshot, creates the schema and verifies it before recording the baseline. It is intentionally a one-time, explicit operation. If it fails after schema creation, stop and inspect the database; do not rerun it against a nonempty database. A future schema or migration change requires reviewing and updating the pinned bootstrap snapshot before using it on a new database.

Subsequent deployments check migration names and checksums before `prisma migrate deploy`. A missing, failed, divergent, or unknown migration history stops deployment for manual investigation. Do not baseline an existing database without first assessing its schema and data. Database migrations can require maintenance windows and backups; image rollback does not reverse schema changes.

The `question_bank_media` and `exam_uploads` named volumes preserve images across container recreation. Back up these volumes together with the database. If an existing installation has files inside a container, copy and verify them before switching to these mounts. Do not prune volumes during deployment.

The CI PostgreSQL database is disposable and uses `prisma db push` to set up integration tests. This does not test the historical migration chain; the one-time bootstrap and subsequent migration guard must also be exercised on a disposable database when changing them.

## Submission and grading at peak load

The backend starts a grading worker with the API. Submit records the receipt and job in PostgreSQL together, and the exam end timer collects remaining active or disconnected attempts in one operation. The existing `grading_jobs` migration is required. No additional database migration or Redis service is needed for this change.

The worker claims up to 24 jobs at a time. A claimed job becomes available again after 60 seconds if a worker stops. After five failed attempts the job stays failed for investigation. To retry failed jobs for one exam on an authorized environment:

```sh
cd backend
pnpm exec tsx --env-file=.env scripts/retry-grading.ts <exam-id>
```

For a local capacity check, use a disposable PostgreSQL database named `eduquas_queue_test` under an isolated Unix socket directory starting with `/tmp/eduquas-queue.`. Initialize it from the current Prisma schema, run a production backend build against that database bound to loopback, and run:

```sh
cd backend
NODE_ENV=production EDUQUAS_LOAD_AUTO_END=1 pnpm exec tsx --env-file=.env scripts/load-grading.ts
```

Set `DATABASE_URL` explicitly for both processes and set `EDUQUAS_LOAD_URL` if the local backend port differs from 3031. The script seeds and removes synthetic data. It tests 100, 400, and 1,000 participants, each with 40 answers, and reports HTTP and grading latency separately. The 1,000-person scenario exercises load, heartbeat, autosave and a simultaneous submit burst. The optional bulk end scenario checks exam closure and recovery of an expired worker claim. For full-lifecycle isolated capacity benchmarking (Caddy + PostgreSQL + frontend + backend inside a 1 vCPU / 4 GiB cgroup across 100/250/500/750/1000 participants and Prisma pool experiments), see [docs/LOAD_TESTING.md](../docs/LOAD_TESTING.md).
