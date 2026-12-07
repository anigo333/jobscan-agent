# Architecture

`source adapter → normalization → deterministic policy → SQLite queue → Hermes runner → receipt`

SQLite is authoritative. `jobs`, `evaluations`, `applications`, `events`, and `source_health` provide persistence and auditability. Events are immutable by database trigger. Claims use `BEGIN IMMEDIATE` and leases, preventing concurrent duplicate workers. Expired applying leases become `submission_uncertain`.

Source failures are isolated: successful sources commit while failures remain visible in health state. Browser-required adapters are explicit contracts, not fake scrapers.

Hermes is launched as an argv process (`shell:false`). The prompt binds a canonical URL, requisition, exact private profile, exact master resume, private output directory, and callback argv. Job text is untrusted data.
