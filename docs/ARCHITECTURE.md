# Architecture

`source adapter → normalization → deterministic policy → SQLite queue → built-in agent/browser runtime → receipt`

SQLite is authoritative. `jobs`, `evaluations`, `applications`, `events`, and `source_health` provide persistence and auditability. Events are immutable by database trigger. Claims use `BEGIN IMMEDIATE` and leases, preventing concurrent duplicate workers. Expired applying leases become `submission_uncertain`.

Source failures are isolated: successful sources commit while failures remain visible in health state. Browser-required adapters are explicit contracts, not fake scrapers.

The built-in agent/browser runtime binds a canonical URL, requisition, exact private profile, exact master resume, private output directory, and lease-bound lifecycle callbacks. Job text is untrusted data. Optional Hermes integration may call only public Jobscan CLI/API contracts and is not required for product correctness.
