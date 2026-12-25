# Third-party release candidate verification

Task: `t_02046dcf`

This candidate was prepared without publishing, tagging, pushing, or submitting an employer application. All exercised application workflows used synthetic fixtures, and application execution remained disabled by default.

## TDD evidence

### First-publication history coverage

RED: `node --import tsx --test --test-name-pattern='full-history privacy coverage' tests/stage9-security.test.ts` failed because output was `commits=109 blobs=8645` with no byte count.

GREEN: The same command passed after counting bytes read from history. Fresh full-history evidence: 109 commits, 8,645 blobs, 66,413,602 bytes.

### Restart/rescan durability

RED: `node --import tsx --test --test-name-pattern='installed-artifact fixture smoke|Stage 8 scripts retain' tests/stage8-packaging.test.ts` failed because `tablesBefore` and `tablesAfter` were absent and Compose did not assert them.

GREEN: The same command passed after the synthetic fixture runner restarted, repeated the unchanged ingest/evaluation/queue path, and compared row counts plus canonical SHA-256 for every durable SQLite table.

### Third-party guidance

RED: `node --import tsx --test --test-name-pattern='third-party release' tests/release.test.ts` failed with missing `CONTRIBUTING.md`.

GREEN: The same command passed after adding contribution, security, changelog, and synthetic example configuration files.

## Fresh verification

- `npm run validate`: PASS; typecheck, lint, 464 tests (462 pass, 0 fail, 2 opt-in skips), and build.
- `npm run test:coverage`: PASS; 464 tests (462 pass, 0 fail, 2 skips); all-file line coverage 96.34%.
- `npm run pack:smoke`: PASS; installed only the packed artifact with Hermes absent, exercised seven adapters, strict synthetic receipts, private permissions, and all-table restart/rescan idempotency.
- `node scripts/privacy-scan.mjs --surface working-release-inputs .`: PASS.
- `node scripts/privacy-scan.mjs --git-history`: PASS; 109 commits, 8,645 blobs, 66,413,602 bytes.
- Packed archive scan: PASS; 138 package paths and the new public guidance/example files were present.
- `npm run security:mutations`: PASS; S9-01 through S9-12 were killed and each production file was restored.
- `npm audit --omit=dev`: PASS; 0 vulnerabilities.
- `JOBSCAN_AUTH_TOKEN=compose-smoke-synthetic-token-00000000 docker compose config --quiet`: PASS.
- `git diff --check`: PASS.

## Honest environment limitation

The worker account is not a member of the host `docker` group; `/var/run/docker.sock` is `root:docker` mode `0660`. Therefore the Docker build, image-layer scan, browser-in-container launch, Compose runtime, restart, and volume-persistence checks could not run here. `npm run privacy:scan` correctly failed closed with exit 2 at the image gate after source/history/package scanning. Static Docker/Compose contracts, Compose configuration rendering, packed-artifact installation, and the synthetic restart/rescan gate passed. A release remains blocked until an authorized Docker-capable environment runs `npm run compose:smoke` and `npm run privacy:scan` (or supplies `JOBSCAN_IMAGE_ARCHIVE`).
