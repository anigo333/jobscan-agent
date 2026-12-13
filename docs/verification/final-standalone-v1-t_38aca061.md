# Final independent standalone v1 verification — t_38aca061

## Verdict

**BLOCKED — the frozen v1 Definition of Done is not fully proven.**

The standalone control plane, private profile/resume/scanner workflows, provider/browser contracts, fail-closed application lifecycle, authenticated local UI, backup/restore, npm package, Compose deployment, privacy controls, and all canonical gates passed at audited implementation commit `6ee05d7cdb78aad950456ed22226cbcc624b6e8d`.

However, `SPEC.md:381` requires every advertised production-ready ATS adapter to have an independently proven authoritative live receipt canary, challenge evidence when encountered, restart duplicate prevention, and reconciliation. `SPEC.md:410` includes submission of supported Greenhouse applications in the Definition of Done. No exact employer target was authorized for this audit, no real submission was made, and `README.md:48` truthfully says Greenhouse is **not production-ready** without that separately authorized canary. Fixture evidence cannot replace external employer evidence. This is the only release blocker found; the report does not weaken or reinterpret it.

## Frozen identity and scope

- Audited branch: `main`
- Audited implementation commit: `6ee05d7cdb78aad950456ed22226cbcc624b6e8d`
- Frozen specification SHA-256: `9382f447673939a51b00ecdd35be21751187a125eb87429904235bcc58a7abc5`
- `package-lock.json` SHA-256: `c57573fc3327ca932cc99e4ab9236a108a666a23c450ef25e5a2e74c8b8b5bbb`
- `Dockerfile` SHA-256: `ef05b982b5542a69d69db229c914e98a52d4e563b786482f2c8bdaf6a7e6d8f5`
- `compose.yaml` SHA-256: `41f6212828fd74905f500980c6771afe3fb4a5e89f6f1afcfc9882ff118a8860`
- Fixtures and runtime probes were synthetic. No private resume, profile, credential, cookie, browser session, receipt, or employer submission was used.

## Frozen-spec audit matrix

| SPEC gate                   | Status                           | Executable evidence                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Standalone setup         | PASS                             | Pack smoke installed the packed npm artifact and ran `init`, `status`, and `start --check` with a PATH that excludes Hermes. Setup defaults applications and Hermes integration off. Model/browser diagnostics are independent.                                                                                                                                                                             |
| B. Profiles                 | PASS                             | Synthetic profile tests covered two-profile isolation, staging plus explicit accept/reject, amendments and immutable prior manifests, activation/archive, readiness, and private permissions.                                                                                                                                                                                                               |
| C. Resumes                  | PASS                             | Master and exact-job artifacts used verified profile-owned evidence IDs, preserved claim boundaries/provenance, listed unsupported requirements as omissions, emitted Markdown/PDF/manifests, verified hashes, and remained immutable after profile edits.                                                                                                                                                  |
| D. Scanner                  | PASS                             | Frozen identity binds job/profile/profile-version/criteria-version/job hash; fixed-cohort preview is non-mutating; unchanged scan/restart preserves rows and hashes; partial source failures remain visible while successful rows commit.                                                                                                                                                                   |
| E. Agent/browser runtime    | PASS                             | OpenAI-compatible, Anthropic, and Gemini mappings plus malformed/HTTP negative paths passed. Runtime tool calls, malformed output, budgets, cancellation, and redaction passed. Browser navigation/reactive fields/upload/snapshot/challenge/shutdown and missing-backend negatives passed. Missing facts, CAPTCHA exhaustion, timeout, stale callback/lease, and uncertain retry paths passed fail-closed. |
| F. ATS production readiness | **BLOCKED**                      | Greenhouse fixture workflow proves target/readback/resume/challenge/receipt contracts and lifecycle dedupe/reconciliation, but no authorized live employer receipt canary exists. README correctly labels the adapter not production-ready.                                                                                                                                                                 |
| G. Release                  | PASS except dependent ATS canary | Validate, coverage, format, pack smoke, audit, privacy scan, Compose health/restart, backup/restore, and applications-disabled behavior passed. README capability labels are honest.                                                                                                                                                                                                                        |
| Definition of Done          | **BLOCKED**                      | Everything except externally proven supported Greenhouse submission is verified. Applications remain disabled by default, and this audit made zero real submissions.                                                                                                                                                                                                                                        |

## Focused end-to-end verification

Command:

```text
node --import tsx --test --test-concurrency=1 tests/profile.test.ts tests/resume.test.ts tests/stage4-scanner.test.ts tests/providers.test.ts tests/agent-runtime.test.ts tests/browser-runtime.test.ts tests/application-runtime.test.ts tests/application-attempt-atomicity.test.ts tests/runtime-persistence-boundary.test.ts tests/greenhouse-workflow.test.ts tests/stage7-fail-closed-review.test.ts tests/server.test.ts tests/cli.test.ts tests/release.test.ts
```

Result: PASS — 115 tests, 115 passed, 0 failed, 50,954.290833 ms.

This selection directly exercised synthetic multi-profile onboarding, claim provenance and ownership, immutable resume artifacts, deterministic scan/restart, provider/browser negative paths, fail-closed application lifecycle and receipt validation, authenticated loopback UI/CSRF controls, backup/restore, package/Compose declarations, and truthful release labels.

## Known-false mutation audit

Each mutation was applied to the current source, its focused test was required to fail, and the original bytes were restored in `finally`. A final `git status --short` assertion proved restoration.

| Load-bearing invariant     | Known-false mutation                                                                         | Exact kill command                                                                                                                                   | Result                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| No Hermes dependency       | Insert `hermes --version` into `scripts/pack-smoke.sh` after the no-Hermes PATH is installed | `npm run pack:smoke`                                                                                                                                 | KILLED, exit 127: `hermes: command not found`                    |
| No fabricated/absent facts | Disable missing-key and `undefined` checks in `AuthoritativeAnswers.resolveFact`             | `node --import tsx --test --test-concurrency=1 --test-name-pattern="answer resolution rejects absent values" tests/application-runtime.test.ts`      | KILLED, exit 1: missing fact incorrectly resolved                |
| Deterministic eligibility  | Invert scanner enqueue condition from `decision === "eligible"` to `decision !== "eligible"` | `node --import tsx --test --test-concurrency=1 --test-name-pattern="application lineage is cross-profile unique" tests/stage4-scanner.test.ts`       | KILLED, exit 1: expected queued lineage was absent               |
| Exact stale-lease boundary | Change expired-lease comparison from `<=` to `<`                                             | `node --import tsx --test --test-concurrency=1 --test-name-pattern="lease is stale at its exact expiry boundary" tests/application-runtime.test.ts`  | KILLED, exit 1: `0 !== 1` at exact expiry                        |
| Receipt requirement        | Disable both external-confirmation refinements in `src/application/receipts.ts`              | `node --import tsx --test --test-concurrency=1 --test-name-pattern="receipt validation requires exact identities" tests/application-runtime.test.ts` | KILLED, exit 1: required external-confirmation error disappeared |

Mutation summary artifact SHA-256: `65c7a116bff2a8df71bad37fb505553c55cce9cfd7ada7fd78b849014326aa9c`.

Individual mutation log SHA-256 values:

- no-Hermes: `125ceeeda1c5c321ab01474d5946f20eb5264a39f229beb52cdc6577608ae855`
- no-fabrication: `1743201ad01cb230de0c2410332d84ea12c6e8b2ebb0a5cd3c407ecdc379d247`
- deterministic eligibility: `9753c6bcf473150a430742c7866fd09e62b45ead01ba770d9ced5ee2d8504ba4`
- stale lease: `9bd1414d8759d25bee7f78d55c23a2ae09ede247e2be5756e20f613a5e66f3c2`
- receipt requirement: `9ae08e3c4b6b58e07087355be5b5c58ce7fc595dea68b9e966e54fdd068d4af4`

## Canonical gates

| Exact command                                    | Result                                                                                                                                                                                                                      |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run validate`                               | PASS — typecheck, ESLint, 138/138 tests, and build. Test duration 59,825.800569 ms. Log SHA-256 `8802d3d2f6dcd1b0cf19732dd640633d8035fcd942d020f40811805757ef4efb`.                                                         |
| `npm run test:coverage`                          | PASS — 138/138 tests; 97.82% lines, 84.38% branches, 92.56% functions. Log SHA-256 `c55c2b2a2b3de9a27cda63e2d3d382ac797086eb3690592e11b5f38c31b38931`.                                                                      |
| `npm run pack:smoke`                             | PASS — packed artifact installed and ran without Hermes in PATH. Log SHA-256 `f8a48d1b0f16243827821455f285c0c8f472cb3889d12d025d0921d01e3b7fde`.                                                                            |
| `npm audit --omit=dev`                           | PASS — 0 vulnerabilities. Log SHA-256 `6d8c5c8f3d7684adb070417bd608d01ae90aa3dc26a65af03ffda4955f38d9a3`.                                                                                                                   |
| `npm run format:check`                           | PASS — all matched files use Prettier style before report generation; rerun after formatting this report also passed.                                                                                                       |
| `npm run privacy:scan`                           | PASS — full history (58 commits) and `jobscan-agent-0.1.0.tgz`. Log SHA-256 `7a98ef9ef179b0815a28ca2c540fa9ac16161cbc01e9f8bd629be9ad9c7d2dfc`.                                                                             |
| `sudo -n env PATH="$PATH" npm run compose:smoke` | PASS — image built, non-root service became healthy, persisted status worked, restart returned healthy, and applications remained disabled. Log SHA-256 `54c43cebbfc83feaad3ce239495180e14ba275f70d0b857ac232528499d957cb`. |
| `git diff --check`                               | PASS.                                                                                                                                                                                                                       |

The first unsudoed Compose attempt was correctly diagnosed as a host Docker-socket permission issue (`/var/run/docker.sock`), not a product failure. Passwordless `sudo docker info` succeeded, so the exact product smoke was rerun under Docker access and passed.

## Security and privacy review

- Local service rejected unauthenticated state and mutations, rejected authenticated mutations without CSRF, defaulted to loopback, and rejected non-loopback bind without explicit configuration.
- Routine logs omitted the synthetic private value, auth token, and enablement confirmation used by the server fixture.
- Runtime/browser dependency graph excluded persistence authority.
- Application attempts required active matching identity/lease ownership; stale attempts became uncertain and could not retry before reconciliation.
- `submitted` remained impossible through raw status writes or forged receipt inserts.
- Browser contexts were isolated and sandboxed; unsupported authentication/legal controls failed closed.
- Full-history and packed-artifact privacy scan passed. No real application was submitted.

## Required blocker closure

A separate, explicitly authorized canary task must name the exact synthetic/test employer target and may then execute one Greenhouse submission. To close `SPEC.md:381` and `SPEC.md:410`, retain external receipt evidence, exact target and resume identity, bounded challenge evidence if encountered, restart duplicate prevention, and reconciliation evidence. Until that occurs, keep Greenhouse labeled not production-ready and keep applications disabled by default.
