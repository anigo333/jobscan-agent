# Changelog

All notable changes to Jobscan Agent are documented here.

## 0.1.1 - release candidate

- Assigned the next unused package and hosted-release identity without changing product behavior.

Version 0.1.1 is assigned for the next hosted release and npm publication; neither publication has occurred yet.

## 0.1.0 - release candidate

- Added standalone profile, resume, deterministic scan, queue, local UI, browser/runtime, receipt, reconciliation, backup, and privacy contracts.
- Added npm-package and Docker Compose deployment paths that do not require Hermes.
- Added privacy checks for source, complete Git history, package archives, and container image layers.
- Added all-table restart/rescan idempotency verification with application execution disabled by default.

This release candidate is fixture-tested. Employer application adapters are not production-ready until each supported workflow passes a separately authorized live receipt canary.
