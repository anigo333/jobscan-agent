# Changelog

All notable changes to Jobscan Agent are documented here.

## 0.2.0 - release candidate

- Added a self-guided terminal setup flow for creating, reviewing, correcting, activating, and archiving private candidate profiles while preserving existing Jobscan homes and global configuration.
- Added model-provider configuration for OpenAI-compatible, OpenAI, Anthropic, Google, and Ollama endpoints, with API keys stored as mode-`0600` file references rather than config literals.
- Added a redacted explained-configuration preview that shows the selected profile, model, browser, sources, criteria, and application state without disclosing credentials.
- Kept applications disabled by default. Setup does not submit applications, and no application adapter is promoted to production-ready by this release.
- Preserved the existing job-source and application-adapter registries and their readiness classifications.

The package is not published to npm. The supported v0.2.0 candidate artifact is the npm-format tarball attached to the hosted GitHub release after independent verification.

## 0.1.1 - release candidate

- Assigned the next unused package and hosted-release identity without changing product behavior.

Version 0.1.1 was assigned as an intermediate release candidate; it was not published to npm.

## 0.1.0 - release candidate

- Added standalone profile, resume, deterministic scan, queue, local UI, browser/runtime, receipt, reconciliation, backup, and privacy contracts.
- Added npm-package and Docker Compose deployment paths that do not require Hermes.
- Added privacy checks for source, complete Git history, package archives, and container image layers.
- Added all-table restart/rescan idempotency verification with application execution disabled by default.

This release candidate is fixture-tested. Employer application adapters are not production-ready until each supported workflow passes a separately authorized live receipt canary.
