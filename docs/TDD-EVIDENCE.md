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
- Lifecycle callback now carries worker ownership and rejects invalid terminal transitions.

## Final verification

- `npm run validate`: 17/17 tests passed plus typecheck, ESLint, and build.
- `npm run format:check`: passed.
- `npm run pack:smoke`: passed from the packed npm artifact.
- Clean-tree `npm ci`, validation, and pack smoke: passed.
- `npm audit --omit=dev`: 0 vulnerabilities.
- Personal-marker scan: 0 matches.
