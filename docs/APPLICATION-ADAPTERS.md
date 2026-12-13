# Application adapters

The capability registry covers Ashby, Greenhouse, Lever, Workday, Oracle HCM, Amazon Jobs, iCIMS, and tested custom forms. An adapter must declare account requirements, resume upload, reactive controls, disclosures, review validation, submission, receipt verification, and human checkpoints.

The queue runner does not contain site-specific browser scripts. It invokes Hermes with the established `resume-tailoring` and `job-applications` skills and an exact role binding. Hermes must call the local lifecycle command:

```bash
jobscan application heartbeat APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID
jobscan application finish APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID --status submitted --evidence /private/receipt.json
jobscan application finish APPLICATION_ID --worker WORKER --attempt ATTEMPT_ID --status needs_human --reason CAPTCHA
```

Receipt JSON needs `confirmation` or authoritative `portalStatus`. Browser automation must preserve the session at CAPTCHA, authentication, MFA, signature, consent, or unknown required controls and request a secure human handoff. It must not bypass those controls.

## v0.1 readiness

The registry is a capability declaration and routing contract, not a claim that this package contains a universal form filler. Site-specific execution is delegated to the separately installed Hermes `resume-tailoring` and `job-applications` skills.

The local package verifies the boundaries it owns: exact role/resume/profile binding, untrusted-description delimiting, lease-bound callbacks, stale-callback rejection, timeout/kill handling, and receipt-gated `submitted` state. End-to-end production readiness still depends on the installed Hermes build, the loaded skill versions, the target ATS, and a live employer receipt. Begin with applications disabled and a one-application daily quota after shadow scanning passes.
