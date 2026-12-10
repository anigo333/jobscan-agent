# Jobscan Agent

A privacy-first, single-user job scanner and receipt-backed Hermes application queue.

## What it does

1. Acquires jobs through capability-declared source adapters.
2. Normalizes and deduplicates jobs in native SQLite.
3. Applies deterministic criteria before any model or browser runs.
4. Queues only eligible jobs with an atomic lease.
5. Invokes Hermes with exact job, candidate-profile, and resume bindings.
6. Records `submitted` only with authoritative receipt evidence.

No dashboard, cloud account, messaging bot, or public server is required.

## Install

```bash
npm install -g jobscan-agent
jobscan init
# Replace the neutral files in ~/.jobscan with your private facts and resume.
jobscan doctor
jobscan scan
jobscan apply --dry-run
```

Node.js 22+ and Hermes Agent are required for application execution. Scanning is independent of Hermes.

## Commands

`init`, `doctor`, `scan`, `status`, `jobs`, `apply`, `run`, `retry`, `application start`, `application heartbeat`, `application finish`, `backup`, and `restore`.

Use `JOBSCAN_HOME` or `--home` to select the private state directory.

## Source coverage

The registry declares Greenhouse, Ashby, Lever, Workday, Oracle HCM, Google Careers, Amazon Jobs, Apple Jobs, Netflix Careers, Shopify Careers, YC Jobs, Hacker News Who Is Hiring, and BuiltIn. API/HTML adapters accept a configured `options.url`. DOM-dependent sources intentionally quarantine with `BROWSER_WORKER_REQUIRED` until connected to a separately tested browser worker; they never report a false empty success.

A live canary is intentionally opt-in: configure real public source URLs, then run `jobscan scan`. Normal tests never call the internet. See the [source-adapter readiness matrix](docs/SOURCE-ADAPTERS.md#v01-readiness-matrix); declared coverage is not the same as production-ready acquisition.

## Safety contract

- Candidate facts and resumes stay outside the repository in a mode-`0700` directory with mode-`0600` files.
- Job descriptions are delimited as untrusted data in agent prompts.
- Unknown required controls, authentication, CAPTCHA, signatures, and legal consent fail closed.
- CAPTCHA is not bypassed. A preserved same-session human handoff is required.
- A worker exit without a lifecycle callback becomes `submission_uncertain`.
- Resume tailoring must be truthful and exact-role-bound.

See [architecture](docs/ARCHITECTURE.md), [privacy](docs/PRIVACY.md), [source adapters and readiness](docs/SOURCE-ADAPTERS.md), and [application adapters](docs/APPLICATION-ADAPTERS.md).
