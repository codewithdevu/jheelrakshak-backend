# JheelRakshak Backend

Express 5 + TypeScript REST API, Socket.IO real-time server, and standalone BullMQ background worker for **JheelRakshak** — a civic-tech platform for geo-tagged lake protection and grievance resolution in Udaipur.

---

## 1. Project Overview & Backend Responsibilities

The backend repository (`codewithdevu/jheelrakshak-backend`) powers two cleanly separated Node.js runtime processes built from the same TypeScript codebase:

1. **HTTP & Socket.IO API Server (`src/server.ts` -> `dist/server.js`)**
   - Authenticates Citizens, Officers, and Admins via `HttpOnly` JWT cookies (`jr_token`).
   - Enforces Role-Based Access Control (RBAC), Origin/Referer CSRF checks, and Redis-backed rate limiting / login throttling.
   - Validates and sanitizes photo uploads (magic-byte checks + EXIF/GPS stripping) before streaming to Cloudinary.
   - Persists complaints, geospatial `Ward` polygons (`2dsphere`), and notifications in MongoDB.
   - Enqueues asynchronous processing jobs (`PROCESS_NEW_COMPLAINT`) to BullMQ/Redis and broadcasts real-time updates across instances via Redis Pub/Sub and Socket.IO.
2. **Dedicated BullMQ Worker & Recovery Service (`src/worker.ts` -> `dist/worker.js`)**
   - Runs as an independent process (deployed as its own Render web service) that **never** boots Express API routes.
   - Exposes a lightweight `0.0.0.0:${PORT}` HTTP `/health` endpoint for managed hosting probes.
   - Consumes `PROCESS_NEW_COMPLAINT` jobs (`concurrency: 5`) for geospatial ward lookup, rule-based prioritization, duplicate detection, and active-officer assignment or manual-review fallback.
   - Runs a periodic recovery scheduler (`60s`) to replay un-enqueued outbox items and stale `processing` complaints safely.

---

## 2. Architecture

```mermaid
flowchart LR
  Client["Frontend / Browser Client"]
  API["Express API + Socket.IO Server (dist/server.js)"]
  Redis["Redis / Upstash (BullMQ, Pub/Sub, Rate Limiters, Distributed Locks)"]
  Worker["Standalone BullMQ Worker + /health Server (dist/worker.js)"]
  Mongo["MongoDB (2dsphere Geospatial Indexes & Collections)"]
  Cloudinary["Cloudinary (EXIF-Stripped Before/After Media)"]

  Client -->|"HTTPS + jr_token Cookie + Origin CSRF"| API
  Client <-->|"Socket.IO (withCredentials Cookie Auth)"| API
  API -->|"Mongoose Read/Write"| Mongo
  API -->|"Stream Sanitized JPEG/PNG/WebP"| Cloudinary
  API -->|"Enqueue Job (PROCESS_NEW_COMPLAINT)"| Redis
  API <-->|"Publish / Subscribe (jheelrakshak:events)"| Redis
  Worker -->|"Consume Jobs + Lock/Prefix Operations"| Redis
  Worker -->|"Atomic Claim, Lookup Ward, Upsert Notifications"| Mongo
  Worker -->|"Emit Real-Time Complaint Events"| Redis
```

---

## 3. Technology Stack

- **Runtime & Language:** Node.js, TypeScript (`tsc`)
- **HTTP Framework & Security:** Express 5, `helmet`, `cors`, `cookie-parser`, Zod 4 validation
- **Database & Geospatial Engine:** MongoDB + Mongoose 9 (`2dsphere` indexes), `@turf/turf` (`booleanPointInPolygon`)
- **Queue, Locking & Caching:** BullMQ 6, `ioredis` 6, `express-rate-limit` + `rate-limit-redis`
- **Real-Time Messaging:** Socket.IO 4 + Redis Pub/Sub (`jheelrakshak:events`)
- **Media Handling:** Multer (`memoryStorage`), custom magic-byte validator & EXIF/GPS stripper, Cloudinary SDK v2
- **Auth & Cryptography:** `jsonwebtoken` (HS256), `bcryptjs`
- **Tooling & Testing:** Node.js built-in test runner via `tsx --test`, ESLint 10, `typescript-eslint`

---

## 4. Authentication, CSRF & Role-Based Access Control

### Authentication (`src/controllers/authController.ts`, `src/middleware/auth.ts`)
- **Cookie-Only HS256 JWT (`jr_token`):** Tokens are issued strictly in `HttpOnly` cookies (`secure: true`, `sameSite: "none"` in `NODE_ENV=production`; `sameSite: "lax"` otherwise). Bearer headers and Socket.IO `handshake.auth.token` fallbacks are intentionally not accepted.
- **Session Revocation (`tokenVersion` & `isActive`):** Every protected REST call and Socket.IO handshake verifies both the user's `isActive !== false` flag and that `decoded.tokenVersion === user.tokenVersion` in MongoDB. Changing a password or deactivating an officer increments `tokenVersion` and broadcasts `user.deactivated` over Redis Pub/Sub to immediately disconnect active sockets.
- **Fail-Closed Login Throttling (`src/services/loginThrottle.ts`):** Enforces `ACCOUNT_LOGIN_MAX_ATTEMPTS = 5` per 15-minute window using SHA-256 email keys and an atomic Redis Lua `INCR` + `PEXPIRE` script. If Redis is unavailable or times out (`2,000ms`), login fails closed (`HTTP 503`).
- **CSRF Defense (`validateCsrfRequest` in `src/app.ts`):** All `POST`, `PUT`, `PATCH`, and `DELETE` requests validate `Origin` (or `Referer` when a `jr_token` cookie is present) against `FRONTEND_URL`.
- **Shared Rate Limiters (`src/config/rateLimiter.ts`):** Backed by Redis (`rl:${BULLMQ_QUEUE_PREFIX}:${scope}:`) and configured to fail closed (`HTTP 503`) if Redis fails:
  - `global`: `300` requests / 15m (skips `/api/health` and `/api/health/ready`)
  - `auth`: `30` requests / 15m on `/api/auth/register` and `/api/auth/login`
  - `upload`: `20` requests / 15m keyed by `user:${id}` (fallback IP) on complaint creation and resolution uploads

### Role Access Matrix

| Route Prefix / Endpoint | Public | Citizen | Officer | Admin | Purpose |
| --- | --- | --- | --- | --- | --- |
| `GET /api/health`, `GET /api/health/ready` | Yes | Yes | Yes | Yes | API liveness & bounded dependency readiness |
| `GET /api/public/stats`, `GET /api/public/complaints` | Yes | Yes | Yes | Yes | Public counts and anonymized map data (3-decimal coords) |
| `POST /api/auth/register`, `login`, `logout` | Yes | Yes | Yes | Yes | Account registration (`citizen` role), login, cookie clear |
| `GET /api/auth/me` | — | Yes | Yes | Yes | Current authenticated user profile |
| `POST /api/complaints` | — | Yes | — | — | Geo-tagged complaint submission with image upload |
| `GET /api/complaints/my` | — | Yes | — | — | Citizen's own submitted complaints |
| `GET /api/complaints/assigned` | — | — | Yes | — | Active officer's assigned complaints |
| `PATCH /api/complaints/:id/status` | — | — | Yes | — | Officer transition to `in_progress` |
| `POST /api/complaints/:id/resolve` | — | — | Yes | — | Officer upload of after-cleanup evidence & resolution |
| `GET /api/complaints/manual-review` | — | — | — | Yes | Queue of complaints awaiting manual assignment |
| `GET /api/complaints/:id` | — | Owner | Assigned | Yes | Detailed complaint record (unrounded coordinates) |
| `GET/PATCH /api/notifications*` | — | Own | Own | Own | Inbox fetch, mark one read, mark all read |
| `/api/admin/*` (`analytics`, `wards`, `officers`, `complaints/:id/assign`) | — | — | — | Yes | Analytics, Ward CRUD, Officer CRUD, Manual Assignment |

---

## 5. Complaint API Lifecycle

```text
Citizen submits POST /api/complaints (image + description + category + [lng, lat])
   │
   ├─► Validated image uploaded to Cloudinary (EXIF/GPS stripped)
   ├─► MongoDB document saved:
   │      status = "pending"
   │      processingStatus = "queued"
   │      assignmentStatus = "unassigned"
   ├─► Emit Socket.IO event "complaint.received" (owning citizen + admin)
   └─► Enqueue BullMQ job on PROCESS_NEW_COMPLAINT (jobId = complaintId, enqueuedAt set)
          │
          ▼
Dedicated Worker (dist/worker.js)
   ├─► processingStatus = "processing" (atomic findOneAndUpdate claim)
   ├─► Steps recorded in processingHistory:
   │      1. ward_lookup
   │      2. priority_calculation
   │      3. duplicate_detection
   │      4. officer_assignment
   ├─► If active DB ward + active ward-matched officer found:
   │      processingStatus = "completed"
   │      assignmentStatus = "assigned"
   │      -> Officer notification + Socket.IO "complaint.assigned"
   └─► Otherwise (demo fallback, outside polygons, no officer, inactive officer/ward):
          processingStatus = "completed"
          assignmentStatus = "manual_review" (requiresManualAssignment = true)
          -> Admin notifications + Socket.IO "complaint.manual_review_required"
                 │
                 ▼
Officer Workflow (or Admin Manual Assignment -> Officer Workflow)
   ├─► Officer PATCH /api/complaints/:id/status -> status = "in_progress"
   └─► Officer POST /api/complaints/:id/resolve (after-image + resolutionNotes)
          -> status = "resolved", resolvedAt, resolvedBy
          -> Citizen notification + Socket.IO "complaint.status_updated"
```

### Status Enums (`src/models/Complaint.ts`)
- **`status`**: `"pending"` | `"in_progress"` | `"resolved"`
- **`processingStatus`**: `"queued"` | `"processing"` | `"completed"` | `"failed"`
- **`assignmentStatus`**: `"unassigned"` | `"assigned"` | `"manual_review"`
- **`priority`**: `"low"` | `"medium"` | `"high"` | `"critical"`

---

## 6. BullMQ + Redis Background Worker Architecture

- **Strict Process Isolation:** `src/server.ts` never invokes `startComplaintWorker()`, and `shouldStartServerRecoveryScheduler()` returns `true` only if `ENABLE_RECOVERY_SCHEDULER=true` (recommended `false`/unset on API). Conversely, `src/worker.ts` runs `startRecoveryScheduler()` by default unless `ENABLE_RECOVERY_SCHEDULER=false`.
- **Worker Preflight (`verifyWorkerReadiness`):** Validates environment config via Zod, connects to MongoDB, and runs a bounded Redis `PING` (`REDIS_CONNECT_TIMEOUT_MS = 5000ms`) before calling `startComplaintWorker()`. Startup aborts cleanly if any dependency fails.
- **Queue Configuration (`src/queues/complaintQueue.ts`):**
  - Queue name: `PROCESS_NEW_COMPLAINT`
  - Prefix: `env.BULLMQ_QUEUE_PREFIX`
  - Deterministic `jobId`: `complaint.complaintId`
  - Job defaults: `attempts: 3`, exponential backoff (`2000ms`), `removeOnComplete: 100`, `removeOnFail: 200`
  - Worker concurrency: `5` (singleton-guarded per process)
- **Outbox & Stale Crash Recovery (`recoverUnprocessedComplaints`):**
  - **Outbox recovery:** Re-enqueues complaints left with `processingStatus: "queued"` and `enqueuedAt: null` (e.g., if Redis was temporarily down during `POST /api/complaints`).
  - **Stale job recovery:** Reclaims complaints stuck in `processingStatus: "processing"` for over `5` minutes (`STALE_PROCESSING_MS`), resets them to `"queued"`, appends `stale_recovery` to `processingHistory`, and force-requeues.
- **Idempotency Guarantees:** `processComplaintJob` claims work via atomic `findOneAndUpdate` and upserts notifications using `$setOnInsert` on `{ recipientId, complaintId, type }`.
- **Upstash TLS & Redis Diagnostics (`src/config/redis.ts`, `src/config/validation.ts`):** In production, `.upstash.io` endpoints require `rediss://`. Socket/lifecycle logging uses `WeakSet` guards and sanitizes nested error messages and pre-ready RESP error payloads so passwords/URLs are never logged.
- **Graceful Shutdown (`src/config/lifecycle.ts`):** `SIGINT` and `SIGTERM` run an idempotent shutdown coordinator (`10,000ms` force-exit safeguard) closing the recovery scheduler, `/health` HTTP server (or Socket.IO + API HTTP server), BullMQ `Worker`, BullMQ `Queue`, `ioredis` clients, and Mongoose connection.

---

## 7. Automated Triage Pipeline & Manual Review

1. **Geospatial Ward Lookup (`src/services/wardLookupService.ts`):**
   - Queries all `Ward` documents in MongoDB first. If configured wards exist and at least one is `isActive !== false`, checks `Polygon` / `MultiPolygon` containment with `@turf/turf` `booleanPointInPolygon`.
   - If configured wards exist in MongoDB and **all** are inactive, returns `ward: null` without falling back to demo zones (`All configured database wards are currently inactive; skipped demo fallback`).
   - Falls back to in-memory `DEMO_WARDS` (`src/seeds/demoWards.ts`: `DEMO-PICHOLA`, `DEMO-FATEHSAGAR`, `DEMO-AMBAMATA`) **only when zero `Ward` documents exist in MongoDB**.
   - **Important Geographic Disclaimer:** `DEMO_WARDS` are **illustrative demonstration lake zones only — NOT official Udaipur municipal ward boundaries**. In-memory fallback matches set `isDemoWardFallback: true` / `isDemoZone: true` and are never auto-assigned to officers. Official municipal polygons must be loaded via `SEED_WARDS_FILE` + `npm run seed:prod`.
2. **Rule-Based Priority (`src/services/priorityService.ts`):**
   - `high`: `"Sewage Overflow"`, `"Water Pollution"`
   - `medium`: `"Garbage Dumping"`, `"Illegal Encroachment"`, `"Drainage Problem"`
   - `low`: `"Plastic Waste"`, `"Other Environmental Issues"` (or uncategorized fallback)
3. **Duplicate Detection (`src/services/duplicateService.ts`):**
   - Queries MongoDB with `$nearSphere` for complaints with the same `category` within `100` meters created in the last `24` hours, populating `isPotentialDuplicate`, `duplicateOf`, and `duplicateDetectionReason`.
4. **Officer Assignment & Admin Manual Review (`src/workers/complaintWorker.ts`, `src/controllers/adminController.ts`):**
   - Auto-assignment succeeds only when a non-fallback active ward has an `assignedOfficer` who exists, has `role: "officer"`, `isActive !== false`, and matching `assignedWard`.
   - Otherwise, `assignmentStatus` becomes `"manual_review"` with an explicit `manualReviewReason` (e.g., outside configured polygons, demo fallback, inactive ward/officer).
   - Manual assignment (`PATCH /api/admin/complaints/:id/assign`) is Admin-only, validates ObjectIds, rejects inactive Wards/Officers, verifies the Officer belongs to the selected Ward, uses Redis distributed locking (`src/services/distributedLock.ts`, failing closed `503` if Redis is down or `409` on contention) to prevent conflicting assignments, appends `processingHistory` + `statusHistory`, and notifies both the citizen and assigned officer.

---

## 8. MongoDB Models & Relationships

```mermaid
erDiagram
  User ||--o{ Complaint : "submits (citizenId)"
  User ||--o{ Complaint : "assigned / resolves (assignedOfficer, resolvedBy)"
  Ward ||--o{ Complaint : "contains (wardId)"
  Ward ||--o| User : "assignedOfficer <-> assignedWard"
  User ||--o{ Notification : "receives (recipientId)"
  Complaint ||--o{ Notification : "references (complaintId)"
  Complaint ||--o| Complaint : "duplicateOf"
```

| Model (`src/models/`) | Key Fields & Indexes | Purpose |
| --- | --- | --- |
| **`User`** (`User.ts`) | `name`, unique `email`, hashed `password` (`select: false`, bcrypt salt 12), `role` (`citizen` \| `officer` \| `admin`), `assignedWard` (`-> Ward`), `isActive`, `tokenVersion` | Authentication, RBAC, password-change/deactivation token revocation, bidirectional ward assignment |
| **`Ward`** (`Ward.ts`) | `name`, unique uppercase `code`, `boundary` (`Polygon` \| `MultiPolygon` with `2dsphere` index), `assignedOfficer` (`-> User`), `isActive`, `isDemo` | Geospatial ward boundaries with explicit `isDemo` flag (`false` for production-seeded official wards) |
| **`Complaint`** (`Complaint.ts`) | unique `complaintId`, `citizenId`, `category`, `description`, `beforeImage`/`beforeImagePublicId`, `afterImage`/`afterImagePublicId`, `resolutionNotes`, `location` (`Point` + `2dsphere` index), `wardId`, `assignedOfficer`, `assignmentStatus`, `manualReviewReason`, `requiresManualAssignment`, `isDemoWardFallback`, `isDemoZone`, `priority`, `isPotentialDuplicate`, `duplicateOf`, `processingStatus`, `enqueuedAt`, `processingStartedAt`, `processingHistory`, `status`, `statusHistory`, `resolvedAt`, `resolvedBy` | End-to-end complaint record, outbox tracking, triage history, and resolution audit trail (public endpoints project an allowlist and round coordinates to 3 decimals in memory without mutating DB docs) |
| **`Notification`** (`Notification.ts`) | `recipientId` (`-> User`), `complaintId` (`-> Complaint`), `title`, `message`, `type` (`complaint_assigned` \| `status_updated` \| `manual_review_required` \| `processing_failed` \| `system`), `isRead`; compound indexes `{ recipientId: 1, isRead: 1, createdAt: -1 }` and `{ recipientId: 1, complaintId: 1, type: 1 }` | Idempotent user alerts synced with real-time Socket.IO events |

---

## 9. Cloudinary Upload & Resolution Evidence

- **Upload Guardrails (`src/middleware/upload.ts`):**
  - Multer `memoryStorage` with `5 MB` limit (`MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024`).
  - Allows `image/jpeg`, `image/png`, and `image/webp` MIME types, followed by strict magic-byte buffer verification (`FF D8 FF` for JPEG, full 8-byte PNG header `89 50 4E 47 0D 0A 1A 0A`, and `RIFF....WEBP` for WebP).
- **Privacy & EXIF Sanitization (`src/middleware/upload.ts`, `src/config/cloudinary.ts`):**
  - `sanitizeImageBuffer()` parses JPEG orientation (`0x0112`) and strips EXIF/GPS/APP/metadata segments locally before streaming to Cloudinary with `{ resource_type: "image", exif: false, image_metadata: false, flags: "strip_profile" }`.
  - Test isolation enforces `CLOUDINARY_FOLDER` under `jheelrakshak/test` when `NODE_ENV=test`.
  - If MongoDB persistence fails after upload, `deleteImage(publicId)` cleans up the orphaned Cloudinary asset.
- **Resolution Evidence (`resolveComplaint` in `src/controllers/complaintController.ts`):**
  - Assigned officer transitions complaint from `in_progress` -> `resolved` by submitting an after-cleanup photo + `resolutionNotes` (`10..2000` chars).
  - Stored in `getResolutionCloudinaryFolder(env.CLOUDINARY_FOLDER)` (`jheelrakshak/resolutions` when base folder is `jheelrakshak/complaints`, or `${baseFolder}/resolutions` otherwise).

---

## 10. Socket.IO & Notifications

- **Handshake & Room Isolation (`src/sockets/socketServer.ts`):**
  - Requires a valid `jr_token` cookie on the WebSocket handshake; `socket.on("join")` is rejected (`Room joining is managed server-side`).
  - Assigns sockets strictly based on role:
    - `citizen`: `citizen:${userId}`
    - `officer`: `officer:${userId}` and (if set) `ward:${assignedWard}`
    - `admin`: `admin`
- **Cross-Process Delivery (`src/services/eventEmitter.ts`):**
  - Both API and Worker publish events over Redis Pub/Sub (`EVENTS_CHANNEL = "jheelrakshak:events"`), with a `2,000ms` timeout falling back to local event emission and a `15,000ms` `eventId` deduplication window (`createDeduplicatedDispatcher`).
- **Emitted Events:**
  - `complaint.received` -> `admin`, `citizen:${citizenId}`
  - `complaint.assigned` -> `officer:${assignedOfficer}`, `ward:${wardId}`, `citizen:${citizenId}`, `admin`
  - `complaint.manual_review_required` -> `admin`, `citizen:${citizenId}`
  - `complaint.processing_failed` -> `admin`
  - `complaint.status_updated` -> `citizen:${citizenId}`, `officer:${assignedOfficer}`, `admin`
  - `auth.deactivated` -> active sockets for deactivated `userId`, followed by forced `disconnect(true)`
- **Notification Endpoints (`src/routes/notificationRoutes.ts`):** `GET /api/notifications`, `PATCH /api/notifications/:id/read`, `PATCH /api/notifications/read-all`.

---

## 11. Health & Readiness Endpoints

| Service | Endpoint | Status Codes | Behavior |
| --- | --- | --- | --- |
| **API Liveness** | `GET /api/health` | `200` | Lightweight Express probe (`{ success: true, service: "jheelrakshak-backend", status: "ok" }`); bypasses global rate limiter |
| **API Readiness** | `GET /api/health/ready` | `200` \| `503` | Bounded (`2000ms` Mongo `ping`, `5000ms` Redis `PING`) + `validateEnvObject` (`checks: { config, mongodb, redis }`); redacted failure classification only, bypasses global rate limiter |
| **Worker Health** | `GET /health` (`HEAD /health`) | `200` \| `503` | Served by lightweight `node:http` server on `0.0.0.0:${PORT}` in `worker.ts`; reports `{ success, service: "jheelrakshak-worker", status, checks: { worker, redis }, uptimeSeconds }` with bounded `5000ms` Redis `PING` |

---

## 12. Local Installation & Setup

### Prerequisites
- Node.js 20+ and npm
- MongoDB Atlas or local MongoDB (`2dsphere` geospatial support)
- Redis 6+ (e.g. local Docker container `redis://localhost:6379`)
- Cloudinary account (required in production; optional in `development` unless testing uploads)

### Setup & Run Locally

```bash
# 1. Install dependencies
npm install

# 2. Create environment files from templates (never commit real secrets)
cp .env.example .env
cp .env.test.example .env.test

# 3. Start API + Socket.IO server (Terminal 1, port 5000)
npm run dev

# 4. Start dedicated BullMQ Worker + Recovery Scheduler (Terminal 2)
npm run dev:worker
```

### Production Build & Start Commands

```bash
# Build (include devDependencies when NODE_ENV=production during CI/Render builds)
npm ci --include=dev && npm run build

# Start Web API Service (dist/server.js)
npm start

# Start Dedicated Worker Service (dist/worker.js)
npm run start:worker
```

### Production Admin & Official Ward Seeding (`src/scripts/seedProduction.ts`)
Only runs in `NODE_ENV=production` with verified GeoJSON wards (`[longitude, latitude]` closed rings, `Polygon` / `MultiPolygon`), double confirmation (`SEED_PRODUCTION_CONFIRM=CONFIRM_PRODUCTION_SEED` and `--confirm-production-seed`), and `$setOnInsert` idempotency so existing `assignedOfficer` mappings and Admin passwords are never overwritten:

```bash
NODE_ENV=production npm run seed:prod -- --confirm-production-seed
```

---

## 13. Environment Variables (Names Only)

Never commit `.env` or `.env.test` or expose real credentials.

### Core Runtime (`src/config/env.ts`)
- `PORT` (defaults to `5000`; Render injects its assigned port on both API and Worker services)
- `NODE_ENV` (`development` | `test` | `production`)
- `MONGODB_URI` (in `test`, DB name must equal `jheelrakshak_test`; in `production`, rejects `jheelrakshak_test`, `test`, `local`, `admin`, `config`)
- `JWT_SECRET` (min 32 chars; production enforces entropy & rejects placeholders)
- `JWT_EXPIRES_IN` (defaults to `7d`)
- `FRONTEND_URL` (must be exact `https://` origin in production; used for CORS, CSRF, and Socket.IO CORS)
- `CLOUDINARY_CLOUD_NAME`
- `CLOUDINARY_API_KEY`
- `CLOUDINARY_API_SECRET`
- `CLOUDINARY_FOLDER` (must be `jheelrakshak/test` or subfolder in `test`; cannot be `jheelrakshak/test*` in `production`)
- `REDIS_URL` (production requires explicit non-localhost URL, and `rediss://` TLS for `.upstash.io`)
- `BULLMQ_QUEUE_PREFIX` (must equal `jheelrakshak_test` in `test`; cannot equal `jheelrakshak_test` in `production`; must match identically between API and Worker)
- `ENABLE_RECOVERY_SCHEDULER` (API defaults to disabled unless `"true"`; Worker defaults to enabled unless `"false"`)

### Production Seeding (`src/scripts/seedProduction.ts`)
- `SEED_ADMIN_NAME`
- `SEED_ADMIN_EMAIL`
- `SEED_ADMIN_PASSWORD`
- `SEED_WARDS_FILE`
- `SEED_PRODUCTION_CONFIRM`

---

## 14. Testing & Verification Commands

Test suites enforce `NODE_ENV=test` (loading `.env.test`) to guarantee isolation against `jheelrakshak_test`, Redis prefix `jheelrakshak_test`, and Cloudinary folder `jheelrakshak/test`:

```bash
# TypeScript typecheck
npm run typecheck

# ESLint check
npm run lint

# Production TypeScript compilation check (outputs dist/)
npm run build
```

Run the full automated suite (`17` test files, `128` test cases covering RBAC, geospatial ward lookup, worker concurrency/recovery, readiness, Redis TLS/diagnostics, EXIF stripping, admin operations, and horizontal scaling):

```bash
# Bash / macOS / Linux
NODE_ENV=test npm test
```

```powershell
# Windows PowerShell
$env:NODE_ENV="test"; npm test
```

---

## 15. Production Deployments & Verification Limitations

| Component | Deployment URL | Verified Status on Production |
| --- | --- | --- |
| **Backend API** | https://jheelrakshak-api.onrender.com | `GET /api/health` (`200`), `GET /api/health/ready` (`200`: `config`, `mongodb`, `redis` all `ok`), `GET /api/public/stats` (`200`), `GET /api/public/complaints` (`200`), unauthenticated protected routes return `401` |
| **BullMQ Worker** | https://jheelrakshak-worker.onrender.com | `GET /health` (`200`: `worker: "running"`, `redis: "ok"`) |
| **Frontend App** | https://jheelrakshak-frontend.vercel.app | Landing page, public `/map`, `/login`, `/register`, and unauthenticated redirect gating verified |

### Explicit Verification Limitations
- **Live End-to-End Pipeline Not Yet Executed on Production:** `GET /api/public/stats` currently shows `total: 0` live complaints in production. Full live execution of `POST /api/complaints` -> Cloudinary upload -> Redis enqueue -> live Render Worker job processing -> MongoDB write -> Socket.IO notifications and authenticated Citizen/Officer/Admin flows have been verified through automated local tests (`128/128` tests under `NODE_ENV=test`) and local/offline simulations, **not** against live production infrastructure.
- **Production Demo/Ward Database State Unverified Read-Only:** Unauthenticated checks cannot inspect `/api/admin/wards` (`401`) or confirm whether production Admin/Officer/Citizen accounts and wards are populated in MongoDB. Without seeded official wards, triage falls back to illustrative `DEMO_WARDS` (`manual_review`).
- **Free-Tier Hosting Constraints:** Render Free services spin down after `15` minutes of inactivity (`~40–60s` cold start), and Upstash Free enforces a `500,000` commands/month ceiling. Warm up both `/api/health/ready` and Worker `/health` before live demonstrations.
