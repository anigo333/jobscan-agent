# Jobscan Agent v1 — Standalone Product Specification

## Authority

This file is the authoritative v1 contract. If implementation, README, prior plans, or task text conflicts with it, this file wins. Block rather than weaken it.

## Goal

Build a privacy-first standalone application that:

1. onboards and maintains multiple role-specific candidate profiles;
2. builds evidence-grounded master and exact-job resumes;
3. deterministically scans and evaluates jobs;
4. autonomously applies to supported ATS workflows through a built-in agent and browser runtime;
5. records authoritative submission receipts and reconciles uncertain attempts.

Normal users must not install, configure, or understand Hermes. Hermes may be offered only as an optional thin integration over public Jobscan CLI/API contracts.

## Required workflow

```text
profile onboarding
  -> resume builder
  -> deterministic job scanner
  -> autonomous application agent
  -> authoritative receipt and reconciliation
```

## Product principles

- Profile evidence is the source of truth. Every factual resume claim and form answer traces to a versioned private record.
- Multiple named role profiles are first-class and isolated.
- Corrections create immutable versions; prior resumes and application attempts keep their original bindings.
- Eligibility is deterministic. LLM output never decides queue admission.
- After the owner enables autonomous policy, allowed applications require no per-job approval.
- Unknown factual or legal answers block only that application; the remaining queue continues.
- A click, worker exit, or internal ledger entry never proves submission. `submitted` requires external evidence.
- Source acquisition and ATS application readiness are tracked independently and never overstated.

## Standalone architecture

```text
CLI / local authenticated UI
  -> profile + resume workflows
  -> scanner + deterministic policy
  -> SQLite control plane + private artifact store
  -> application queue
  -> built-in AgentRuntime
       |- provider-neutral ModelProvider
       |- constrained product tools
       |- BrowserWorker (Camofox preferred; Playwright fallback)
       |- ATS workflow adapters
       |- receipt validator + reconciler
```

### Required dependencies

- Jobscan Agent package
- Node.js 22+ for npm distribution, or Docker for Compose distribution
- SQLite
- one configured AI provider or compatible local OpenAI endpoint
- one supported browser backend

### Explicitly optional

- Hermes
- Telegram or another messaging platform
- cloud hosting
- remote browser provider

## Installation and first run

Supported baseline:

```bash
npm install -g jobscan-agent
jobscan setup
jobscan doctor
jobscan start
```

Also provide a Docker Compose control-plane deployment. The setup wizard configures a model provider, browser backend, private data root, initial profile, scan criteria, and application policy. Fresh installs set `application.enabled: false`.

Users must not be asked to install Hermes, install Hermes skills, run a Hermes gateway, configure Hermes tools, or learn `hermes chat`.

## Scope

### Included

- Guided and import-based onboarding from resumes, reviews, project notes, promotion packets, LinkedIn export, and answer files.
- Multiple profiles; add, amend, supersede, inspect, activate, archive, export, and validate facts.
- Stable fact/accomplishment/project IDs, provenance, ownership boundaries, allowed variants, and prohibited inferences.
- Separate authoritative application answers with provenance and block-if-unknown policies.
- Master resume and exact-job Markdown/PDF generation with claim audit, omissions report, manifest, and hashes.
- Existing source acquisition, normalization, deterministic policy, source health, frozen evaluations, and eligible queue.
- Profile/version/criteria/job-hash binding and restart idempotency.
- Built-in provider-neutral tool-calling agent runtime.
- Built-in browser abstraction with Camofox as preferred autonomous backend and Playwright as an honest lower-capability fallback.
- Supported CAPTCHA handling through the configured backend with bounded retries; no universal bypass claim.
- Quotas, concurrency, leases, heartbeats, retries, terminal states, receipt validation, and reconciliation.
- Local authenticated UI/API, CLI, backup/restore, deletion, privacy scans, and redacted logs.
- Optional Hermes adapter that calls public Jobscan interfaces only.

### Excluded from v1

- Hosted SaaS or multi-tenant server.
- Universal ATS support claims.
- Fabricating or guessing candidate facts.
- Circumventing authentication, MFA, signatures, or legal authorization controls.
- Guaranteeing every CAPTCHA or bot defense can be solved.
- Mutating historical artifacts after profile edits.

## Private data model

Private state lives under `JOBSCAN_HOME` (default `~/.jobscan`) with directories `0700` and sensitive files `0600` where supported:

```text
config.yaml
jobscan.db
profiles/<profile-id>/
  profile.yaml
  facts.yaml
  accomplishments.yaml
  projects.yaml
  answers.yaml
  claim-boundaries.yaml
  source-documents/
  versions/<version>/manifest.json
resumes/<profile-id>/master/<version>/
resumes/<profile-id>/jobs/<job-id>/<attempt-id>/
applications/<job-id>/<attempt-id>/
  job.json
  evaluation.json
  answers.json
  audit.json
  receipt.json
  screenshots/
browser/sessions/
backups/
```

No private fact, document, resume, answer, browser state, audit, or receipt may enter git history, npm/GitHub release artifacts, normal logs, telemetry, examples, or tests.

## Operational identities and invariants

SQLite is authoritative. Add versioned migrations and records for profiles, profile versions/events, resume artifacts, application attempts/artifacts, adapter readiness, and browser/provider diagnostics.

Required identity bindings:

- profile slug is unique;
- `(profile_id, version)` is immutable and unique;
- frozen evaluation identity is `(job_id, profile_id, profile_version, criteria_version, job_content_hash)`;
- only one active application lineage exists per job/user, even across profiles unless explicitly overridden;
- attempts are unique by `(job_id, attempt_id)`;
- resume and receipt identities include cryptographic artifact hashes.

Repeated unchanged scans, receipt ingestion, restarts, and retries must not duplicate records or submissions. A changed job, profile, or criteria version creates a new frozen evaluation without mutating history.

## Built-in agent runtime

Implement a narrow product runtime, not a general agent framework:

```ts
interface ModelProvider {
  complete(request: ModelRequest): Promise<ModelResponse>;
}

interface AgentTool {
  name: string;
  inputSchema: JsonSchema;
  execute(input: unknown, context: AttemptContext): Promise<ToolResult>;
}

interface BrowserWorker {
  openAttempt(context: AttemptContext): Promise<BrowserSession>;
  execute(action: BrowserAction): Promise<BrowserResult>;
  snapshot(): Promise<PageSnapshot>;
  close(): Promise<void>;
}
```

Required provider adapters:

- OpenAI-compatible endpoint (covers OpenAI, Ollama, LM Studio, compatible services)
- Anthropic
- Google Gemini

Secrets are references (`env:NAME` or private file reference), never config literals exported into artifacts.

The runtime receives only the exact profile snapshot, job/evaluation, artifact directory, allowed tools, policy, and attempt identity. Website/job content is untrusted data. The runtime cannot change eligibility, quotas, policy, identity binding, lifecycle rules, or receipt requirements.

## Built-in workflows

Core behavior ships as TypeScript modules, not external skills:

- `src/onboarding/`: import staging, extraction, focused gap questions, review, versioned fact mutation, readiness.
- `src/resume/`: evidence selection, master/exact-job build, claim validator, rendering, omissions, manifests.
- scanner modules: source adapters, normalization, deterministic evaluation, explanations, fixed-cohort preview.
- `src/agent/`: model providers, tool loop, budgets, redaction, cancellation, structured outputs.
- `src/browser/`: browser contract, Camofox and Playwright adapters, snapshots, uploads, challenge classification.
- `src/application/`: ATS workflows, answer authority, lifecycle, attempts, receipts, reconciliation.
- `src/server/`: loopback authenticated API/UI and health/readiness endpoints.

Optional Hermes integration must be a thin wrapper over `jobscan` CLI/API and must not contain product correctness.

## CLI contract

```bash
jobscan setup
jobscan doctor
jobscan start

jobscan profile create <id> --target <role>
jobscan profile list|show|import|interview|activate|archive
jobscan profile fact add|amend|supersede
jobscan profile validate <id> --for resume|scan|apply
jobscan profile export <id> --redacted

jobscan resume build --profile <id>
jobscan resume tailor --profile <id> --job <job-id>
jobscan resume show --profile <id> --job <job-id>
jobscan resume verify --artifact <path>

jobscan scan --profile <id>
jobscan jobs --profile <id> --decision eligible|rejected|review
jobscan explain <job-id> --profile <id>
jobscan policy preview --profile <id> --config <path>

jobscan apply --profile <id> --dry-run
jobscan apply --profile <id> --mode autonomous --limit <n>
jobscan applications list|show|retry|reconcile

jobscan backup create|verify|restore
```

## Configuration contract

```yaml
version: 2
activeProfile: engineering-director
ai:
  provider: openai-compatible
  model: configured-model
  baseUrl: https://provider.example/v1
  apiKey: env:JOBSCAN_AI_API_KEY
browser:
  backend: camofox
  headless: true
application:
  enabled: false
  mode: autonomous
  maxApplicationsPerDay: 5
  maxConcurrent: 1
  allowedAdapters: [greenhouse]
  receiptRequired: true
  captcha:
    mode: autonomous
    maxAttempts: 3
    onFailure: automation_blocked
  unknownRequiredAnswer:
    action: blocked_missing_fact
  authentication:
    action: automation_blocked
  legalControl:
    action: blocked_missing_fact
integrations:
  hermes:
    enabled: false
```

Owner enablement authorizes all applications allowed by active deterministic policy. No per-application confirmation is requested.

## Application lifecycle

```text
queued -> applying
  -> challenge_retry -> applying
  -> submitted
  -> blocked_missing_fact
  -> automation_blocked
  -> submission_uncertain
  -> failed_retryable
  -> failed_terminal
```

A stale lease/attempt cannot mutate a newer attempt. Timeout or worker exit without terminal evidence becomes `submission_uncertain`. Reconcile authoritative portal state before retrying uncertain attempts.

## Browser and ATS execution rules

For every attempt:

1. re-check active job and duplicate state;
2. atomically claim with lease and attempt ID;
3. bind exact profile/evaluation/resume hashes;
4. verify company, role, requisition, and canonical URL before data entry;
5. source factual answers from profile authority and narrative answers from evidence IDs;
6. block rather than invent a missing fact;
7. retry supported challenges only within configured limits;
8. re-read populated fields and uploaded document identity before submit;
9. submit without per-job confirmation when autonomous policy allows;
10. capture confirmation text, portal status, URL, screenshot, timestamp, audit hash, and resume hash;
11. validate receipt before marking submitted;
12. continue the queue after blocked or failed attempts.

Initial production-ready application target is Greenhouse. Ashby, Lever, and other ATSs become production-ready only after their own live receipt canary, challenge path evidence when encountered, restart duplicate test, and reconciliation test.

## Receipt contract

A receipt includes schema version, job/profile/version/attempt identity, company, role, requisition, canonical URL, confirmation text or authoritative portal status, submitted timestamp, receipt URL, screenshot path, exact resume hash, and audit hash. Receipt ingestion is immutable and idempotent by attempt and hash.

`submitted` is illegal unless identity and hashes match and external confirmation evidence is present.

## Local UI/API

`jobscan start` launches a loopback-only authenticated service by default. It provides:

- setup/doctor status;
- structured conversational onboarding with accept/edit/reject controls;
- profile and fact management;
- resume preview and claim provenance;
- scan results with explicit reasons;
- queue, attempt, blocker, and receipt views;
- settings, enablement, quota, backup, and deletion controls.

Web readiness must not depend on external scan/model/browser availability. Health reports each dependency independently. No public bind without explicit auth and configuration.

## Privacy and security

- Restrictive permissions and private data root.
- Isolated browser contexts and scoped attempt tokens.
- CSRF protection and authenticated mutations.
- Untrusted webpage/job-description boundary.
- Structured redacted logs with retention.
- No raw form values in routine logs.
- Consistent SQLite snapshots for backup.
- Explicit full-private vs redacted export and explicit purge scope.
- CI scans full git history and packed/release artifacts for secrets and personal markers.
- Browser sandbox may not be disabled merely to make deployment pass.

## Acceptance gates

### A. Standalone setup

- Fresh clone/npm package installs without Hermes present.
- `jobscan setup`, `doctor`, and `start` work with synthetic configuration.
- A model adapter and browser adapter pass independent diagnostics.
- Hermes absence causes no degraded core behavior.

### B. Profiles

- Guided flow requires no internal file editing.
- Two named synthetic profiles remain isolated.
- Imported facts are staged and explicitly accepted/rejected.
- Amendment creates a new version while prior hash remains unchanged.
- Readiness identifies missing application authority.

### C. Resumes

- Master and exact-job outputs use verified evidence only.
- Every factual claim resolves to evidence IDs and ownership boundaries.
- Unsupported requirements are listed, not fabricated.
- Markdown/PDF and manifest hashes verify.
- Profile edits do not change prior artifacts.

### D. Scanner

- Decisions bind profile, profile version, criteria version, and job hash.
- Fixed-cohort previews compare policy changes without mutating history.
- Repeated scan/restart preserves counts and hashes.
- Partial source failures are visible while successful sources commit.

### E. Agent/browser runtime

- Provider conformance tests cover tool calls, malformed output, budget, cancellation, and redaction.
- Browser contract tests cover navigation, reactive fields, upload, snapshot, challenge classification, and shutdown.
- Missing facts, CAPTCHA exhaustion, timeout, stale callback, and uncertain retry paths are deterministic.
- Runtime cannot bypass policy or forge submitted status.

### F. ATS production readiness

For each advertised adapter, independently prove exact target identity, exact resume upload, re-read fields, bounded challenge handling, authoritative receipt, crash/restart duplicate prevention, and reconciliation. Greenhouse is first.

### G. Release

- Full tests, typecheck, lint, formatting, build, coverage, audit, and pack smoke pass.
- Fresh-package install and Docker Compose smoke pass without Hermes.
- Backup -> fresh install -> restore preserves counts, identities, states, and hashes.
- Applications-disabled live shadow scan/restart passes.
- Git history and tarball privacy scans pass.
- README capability labels match measured adapter readiness.

## Delivery graph

1. **Foundation:** revise package/config/CLI for standalone v2; migration framework; setup/doctor; no Hermes runtime path.
2. **Profile vertical:** schemas, storage, onboarding/import staging, fact mutation/versioning, readiness.
3. **Resume vertical:** evidence-grounded master/exact-job artifacts and deterministic renderer/manifests.
4. **Scanner binding:** profile/version/criteria/job-hash identities and fixed-cohort preview.
5. **Agent runtime:** provider contracts/adapters, constrained tools, budgets, cancellation, redaction.
6. **Browser runtime:** BrowserWorker, Camofox adapter, Playwright fallback, diagnostics and fixture tests.
7. **Application runtime:** attempts/lifecycle, authoritative answers, ATS workflow, receipt validator, reconciliation.
8. **Local product surface:** authenticated loopback API/UI for onboarding and operations.
9. **Greenhouse vertical canary:** eligible job through exact resume, browser submission, authoritative receipt, restart dedupe.
10. **Hardening/release:** backup/restore, Compose, privacy/security, docs, package/release gates.
11. **Independent final verification:** frozen-spec audit, clean install without Hermes, negative/mutation tests, complete artifact and capability review.

Each implementation stage uses strict RED-GREEN-REFACTOR, persists evidence in the repository or task metadata, and receives independent review before dependent work advances.

## Definition of done

A fresh user can install Jobscan without Hermes, configure a model and browser through Jobscan, maintain multiple private role profiles, build evidence-traceable resumes, scan deterministic eligible jobs, enable autonomous policy once, submit supported Greenhouse applications through the built-in agent/browser runtime, and inspect authoritative receipts and honest blockers. Restart, retry, backup, restore, packaging, and privacy gates pass without duplicated evaluations or submissions and without personal data entering public artifacts.
