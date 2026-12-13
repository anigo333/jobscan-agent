# Jobscan Agent

A privacy-first, standalone job scanner, resume builder, and receipt-backed autonomous application system.

## What it does

1. Acquires jobs through capability-declared source adapters.
2. Normalizes and deduplicates jobs in native SQLite.
3. Applies deterministic criteria before any model or browser runs.
4. Queues only eligible jobs with an atomic lease.
5. Invokes Hermes with exact job, candidate-profile, and resume bindings.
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

> **Current v0.1 scope:** the deterministic scanner, SQLite queue, lease-bound lifecycle, and receipt gate are implemented. The standalone named-profile onboarding, resume builder, built-in model/browser runtime, local product UI, and live-canary adapter matrix shown above are under active development and must not be treated as production-ready until implemented and verified.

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
