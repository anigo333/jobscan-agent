# Application adapters

The capability registry covers Ashby, Greenhouse, Lever, Workday, Oracle HCM, Amazon Jobs, iCIMS, and tested custom forms. An adapter must declare account requirements, resume upload, reactive controls, disclosures, review validation, submission, receipt verification, and human checkpoints.

Application workflows use the built-in browser and lifecycle contracts with an exact role binding. Optional external integrations may call only these public lifecycle commands:

```bash
jobscan application heartbeat APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID
jobscan application finish APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID --status submitted --evidence /private/receipt.json
jobscan application finish APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID --status needs_human --reason CAPTCHA
```

Receipt JSON needs `confirmation` or authoritative `portalStatus`. Browser automation must preserve the session at CAPTCHA, authentication, MFA, signature, consent, or unknown required controls and request a secure human handoff. It must not bypass those controls.

## v0.1 readiness

The registry is a capability declaration and routing contract, not a claim that this package contains a universal form filler.

The package fixture-tests exact role/resume/profile binding, untrusted-description delimiting, lease-bound callbacks, stale-callback rejection, timeout handling, and receipt-gated `submitted` state. No ATS application adapter is production-ready. Greenhouse specifically remains fixture-tested until a separately authorized live employer submission yields an authoritative receipt and passes restart dedupe and reconciliation gates. Applications remain disabled by default.
