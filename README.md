# Jobscan Agent

A privacy-first, standalone job scanner, resume builder, and receipt-backed autonomous application system.

## What it does

1. Acquires jobs through capability-declared source adapters.
2. Normalizes and deduplicates jobs in native SQLite.
3. Applies deterministic criteria before any model or browser runs.
4. Queues only eligible jobs with an atomic lease.
5. Runs the built-in agent/browser boundary with exact job, profile, and resume bindings.
6. Records `submitted` only with authoritative receipt evidence.

No dashboard, cloud account, messaging bot, or public server is required.

## Agentic workflow

```mermaid
flowchart LR
    U["1. Profile onboarding<br/>Choose a target role<br/>Collect facts and measurable outcomes<br/>Add or revise evidence<br/>Keep multiple named profiles"]
    R["2. Resume builder<br/>Build a profile-based master resume<br/>Map job requirements to verified evidence<br/>Tailor and render the job-specific resume"]
    S["3. Job scanner<br/>Acquire and normalize openings<br/>Apply deterministic eligibility rules<br/>Queue only eligible jobs"]
    A["4. Job applier<br/>Claim an eligible job<br/>Tailor the resume for that exact role<br/>Complete and submit the application<br/>Save the employer receipt"]
    E[("Private profile and<br/>evidence store")]
    Q[("SQLite job and<br/>application queue")]

    U -->|selected profile| R
    R -->|resume family| S
    S -->|eligible job| A
    A -->|new verified fact| U
    U <--> E
    R <--> E
    S <--> Q
    A <--> Q
```

A profile is a reusable, private evidence set for a target role or career direction. A user can keep separate profiles, such as `engineering-director`, `infrastructure-leader`, and `sre-manager`, without mixing their positioning or claim boundaries. Editing a fact updates the source evidence; it does not silently rewrite past application artifacts.

| Stage              | What the user can ask                                                                                                          | Standalone module            | Durable output                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| Profile onboarding | “Create an infrastructure Director profile from my reviews,” “add this accomplishment,” or “correct the scope of this metric.” | Built-in onboarding workflow | Named profile, verified facts, projects, accomplishments, application answers, and claim boundaries |
| Resume builder     | “Build the master resume for this profile” or “tailor it to this job description.”                                             | Built-in resume workflow     | Versioned master resume and exact-job PDF with evidence references                                  |
| Job scanner        | “Find new eligible jobs for my engineering-director profile.”                                                                  | Deterministic scanner        | Normalized jobs, frozen decisions, rejection reasons, and eligible queue records                    |
| Job applier        | “Autonomously apply to eligible jobs using this profile.”                                                                      | Built-in application agent   | Exact-role resume, application audit, terminal status, and authoritative employer receipt           |

The intended loop is autonomous after setup: the scanner finds eligible jobs, the built-in agent generates an exact-role resume from the selected profile, completes the form through the configured Camofox or Playwright browser backend, submits it, and records the receipt. **Hermes is not required**; it may be added later only as an optional thin integration over Jobscan's public CLI/API. Public installs keep applications disabled until the owner explicitly enables them. Missing facts or unsupported application flows remain visible terminal states; the agent never invents candidate history or records a submission without evidence.

> **Current v0.2 scope:** standalone guided profile onboarding, evidence-bound resumes, deterministic scanning, the authenticated local UI, browser/model contracts, lease-bound application workflows, and receipt gates are fixture-tested. Autonomous employer submission is disabled by default. Application adapters, including Greenhouse, are **not production-ready** without a separately authorized authoritative live-receipt canary.

## Install

The package is not published to npm yet. For this release candidate, install from a
checked-out source tree or the generated tarball:

```bash
git clone https://github.com/anigo333/jobscan-agent.git
cd jobscan-agent
npm ci
npm run validate
npm install -g .
jobscan setup --non-interactive
jobscan doctor --evaluation
jobscan scan
jobscan apply --dry-run
```

Node.js 22+ is required for npm installs. **Hermes is not required** for setup, scanning, the UI, backup/restore, or application runtime contracts.
This first-run evaluation uses the generated neutral placeholder profile, performs no network scan because no sources are configured, and leaves applications disabled. `doctor --evaluation` verifies the installed local runtime only while sources remain unconfigured and applications remain disabled; it reports placeholder identity as a warning and requires neither private candidate facts nor a model provider. Before configuring sources or applying, replace the neutral files in `~/.jobscan` with private facts and a truthful resume, configure a model provider, and run strict `jobscan doctor`.

### Five-minute guided setup

For a personalized private home, run `jobscan setup` in a terminal. The guided flow
customizes profile management only: it creates or selects a profile, records
owner-confirmed identity, authorization, sponsorship, role, location, remote, and
relocation facts, and copies a truthful resume into that profile's private source
documents. Type `cancel` before confirmation to leave a new home unpublished.

The wizard reuses the existing setup defaults; it does not ask about sources, model
providers, credentials, browsers, notifications, deployment, or application policy.
Applications therefore remain disabled by default and setup never submits. An existing
`JOBSCAN_HOME` keeps its global configuration and enters profile management instead of
being overwritten or rejected. The final report prints exact profile review,
correction, activation, archive, and readiness commands without claiming source,
model, or application readiness. Use
`jobscan setup --non-interactive` for the backward-compatible neutral evaluation home.

Current limitations: source, model, browser, and application configuration remain
separate from profile onboarding; no application adapter is production-ready without
its separately authorized live receipt canary.

### Docker Compose

```bash
cp .env.example .env
openssl rand -hex 32  # put this value in JOBSCAN_AUTH_TOKEN
docker compose up --build -d
docker compose ps
```

The service binds only to `127.0.0.1:3210`, runs as an unprivileged user, persists `/data`, and creates a fresh v2 home with `application.enabled: false`. Back up the entire private home with `jobscan backup create PATH`; use `jobscan backup verify PATH` before `jobscan backup restore PATH` into a fresh home.

## Commands

`setup`, `doctor`, `start`, `scan`, `status`, `jobs`, `apply --profile <id> --dry-run`, `apply --profile <id> --mode autonomous --limit <n>`, `applications list|show|retry|reconcile`, and `backup create|verify|restore`. Legacy `application start|heartbeat|finish` callbacks remain compatibility-only and are not standalone execution authority.

Use `JOBSCAN_HOME` or `--home` to select the private state directory.

## Source coverage

The registry declares Greenhouse, Ashby, Lever, Workday, Oracle HCM, Google Careers, Amazon Jobs, Apple Jobs, Netflix Careers, Shopify Careers, YC Jobs, Hacker News Who Is Hiring, and BuiltIn. API/HTML adapters accept a configured `options.url`. DOM-dependent sources intentionally quarantine with `BROWSER_WORKER_REQUIRED` until connected to a separately tested browser worker; they never report a false empty success.

A live canary is intentionally opt-in: configure real public source URLs, then run `jobscan scan`. Normal tests never call the internet. See the [source-adapter readiness matrix](docs/SOURCE-ADAPTERS.md#v01-readiness-matrix); declared coverage is not the same as production-ready acquisition.

## Readiness matrix

| Capability                                  | Verified level                                                                      | Production-ready?                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------- |
| Profiles, resumes, scanner, queue, local UI | Fixture-tested with restart and security regression coverage                        | Local standalone use only                           |
| Greenhouse/Ashby source acquisition         | Fixture-tested; prior point-in-time public canary evidence is documented separately | No                                                  |
| Greenhouse application workflow             | Fixture-tested browser and receipt contract only                                    | **No — no authorized live employer receipt canary** |
| Other ATS application workflows             | Declared contracts or fixture-tested components as documented                       | No                                                  |

## Safety contract

- Candidate facts and resumes stay outside the repository in a mode-`0700` directory with mode-`0600` files.
- Job descriptions are delimited as untrusted data in agent prompts.
- Unknown required controls, authentication, CAPTCHA, signatures, and legal consent fail closed.
- CAPTCHA is not bypassed. A preserved same-session human handoff is required.
- A worker exit without a lifecycle callback becomes `submission_uncertain`.
- Resume tailoring must be truthful and exact-role-bound.

See [architecture](docs/ARCHITECTURE.md), [privacy](docs/PRIVACY.md), [source adapters and readiness](docs/SOURCE-ADAPTERS.md), and [application adapters](docs/APPLICATION-ADAPTERS.md).

See also [contributing](CONTRIBUTING.md), [security and private vulnerability reporting](SECURITY.md), and the [changelog](CHANGELOG.md). Public support is provided through the repository issue tracker; do not include candidate data, credentials, receipts, or private logs in an issue.
