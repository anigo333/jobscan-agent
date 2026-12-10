# TDD execution evidence

This log records commands actually run while implementing vertical behavior slices. RED entries show expected behavior failure before production implementation; GREEN entries show the subsequent passing run.

## Slice 1 — private initialization, registry, deterministic policy

- RED: `npm test` failed with `ERR_MODULE_NOT_FOUND` for `src/config.js`, confirming the behavior was absent.
- GREEN: `npm test` passed 3 tests: private neutral initialization, all-source capability registry, and explicit eligible/rejected/review policy reasons.

## Slice 2 — native SQLite lifecycle and durable queue

- RED: `npm test` failed with `ERR_MODULE_NOT_FOUND` for `src/store.js`.
- Intermediate run exposed a real schema defect (`jobs` column/value mismatch); implementation was corrected.
- GREEN: `npm test` passed persistence, immutable audit, lease, crash-recovery, receipt, and quota tests.

## Slice 3 — resilient scan and fail-closed Hermes runner

- RED: `npm test` failed with `ERR_MODULE_NOT_FOUND` for `src/scanner.js`.
- GREEN: `npm test` passed partial-source commit/health, ATS capability registry, exact resume/job prompt binding, prompt-injection containment, human checkpoints, and uncertain worker exit.

## Slice 4 — fresh CLI, doctor, backup and restore

- RED: `npm test` failed with `ERR_MODULE_NOT_FOUND` for `src/ops.js`.
- Intermediate run correctly revealed that a fresh placeholder profile must make `doctor` fail closed; the test was corrected to require that safety behavior.
- GREEN: `npm test` passed CLI init/status, fail-closed doctor, and SQLite integrity-checked backup/restore.

## Review regressions

- RED: direct pipeline test reproduced uncaught `spawn ... ENOENT` for a missing Hermes executable.
- GREEN: runner launch failures now become `submission_uncertain`; the dedicated regression test passes.
- Hermes CLI help was inspected and the invocation was corrected from unsupported `--prompt` to `chat --query ... --quiet --source tool`.
- RED: a queued row could be marked submitted with arbitrary receipt text and no active attempt.
- GREEN: terminal callbacks require an active, unexpired worker+attempt lease; submitted receipts are schema-validated and bound to job/company/requisition/canonical URL.
- RED: representative HN payloads parsed as zero jobs and generic IDs could collide across boards.
- GREEN: provider-specific fixtures now pass for Greenhouse, Ashby, Lever, and HN; unsupported acquisition modes fail visibly.
- RED: copying only the SQLite main file lost committed live-WAL rows.
- GREEN: SQLite-native backup captures live-WAL state and passes integrity verification.
- RED: `apply --dry-run` claimed jobs and changed attempts/events.
- GREEN: dry-run is read-only and reports the queued plan.
- RED: a TERM-ignoring worker could leave the runner promise hanging indefinitely.
- GREEN: timeout escalates from SIGTERM to SIGKILL and records `submission_uncertain`.
- RED: representative HN comments inherited the shared thread title/source key instead of the comment's company, role, and location.
- GREEN: HN comment headings are normalized into company/title/location and link to the exact comment.
- RED: an expired attempt could be revived by heartbeat, and runner fallback threw after lease expiry; the production lease was shorter than the worker timeout.
- GREEN: heartbeat rejects expired leases, runner recovery records uncertainty, and the claim lease exceeds timeout plus kill grace.
- RED: clean tracked-tree packaging omitted ignored `dist/`; `run --dry-run` still scanned and mutated persistent state.
- GREEN: `prepack` builds the distributable from source, and `run --dry-run` bypasses scanning and remains read-only.
- RED: on a legacy database, Store construction migrated `applications` before `run --dry-run` reached its observational branch.
- GREEN: `run --dry-run` opens SQLite read-only before schema setup; the legacy schema and database metadata remain unchanged.

## Final verification

- `npm run validate`: 27/27 tests passed plus typecheck, ESLint, and build.
- `npm run test:coverage`: 27/27 passed; 94.28% line coverage overall.
- `npm run format:check`: passed.
- `npm run pack:smoke`: passed from the packed npm artifact.
- Clean staged-tree `npm ci`, validation, and pack smoke: passed.
- `npm audit --omit=dev`: 0 vulnerabilities.
- Personal-marker scan: 0 matches.
