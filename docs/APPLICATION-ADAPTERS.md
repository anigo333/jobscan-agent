# Application adapters

The capability registry covers Ashby, Greenhouse, Lever, Workday, Oracle HCM, Amazon Jobs, iCIMS, and tested custom forms. An adapter must declare account requirements, resume upload, reactive controls, disclosures, review validation, submission, receipt verification, and human checkpoints.

The queue runner does not contain site-specific browser scripts. It invokes Hermes with the established `resume-tailoring` and `job-applications` skills and an exact role binding. Hermes must call the local lifecycle command:

```bash
jobscan application heartbeat JOB_ID --worker WORKER
jobscan application finish JOB_ID --status submitted --evidence /private/receipt.json
jobscan application finish JOB_ID --status needs_human --reason CAPTCHA
```

Receipt JSON needs `confirmation` or authoritative `portalStatus`. Browser automation must preserve the session at CAPTCHA, authentication, MFA, signature, consent, or unknown required controls and request a secure human handoff. It must not bypass those controls.
