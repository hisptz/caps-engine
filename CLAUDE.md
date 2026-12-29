# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

CAPS (Climate Automation & Prediction Scheduler) is a TypeScript/Bun automation system that orchestrates a three-stage
pipeline for DHIS2-based health programs:

1. **Climate Data Acquisition** — Fetch data from ERA5/CHIRPS via openEO
2. **Prediction Generation** — Pass climate + DHIS2 data to the CHAP system for epidemiological forecasting
3. **DHIS2 Data Import** — Import predictions (thresholds, alerts, events, analytics runs) back into DHIS2

There are three services, all entry points under `src/services/`:

- **`worker/`** — RabbitMQ consumer that executes pipelines (`worker.ts`)
- **`scheduler/`** — single-replica cron trigger service (`index.ts`)
- **`api/`** — REST API for monitoring/operating pipelines, built with Burger API (`index.ts`)

## Runtime & Tooling

This project uses **Bun** exclusively — not Node.js, npm, pnpm, or Vite.

| Task            | Command                                                  |
| --------------- | -------------------------------------------------------- |
| Dev (worker)    | `bun run dev:worker`                                     |
| Dev (scheduler) | `bun run dev:scheduler`                                  |
| Dev (API)       | `bun run dev:api`                                        |
| Test            | `bun run test`                                           |
| Test (watch)    | `bun run test:watch`                                     |
| Test (coverage) | `bun run test:coverage`                                  |
| Single test     | `bunx --bun vitest run src/tests/unit/foo.test.ts`       |
| Typecheck       | `bun run typecheck`                                      |
| Lint            | `bun run lint`                                           |
| Lint fix        | `bun run lint:fix`                                       |
| Format          | `bun run format`                                         |
| Build (one svc) | `bun run build:api` / `build:worker` / `build:scheduler` |
| Build (all)     | `bun run build`                                          |

`bun run build` compiles all three services to standalone binaries via `scripts/compile.ts <service>`, then packages them via `scripts/package-app.ts`. Production images (`api`, `worker`, `scheduler`) run these binaries on distroless (`gcr.io/distroless/cc-debian12`); a fourth `migrate` image (`oven/bun:1-slim`) runs `prisma migrate deploy` as a one-shot job. Distroless images have no shell — inspect with `docker logs`, not `docker exec`.

### Running the full stack (Docker)

The `Makefile` wraps `docker-compose.yml`:

| Command          | Description                                                                       |
| ---------------- | --------------------------------------------------------------------------------- |
| `make up`        | Build images and start all services detached                                      |
| `make up-chap`   | Start using CHAP's existing postgres/RabbitMQ (`docker-compose.chap.yml` overlay) |
| `make down`      | Stop all services (volumes preserved)                                             |
| `make down-chap` | Stop the CHAP-overlay stack                                                       |
| `make logs`      | Follow logs for all services                                                      |
| `make migrate`   | Run database migrations manually                                                  |
| `make worker`    | Start worker-1 and worker-2 only                                                  |
| `make scheduler` | Start scheduler only                                                              |
| `make api`       | Start API server only                                                             |
| `make db-shell`  | Open a psql shell in the postgres container                                       |
| `make rabbit`    | Open RabbitMQ management UI                                                       |
| `make test`      | Run the vitest test suite                                                         |
| `make reset`     | Stop all services and delete all volumes                                          |

Hot reload is not available inside Docker. For local iteration, run `bun run dev:api` / `dev:worker` / `dev:scheduler` on the host against the Postgres/RabbitMQ ports published by `make up`.

Two workers run by default (`worker-1`, `worker-2`) — they are stateless and safe to scale horizontally. Exactly one scheduler instance must run at all times; running multiple will cause duplicate pipeline triggers.

## Database (Prisma)

| Command               | Purpose                                |
| --------------------- | -------------------------------------- |
| `bun run db:generate` | Regenerate Prisma client from schemas  |
| `bun run db:migrate`  | Apply pending migrations (dev)         |
| `bun run db:studio`   | Open Prisma Studio UI                  |
| `bun run db:seed`     | Seed example pipelines/data            |
| `bun run db:reset`    | Reset database (dev only, destructive) |

Prisma schemas are split by concern under `prisma/schemas/`: `pipeline.prisma`, `run.prisma`, `log.prisma`, `schedule.prisma`, `connector.prisma`, `workflow.prisma`, `merge.prisma`, `enums.prisma`, `schema.prisma`. Generated client is at `prisma/generated/prisma/`.

Tests require a running Postgres and read `DATABASE_URL_TEST` from `.env`; the `caps_test` database must exist beforehand (`make db-shell` → `CREATE DATABASE caps_test;`).

## Bun API Preferences

- `Bun.serve()` for HTTP/WebSocket servers — not `express`
- `bun:sqlite` for SQLite — not `better-sqlite3`
- `Bun.sql` for PostgreSQL — not `pg` or `postgres.js`
- `Bun.redis` for Redis — not `ioredis`
- `Bun.file` for file I/O — not `node:fs` readFile/writeFile
- `Bun.$\`cmd\``for shell commands — not`execa`
- `WebSocket` is built-in — not `ws`
- `.env` is loaded automatically — no `dotenv` needed

## TypeScript Path Aliases

Configured in `tsconfig.json`:

| Alias          | Resolves to                   |
| -------------- | ----------------------------- |
| `@/*`          | `./src/*`                     |
| `@db/*`        | `./prisma/generated/prisma/*` |
| `~types/*`     | `./types/*`                   |
| `@ecosystem/*` | `./ecosystem/*`               |

Note: `vitest.config.ts` additionally aliases `@types/*` → `./types/*` for the test environment (distinct from the `~types/*` alias used in app code).

## Architecture

### Message-Driven Pipeline

The worker service uses RabbitMQ to coordinate pipeline execution, with a transactional outbox for reliable publishing:

1. A `PipelineExecution` is created (via API or scheduler) and written to the `OutboxMessage` table in the same transaction as the triggering write
2. `OutboxPublisher` (`src/services/worker/services/outbox/publisher.ts`) polls PENDING/expired-LEASED outbox rows and publishes them to `pipeline.executions` with RabbitMQ confirms — a crash may redeliver, so consumers must be idempotent on attempt IDs
3. `PipelineCoordinator` (`src/services/worker/services/runners/pipeline.ts`) consumes the execution, advances through steps one at a time
4. For **inline steps**: `StepRunner` (`services/runners/step.ts`) executes directly in the coordinator process
5. For **queued steps**: coordinator publishes to a step-specific queue (`step.climate-openeo-create`, etc.), sets status to `AWAITING_STEP`, and suspends
6. `StepWorker` (`services/workers/step.ts`) picks up the job, executes the handler, and publishes the result to `pipeline.step-results`
7. Coordinator wakes up, advances the cursor, and repeats until complete

Dead-lettered messages go to `caps.dlx` exchange → `caps.dead-letters` queue. `DlxMonitor` (`services/monitor/monitor.ts`) watches this and marks the corresponding execution as `FAILED`. `services/monitor/topology.ts` is the single source of truth for RabbitMQ queue/exchange declarations.

### Pipeline Connectors

A `PipelineConnector` joins two pipelines: when the source execution finishes (`on`: COMPLETED, FAILED or FINISHED), the connector may start the target pipeline. The source is already finished by then; the decision lives on a `ConnectorRun` (WAITING → FIRED / NOT_MET / SKIPPED / FAILED / CANCELLED), so a connector never keeps its source looking active.

1. **Every** COMPLETED/FAILED transition goes through `finishExecution()` (`src/shared/pipeline/finishExecution.ts`). In the same transaction it creates one `ConnectorRun` per matching active connector (unique per connector and source execution) and queues `pipeline.connectors` through the outbox, delayed by `delayMinutes`. Writing the status directly skips the connectors.
2. `ConnectorEvaluator` (`services/runners/connector.ts`) consumes `pipeline.connectors`. It evaluates the connector's `condition` — a closed JSONLogic subset (`src/shared/pipeline/rules.ts`) over `{ context, status }` of the source execution — and, when met, starts the target via `startExecution()` (`src/shared/pipeline/startExecution.ts`, which `TriggerService` also uses) in the same transaction that marks the run FIRED. If the rule is not met and the connector has an `otherwisePipelineId`, that pipeline is started instead (run FIRED with `startedOtherwise: true`); otherwise the run ends NOT*MET. An otherwise pipeline requires a condition and must differ from the target. The target's concurrency policy still applies (a refusal ends the run SKIPPED). `inputMapping` copies source context paths into the target's context.
   Rules reference step results by step id (`context.stepOutputs.<stepId>.<field>`, written by `withStepOutput()` in `src/shared/pipeline/stepOutputs.ts` alongside the positional `step*<n>\_output`), so reordering steps does not change what a rule checks. Each handler declares its result fields in its plugin (`outputs`), which `GET /handlers`returns for the app's condition picker; keep them in step with what`execute` returns.
3. Guardrails: the API rejects connectors that would close a loop; executions carry `chainDepth` and connectors stop at `MAX_CONNECTOR_CHAIN_DEPTH`; a pipeline that other pipelines' connectors start cannot be deleted.

### Workflows

A `Workflow` frames several pipelines (a pipeline is in at most one, `Pipeline.workflowId`) and has its own start: an optional `cronExpr` on the workflow (the scheduler loads it next to pipeline schedules, woken by the `workflows` NOTIFY trigger) or `POST /workflows/:id/run`. `startWorkflow()` (`src/shared/pipeline/workflows.ts`) creates one `WorkflowRun` and starts the workflow's first pipelines — members no active connector from another member starts — with `triggeredBy: "workflow"`. Every execution in the run carries `workflowRunId`; the connector evaluator passes the source's run on, and `startExecution()` keeps it only when the target is in that workflow. A run's status is derived on read (`deriveWorkflowRunStatus`): RUNNING while an execution is active or a connector run is WAITING, then FAILED / CANCELLED / COMPLETED, or SKIPPED when nothing started. A `PipelineMerge` (inside one workflow) waits for two or more source pipelines of a workflow run, then starts its target (`triggeredBy: "merge"`). `finishExecution()` records a `MergeArrival` for every active merge of the execution's workflow that lists its pipeline; the first arrival opens the `MergeRun` (unique per merge and workflow run) and queues its deadline (`timeoutMinutes`), and every arrival queues a decision. Merge messages share `pipeline.connectors` (`{ mergeRunId }`); `MergeEvaluator` decides via `decideMerge()`: trigger rule ALL_SUCCEEDED fails as soon as a source fails, ALL_DONE waits for all; missing sources past the deadline end TIMED_OUT; then the rule is evaluated over every source's `stepOutputs` side by side. Loop checks (`src/services/api/utils/pipeline/graph.ts`) cover connectors and merges together. The `dhis2-data-check` step answers "is the data already in DHIS2?": for chosen data elements, org units and periods (pull-style period settings) it counts data element × org unit × period combinations with a value via `dataValueSets` (not analytics) and returns `found`, `expected` and `completeness` (%); no data is a result (0), not an error, so a connector can branch on it. `POST /pipelines/:id/duplicate` copies a pipeline and its steps (not schedules, connectors or workflow) for reuse in another workflow.

A workflow run may cover a fixed range of periods (`POST /workflows/:id/run` with `{ period: { periodType, start, end } }`, stored on `WorkflowRun.period`), e.g. to backfill history: `rangeContext()` gives each first pipeline's period steps (`climate-openeo-create`, `dhis2-instance-pull`, `dhis2-data-check`) a fixed-period context override (`src/shared/pipeline/runPeriod.ts`); steps on another period type keep their own window and are reported as `outsideRange`. Pipelines started later by connectors run on their own settings.

### Workflow templates

A template turns a few parameters into a workflow with its pipelines, steps and connector. The one template, `climate-prediction` (`src/shared/templates/climatePrediction.ts`), builds a "Climate data" pipeline (geoservice sync, then request/wait/download/import per climate variable), a "Disease data" pipeline when case data is pulled from another instance, and a "Prediction" pipeline (analytics; with a CHAP prediction setup also trigger, poll and an optional notify), joined by a merge (ALL_SUCCEEDED) or, without a pull, a connector. With a prediction setup, its org units are used everywhere and its covariate sources are checked against what the workflow fetches; without one the workflow only gets the data ready. `buildClimatePredictionPlan()` is pure; `TemplateService` (`src/services/api/modules/templates/`) adds the outside checks (CHAP setup, staging data elements, ingested geoservice collections and their time step, source route) and returns every problem as `errors`/`warnings`. Endpoints: `GET /templates`, `POST /templates/:template/preview` (saves nothing), `POST /templates/:template/workflows` (optional `backfill` range run straight away), `GET|PUT /workflows/:id/template` ("Edit setup"). The workflow stores `template`, `templateParams` and `templateState` (pipeline id and a steps fingerprint per role, plus the join); an update replaces steps in place by position (so kept steps keep their run history), refuses with `template_edited` when a pipeline's steps were changed by hand unless `force`, and deletes a pipeline the parameters no longer need (or, if it has runs, takes it out of the workflow and switches it off).

### Connected instance mappings

Mappings belong to a connected instance (a `caps-src-` route on staging), not to steps. `ConnectedInstance` (keyed by route code) holds the instance's settings (`orgUnitMatch`: ID or CODE); each `InstanceMapping` pairs a remote item with a staging data element and is either PULL (instance → staging) or PUSH (staging → instance; data elements only). Within an instance each staging data element and each remote item is paired once; across instances only one can pull into a staging data element (unique `pullTarget`, set for PULL rows), while several can receive it. Endpoints (`src/services/api/modules/instances/`): `GET /instances`, `GET|PUT|DELETE /instances/:code` (PUT replaces the settings and whole mapping list; 409 `instance_mapping_conflict` when another instance pulls into a staging data element, `instance_mapping_in_use` when a step still moves a removed mapping), `GET /mappings`. Pull and push steps store `mapped` (staging data element ids) instead of `items`; older steps keep `items` and still run. Before a pull or push step runs, `resolveInstanceMappings()` (`src/services/worker/utils/`) fills in `items` from the mappings in the step's direction and replaces `orgUnitMatch` with the instance's setting when it has one, so the handlers only ever see `items`. A push step with `source: "previous"` sends the previous step's data value file (e.g. a pull's, in staging IDs) instead of reading staging, so values move from one instance to another (pull → push) without being stored on staging; staging's data elements and org units then only serve to map them, and the step's `orgUnit`/`period` are optional (an empty org unit selection sends every org unit in the file). Pure checks live in `src/shared/mappings/instanceMappings.ts`. The climate-prediction template's disease pull takes `disease.mapped` (checked against the instance's PULL mappings in the preview) and writes a mapped step; workflows saved earlier with `disease.items` keep working.

### Bulletins

What the bulletin app stores and what CAPS does with it (`prisma/schemas/bulletin.prisma`). The API modules `programmes`, `bulletinTemplates` and `bulletins` hold the records; every write carries the DHIS2 user as `actor`, checked against the programme's roles (`src/shared/bulletin/access.ts`), and the `revision` it was based on.

A bulletin goes DRAFT → IN_REVIEW → CERTIFIED → SENDING → DISSEMINATED, and becomes SUPERSEDED when a correction (a new record with `replacesId`) is certified. A partial unique index keeps one bulletin being worked on per programme, template, org unit and period. The app gathers the data, fills the template and draws the charts; CAPS stores the result as opaque `content` and, on certify, the final self-contained HTML and resolved recipients.

From there `BulletinDispatcher` (`src/services/worker/services/bulletins/dispatcher.ts`) takes over. It polls the database from every worker instead of using a queue, since all it needs to know is there: it makes the PDF through Gotenberg (`PDF_RENDERER_URL`), starts sending 15 minutes after certifying (time to withdraw it), sends one message per person and channel (three attempts) and closes the bulletin when each has a result. Email goes out through DHIS2's own mail server (`POST /email/notification`, needs `F_SEND_EMAIL`), which can't attach files, so everyone who gets the email also gets a DHIS2 message with the PDF. SMS and WhatsApp have no provider yet and fail with that reason.

The `alert-review-wait` step waits in a pipeline until every alert of a prediction is approved or declined in CHAP, then messages the programme officers. It keeps its run open for days, so when the prediction pipeline skips overlapping runs, give it a pipeline of its own: a connector starts it and maps the poll step's `result` to `steps.<step id>.predictionId` (and `predictionSetupId` likewise).

### Scheduler

`src/services/scheduler/` loads active cron-only `PipelineSchedule` rows into an in-memory [Croner](https://github.com/hexagon/croner) job map (one job per schedule id), firing with each schedule's `inputContext` attached via Croner's `context` option. Postgres `LISTEN/NOTIFY` on `caps_schedule_events` (`schedule-events.ts`) keeps the map in sync when schedules are created/paused/updated/deleted or a pipeline is deactivated. Missed ticks during downtime are **not** replayed. Triggered executions go through the same durable outbox described above and still respect each pipeline's `concurrencyPolicy`. Cron expressions are 5-part, evaluated in the host server's IANA timezone.

### Handler System

Each kind of step is a plugin (`HandlerPlugin`, `src/shared/handlers/plugin.ts`): a folder with a `plugin.ts` (`definePlugin({ key, displayName, description, tags, outputs, schemas, contextReplaces?, load })`) and an `index.ts` with the `StepHandler`. The API reads only the definitions; `load()` (a lazy `import("./index.ts")`) is called by the worker alone, at startup (`loadHandlers()`, `src/services/worker/utils/loadHandlers.ts`). Built-in plugins sit under `services/handlers/` and are listed in `services/handlers/plugins.ts`; other plugins sit under `src/plugins/` and are listed in `src/plugins/index.ts`, and a deployment switches them on with `CAPS_PLUGINS` in its `.env` (comma-separated keys or `*`; the compose files pass it to every service). `src/shared/handlers/registry.ts` builds the registry from both lists (checks keys and queues, queue `step.<key>` by default) and gives `STEP_QUEUES`. The `Handlers` enum (`src/services/worker/constants/handlers.ts`) only names the built-in keys for code that treats a step in its own way. Config fields marked with `capsField()` (`src/shared/handlers/fields.ts`: `dataElement`, `orgUnits`, `period`, `connectedInstance`, `userGroups`) get the matching DHIS2 picker in the app's generic config form, which the app draws from `schemas.config` for any handler without a hand-built form. A handler implements:

```typescript
interface StepHandler {
  execute(ctx: StepContext): Promise<unknown>;
}
```

`StepContext` (`src/services/worker/types/service.ts`) provides the step definition, shared pipeline context (JSON passed between steps), sub-task reporting (`ctx.tasks`), and a `ctx.log()` method that writes to `ExecutionLog`. `src/shared/handlers/catalog.ts` converts each handler's Zod config/context schemas to JSON Schema for the API's handler-catalog endpoint.

Current handlers (see `Handlers` enum): climate dataset freshness (`open-climate-service-sync`), climate acquisition via openEO (`climate-openeo-{create,poll,download}`), CHAP predictions (`prediction-{trigger,poll,data-download}`, `alert-review-wait`), and DHIS2 import (`dhis2-data-upload`, `dhis2-analytics-run`, `threshold-generation`, `alert-generation`, `event-data-upload`).

### Key Files

| File                                                | Purpose                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| `src/services/worker/worker.ts`                     | Worker entry point: initializes RabbitMQ topology, wires up consumers     |
| `src/services/scheduler/index.ts`                   | Scheduler entry point                                                     |
| `src/services/api/index.ts`                         | API entry point (Burger API)                                              |
| `src/services/worker/services/runners/pipeline.ts`  | `PipelineCoordinator` — main orchestrator                                 |
| `src/services/worker/services/runners/step.ts`      | `StepRunner` — inline step execution                                      |
| `src/services/worker/services/workers/step.ts`      | `StepWorker` — queued step execution                                      |
| `src/services/worker/services/outbox/publisher.ts`  | `OutboxPublisher` — transactional outbox delivery                         |
| `src/shared/handlers/registry.ts`                   | Plugin registry: built-in and `src/plugins/` steps, `STEP_QUEUES`         |
| `src/shared/handlers/plugin.ts`                     | `HandlerPlugin` / `definePlugin`: what a step plugin declares             |
| `src/services/worker/types/service.ts`              | `StepHandler`/`StepContext` types                                         |
| `src/services/worker/services/monitor/topology.ts`  | RabbitMQ queue/exchange declarations (single source of truth)             |
| `src/services/worker/services/monitor/monitor.ts`   | Dead-letter queue monitor                                                 |
| `src/services/scheduler/scheduler.ts`               | Croner job map management                                                 |
| `src/services/scheduler/schedule-events.ts`         | Postgres LISTEN/NOTIFY sync for schedule changes                          |
| `src/shared/pipeline/outbox.ts`                     | Outbox write helpers (used inside triggering transactions)                |
| `src/shared/handlers/catalog.ts`                    | Zod → JSON Schema handler catalog for the API                             |
| `src/shared/pipeline/finishExecution.ts`            | Ends an execution and creates its connector runs (the only way to finish) |
| `src/services/worker/services/runners/connector.ts` | `ConnectorEvaluator` — decides connector runs and starts target pipelines |
| `src/shared/templates/climatePrediction.ts`         | Climate → Prediction template: parameters, checks and the plan it builds  |
| `src/shared/clients/db.ts`                          | Prisma client factory                                                     |

### Database Schema Overview

**Definition models** (blueprints): `Pipeline`, `PipelineStep`, `PipelineSchedule`, `PipelineConnector`, `Workflow` — immutable config.

**Execution models** (runtime state): `PipelineExecution` (status machine: PENDING → RUNNING → AWAITING_STEP → COMPLETED/FAILED), `StepExecution`, `TaskExecution`, `StepRetryCommand` — mutable, cursor-driven.

**Connector runs**: `ConnectorRun` — one decision per connector per finished source execution.

**Delivery**: `OutboxMessage` — transactional outbox rows for reliable RabbitMQ publishing.

**Observability**: `ExecutionLog` — append-only log records attached to execution/step/task.

## Testing

This project uses **Vitest** (not `bun test`). Tests live under `src/tests/`, split into two projects configured in `vitest.config.ts`:

| Suite       | Location                                    | Timeout                                      |
| ----------- | ------------------------------------------- | -------------------------------------------- |
| Unit        | `src/tests/unit/**/*.{test,spec}.ts`        | default                                      |
| Integration | `src/tests/integration/**/*.{test,spec}.ts` | 60s test / 120s hook (container image pulls) |

Coverage outputs to `coverage/` and enforces minimum thresholds on functions/branches (currently a floor at existing coverage, 49%/45%; target 80%). Source files must live under `src/` to be included in coverage. `test:coverage` runs Vitest under Node (Bun's runtime doesn't support coverage).

Integration tests need a real Postgres and RabbitMQ (`DATABASE_URL_TEST`, `RABBITMQ_URL_TEST`) and run one file at a time because they share one database. CI provides both as service containers.

## Environment Variables

Key variables (see `.env.example`):

| Variable                  | Purpose                                                           | Default                 |
| ------------------------- | ----------------------------------------------------------------- | ----------------------- |
| `DATABASE_URL`            | PostgreSQL connection string                                      | —                       |
| `DATABASE_URL_TEST`       | Postgres connection string for vitest                             | —                       |
| `RABBITMQ_URL`            | RabbitMQ URI                                                      | `amqp://localhost`      |
| `API_PORT`                | Port exposed on the host for the API                              | `4000`                  |
| `NODE_ENV`                | Runtime environment (`production`, `development`, `test`)         | `production`            |
| `CHAP_NETWORK`            | Docker network CHAP is on (only for `docker-compose.chap.yml`)    | —                       |
| `CHAP_DATABASE_URL`       | Postgres URL pointing at CHAP's shared postgres instance          | —                       |
| `CHAP_RABBITMQ_URL`       | RabbitMQ URL pointing at CHAP's shared RabbitMQ instance          | —                       |
| `CAPS_PLUGINS`            | Non-built-in plugins to switch on (keys, comma-separated, `*`)    | none                    |
| `API_BIND`                | Host address Compose publishes the API port on                    | `0.0.0.0`               |
| `CAPS_API_TOKEN`          | Token every API request must carry (Bearer / DHIS2 ApiToken)      | unset = open API        |
| `GEOSERVICE_API_BASE_URL` | Open Geo Service URL (old name `CLIMATE_API_BASE_URL` still read) | `http://localhost:8001` |
| `GEOSERVICE_API_TOKEN`    | Bearer token CAPS sends to Open Geo Service (its `caps` token)    | none                    |
| `PDF_RENDERER_URL`        | Gotenberg service that makes bulletin PDFs                        | none (Compose: its own) |

Use `docker-compose.yml` (via `make up`) to run PostgreSQL and RabbitMQ locally, or `make up-chap` to connect to CHAP's existing instances.

## MCP Tools: code-review-graph

**IMPORTANT: This project has a knowledge graph. ALWAYS use the
code-review-graph MCP tools BEFORE using Grep/Glob/Read to explore
the codebase.** The graph is faster, cheaper (fewer tokens), and gives
you structural context (callers, dependents, test coverage) that file
scanning cannot.

### When to use graph tools FIRST

- **Exploring code**: `semantic_search_nodes` or `query_graph` instead of Grep
- **Understanding impact**: `get_impact_radius` instead of manually tracing imports
- **Code review**: `detect_changes` + `get_review_context` instead of reading entire files
- **Finding relationships**: `query_graph` with callers_of/callees_of/imports_of/tests_for
- **Architecture questions**: `get_architecture_overview` + `list_communities`

Fall back to Grep/Glob/Read **only** when the graph doesn't cover what you need.

### Key Tools

| Tool                        | Use when                                               |
| --------------------------- | ------------------------------------------------------ |
| `detect_changes`            | Reviewing code changes — gives risk-scored analysis    |
| `get_review_context`        | Need source snippets for review — token-efficient      |
| `get_impact_radius`         | Understanding blast radius of a change                 |
| `get_affected_flows`        | Finding which execution paths are impacted             |
| `query_graph`               | Tracing callers, callees, imports, tests, dependencies |
| `semantic_search_nodes`     | Finding functions/classes by name or keyword           |
| `get_architecture_overview` | Understanding high-level codebase structure            |
| `refactor_tool`             | Planning renames, finding dead code                    |

### Workflow

1. The graph auto-updates on file changes (via hooks).
2. Use `detect_changes` for code review.
3. Use `get_affected_flows` to understand impact.
4. Use `query_graph` pattern="tests_for" to check coverage.
