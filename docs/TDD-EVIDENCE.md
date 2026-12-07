## Slice 4 — fresh CLI, doctor, backup and restore

- RED: `npm test` — failed with `ERR_MODULE_NOT_FOUND` for `src/ops.js`.
- Intermediate run correctly revealed that a fresh placeholder profile must make `doctor` fail closed; the test was corrected to require that safety behavior.
- GREEN: `npm test` — 13 tests passed, including CLI init/status, fail-closed doctor, and SQLite integrity-checked backup/restore.
