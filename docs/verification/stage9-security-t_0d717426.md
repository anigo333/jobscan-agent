# Stage 9 security/privacy verification — t_0d717426

## Verdict

**IMPLEMENTATION PASS; RELEASE REMAINS BLOCKED pending independent review and the pre-existing authorized live ATS canary.**

Stage 9 adds a fail-closed privacy scanner over working release inputs, all Git history, the npm package archive, fixture/log surfaces, and an auditable image archive. It also adds a deterministic 12-invariant mutation harness that rejects unrelated failures and restores mutated files byte-for-byte, including interruption cleanup.

No real application was submitted. Applications remain disabled by default.

## Frozen baseline

- Branch: `main`
- Starting commit: `9cb50973ce3bb0ef132ba0b54ee39342dac99a87`
- Starting tree: `920a763d6b2c153e728b7412de3697054fb55ec0`
- `SPEC.md` SHA-256: `9382f447673939a51b00ecdd35be21751187a125eb87429904235bcc58a7abc5`
- `package-lock.json` SHA-256: `62926ebd743faf917ec6bd9c71c7fa378949545b1cedaaf4b688d2a8c040ee1a`
- `Dockerfile` SHA-256: `bf3bf7830be865838bd39e04d2d12743f44876d8a04f1f449f57c62f19ce9c68`
- `compose.yaml` SHA-256: `1f1ae4ce83b421ee960b0964a59464eda57246bf18b93a179594f4a7990e6283`
- Pre-existing untracked `task-2.4-handoff.md` SHA-256: `83dbf9a7b59590d078d842c7273eaddb3eb6115dc6c312ccc5c4c316388a7d92`; it was not modified or included.

## RED → GREEN evidence

The focused Stage 9 test was first run before the production scanner/harness existed and exited nonzero. After implementation and hardening, the focused command passed 6/6:

```text
node --import tsx --test --test-concurrency=1 tests/stage9-security.test.ts
```

Coverage includes every declared private-data class with redacted diagnostics, fixture-scoped allowlisting, image-archive inspection, 12 named production mutations, unrelated-failure rejection, and interrupted-run restoration.

## Privacy gate

Command:

```text
JOBSCAN_IMAGE_ARCHIVE=/tmp/jobscan-stage9-synthetic-image.tar npm run privacy:scan
```

Result: PASS — 101 commits and 7,440 historical blobs inspected; working release inputs, npm tarball, fixture/log surfaces, and image archive passed. The archive was synthetic and auditable because the host Docker build could not complete; it does not substitute for a successful product image build.

The scanner reports class/path only and never echoes matched private values. Scanner input/read/extraction failures exit nonzero. The image/archive extractor rejects absolute and traversal paths.

## Mutation gate

Command:

```text
npm run security:mutations
```

Result: PASS — S9-01 through S9-12 were each killed by a relevant focused assertion; every mutation reported `restored=true`. The harness rejects syntax/module-load failures and includes regression probes for an unrelated failing test and SIGTERM restoration.

Detailed artifact: `docs/verification/stage9-mutation-evidence.md`.

Protected invariants:

1. disappearing post-submit form is not success;
2. broad success text is not submission evidence;
3. consent/legal prompts require authoritative answers;
4. exact uploaded resume hash is required;
5. stale/uncertain attempts cannot duplicate submission;
6. reconciliation must verify external receipt evidence;
7. success requires external confirmation;
8. browser context isolation is per attempt;
9. unsupported answers do not fabricate profile facts;
10. raw answer values are not persisted;
11. Chromium sandbox remains enabled;
12. `application.enabled=false` blocks execution.

## Canonical gates

| Command                                                      | Result                                                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run validate`                                           | PASS — 451 tests, 449 passed, 0 failed, 2 skipped; typecheck, lint, test, build all passed. Log SHA-256 `6a2dd01a5a148c88fff47842e8c3cc53ed9304973bf738cbf908d11a00d24146`.                             |
| `npm run test:coverage`                                      | PASS — 96.27% lines, 84.25% branches, 89.03% functions. Log SHA-256 `78d89f745780af0049928961e98986b6f8a966ee4c55a3518b57589a1f21c8bc`.                                                                 |
| `npm run pack:smoke`                                         | PASS — installed package only, Hermes absent, seven adapters, receipt/hash/private permissions/restart dedupe verified. Log SHA-256 `1ac395e2bb493abfe74abc30b2e88b4998eccd16b9d7b5d6dd0adf5e748d7464`. |
| `npm audit --omit=dev`                                       | PASS — zero vulnerabilities.                                                                                                                                                                            |
| `npm run privacy:scan` with explicit synthetic image archive | PASS.                                                                                                                                                                                                   |
| `npm run security:mutations`                                 | PASS — 12/12 killed and restored.                                                                                                                                                                       |
| `npm run typecheck && npm run lint` after final formatting   | PASS.                                                                                                                                                                                                   |
| `git diff --check`                                           | PASS.                                                                                                                                                                                                   |

Repository-wide `npm run format:check` remains red on 40 files, 36 of which predate and are unrelated to this task. All four Stage 9-owned files were formatted with the installed pinned Prettier; no unrelated mass-formatting was performed.

## Docker/Compose attempt

Direct `docker version` found Docker 29.1.3 but the unprivileged user lacked `/var/run/docker.sock` access. Passwordless `sudo docker info` succeeded.

First privileged `npm run compose:smoke` attempt failed during Playwright download with `ENOSPC`; root had 915 MiB free. After safely pruning 2.935 GiB of inactive Docker build cache, the second build passed Playwright installation but failed at the existing Dockerfile step:

```text
node /app/dist/cli.js --home /opt/jobscan-runtime browser install camofox
managed Camoufox installation command failed
```

Therefore Compose/image runtime verification is **BLOCKED**, not passed. The failed Docker build produced no image archive suitable for a release claim. Stage 9 scanner archive behavior was separately proven with a synthetic tar and fail-closed tests.

## Independent-review boundary

The implementation agent does not self-approve this security/release gate. A reviewer must inspect the changed files, mutation evidence, scanner exclusions/allowlist, and Docker blocker. The broader v1 release also remains blocked on the separately authorized exact-target Greenhouse live receipt canary described in `docs/verification/final-standalone-v1-t_38aca061.md`.
