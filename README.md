# LockIt (EduQuas)

Online examination platform with web-based browser proctoring (`eduquas-monorepo` / EduQuas).

## Key Features

- Exam and question bank management with XML import and media storage
- Grade levels, classrooms, and subjects management
- Browser identity tracking and student browser lease enforcement
- Proctoring event and warning tracking
- Admission history and automated grading jobs
- Optional Redis caching for dashboard summaries (falls back directly to PostgreSQL if unavailable)

## Tech Stack

- **Monorepo**: npm workspaces (`frontend/` and `backend/`)
- **Frontend**: Next.js participant portal (TypeScript, Tiptap)
- **Backend**: Node.js, TypeScript, Next.js API/server, Prisma ORM
- **Database**: PostgreSQL (optional Redis)
- **Deployment**: Docker Compose (`ghcr.io/amdqeis/lockit`)

## Project Structure

```text
frontend/    # Participant exam portal (see frontend/README.md)
backend/     # API server, Prisma schema, migrations, scripts, and media storage
deploy/      # Production deployment guide (see deploy/README.md)
docs/        # Product, database, flow, UI, audit, and load testing docs
```

## Prerequisites and Local Setup

Prerequisites: Node.js and PostgreSQL.

```bash
npm install
cp backend/.env.example backend/.env
```

Edit `backend/.env` and configure at least `DATABASE_URL` and 64+ character secrets for `JWT_ACCESS_SECRET` (and other JWT secrets listed in `backend/.env.example`).

Run Prisma setup and seed:

```bash
npm run prisma:generate --workspace=backend
npm run prisma:migrate --workspace=backend
npm run prisma:seed
```

Start development servers:

```bash
npm run dev
# or
./start.sh
```

By default, `./start.sh` runs the frontend on port `3000` and the backend on port `3001` (see `frontend/README.md` for participant portal details).

## Documentation

- [PRD](docs/PRD.md)
- [Database Schema](docs/DATABASE.md)
- [User Flows](docs/USER_FLOWS.md)
- [Detailed User Flows](docs/DETAIL_USER_FLOW.md)
- [UI Requirements](docs/UI_REQUIREMENTS.md)
- [Load Testing](docs/LOAD_TESTING.md)
- [Participant Frontend](frontend/README.md)
- [Production Deployment](deploy/README.md)
