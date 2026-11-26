# Oak Sports Academy Training Registration and Management System

Academic source-code submission for the Oak Sports Academy Student Android
application, public website, Administration Dashboard, and shared backend API.
The system supports registration, free-trial assessment, enrollment, manual QR Ph
payment review, training progression, scheduling, attendance and notifications.

This repository is a sanitized source snapshot with its own Git history. Private
environment files, uploaded records, internal tooling databases, original repository
history, screenshots, design mockups and internal coursework documents are excluded.
Independent service configuration is required to run the applications.

## Technology stack

| Area | Technology |
| --- | --- |
| Student Android application | React Native, Expo, TypeScript |
| Public website and Administration Dashboard | Next.js, React, TypeScript, Tailwind CSS |
| Shared REST API | Node.js, Express, TypeScript |
| Database and access | PostgreSQL, Supabase, Prisma |
| Private file storage | Supabase Storage |
| Transactional email | Resend; Mailpit for local email inspection |
| Automated checks | Vitest, Supertest, TypeScript compiler |

## Repository layout

```text
apps/api/          API source, Prisma schema and SQL migrations, tests and scripts
apps/mobile/       Student Android application and required application assets
apps/web/          Public website and Administration Dashboard
packages/shared/   Shared types, validation helpers and algorithms
config/            Synthetic payment configuration and asset hashes
infra/offline/     Optional isolated local demonstration infrastructure
scripts/           Development utilities
docs/              Public algorithm implementation guide
```

## Recommended algorithms

| Algorithm | Implementation | Scope |
| --- | --- | --- |
| CART decision tree | [Learner and classifier](packages/shared/src/churn.ts), [API integration](apps/api/src/modules/churn/churn.service.ts) | Student churn-risk demonstration using synthetic attendance histories and twelve labeled training examples. Real-world predictive accuracy has not been established. |
| Finite state machine lifecycle tracker | [Registration submission](apps/api/src/modules/registration/submission.service.ts), [assessment decisions](apps/api/src/modules/assessment/assessment.service.ts), [enrollment](apps/api/src/modules/enrollment/enrollment.service.ts) | Guarded registration, assessment, approval and paid-enrollment transitions, with supporting SQL rules. |
| Magic-byte file signature and MIME validation | [Image validator](apps/api/src/modules/documents/image-validation.ts) | JPEG/PNG signature, MIME/extension, byte-size, geometry and full-decode checks before re-encoding for private storage. |

See [algorithm implementation details](docs/algorithms.md). Lifecycle behavior spans
service and database boundaries rather than a single standalone FSM class.

## Local development prerequisites

Use Node.js 22 or later and npm. From the repository root, the owner installs the
lockfile dependencies with `npm ci`. No dependencies or generated build outputs
are included in this snapshot.

Configure private files from the reviewed examples:

| Example | Private local destination |
| --- | --- |
| `apps/api/.env.example` | `apps/api/.env` |
| `apps/api/.env.seed.example` | `apps/api/.env.seed`, only when using synthetic development seeds |
| `apps/api/.env.test.example` | `apps/api/.env.test`, only for an isolated disposable local test database |
| `apps/web/.env.example` | `apps/web/.env.local` |
| `apps/mobile/.env.example` | `apps/mobile/.env` |

Supply your own database credentials, private storage configuration, email settings
and a random OTP HMAC key. Choose a unique development seed password privately;
`YOUR_UNIQUE_DEVELOPMENT_PASSWORD` is an instruction placeholder, not a credential.
Use API port 4000 and web port 3000 locally. Set `PORT=4000` in the API environment,
retain the web API URL `http://localhost:4000`, and configure the mobile API URL as
`http://YOUR_LAN_IP:4000/api/v1` for a physical Android device.

Database setup requires the SQL migrations, restricted runtime roles and storage
policies appropriate to your independently provisioned development environment.
The API must use the restricted `oak_api` database login. Migration credentials
must remain separate. Do not point test runners or development fixture scripts at
a shared or production database.

The academy contact email in the public copy is contact@example.org, a reserved
example address. Replace it with an approved contact before running a real service.

Original development-project identifiers have been replaced with the non-live
placeholder `exampleprojectref0000`. Development-target guards and their fixtures
must be reviewed together for your own isolated target before using database
provisioning or fixture tools. Do not bypass the guards. The checked-in payment
assets and payee are synthetic; this snapshot is not configured for real payments
or production deployment.

After independently configuring the database and private integrations, run each
application in a separate terminal from the repository root:

```powershell
npm run dev --workspace=@oak/api
```

```powershell
npm run dev --workspace=@oak/web
```

```powershell
npm run dev --workspace=@oak/mobile
```

## Validation

The snapshot was checked for publication exclusions and known private values.
Dependency installation, builds, runtime behavior and test suites were not rerun
as part of preparing this copy. With your own environment configured, run:

```powershell
npm run typecheck
```

For API tests, first provision the isolated local test database required by
`apps/api/.env.test.example` and the guarded test harness, then run:

```powershell
npm run test --workspace=@oak/api
```

Expected: each command exits with code zero. Stop on failures and investigate the
reported error; never substitute shared or production database credentials.
Synthetic loopback-only test credentials and offline demo accounts in source are
fixtures and must not be reused for real or remotely accessible accounts.

## Publication and configuration

Keep the `.gitignore` exclusions in place. Never commit real environment values,
participant records, private uploads, signing keys, logs or database backups.
Public API route definitions and synthetic examples are included for evaluation;
the original private project's data and Git history are not included.
