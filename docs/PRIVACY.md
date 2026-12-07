# Privacy and threat model

Private assets include identity, contact data, work authorization, resume, answers, cookies, browser profiles, and receipts. They must never be committed. Runtime state defaults to a private home; normal logs contain lifecycle metadata, not form values.

Threats addressed: source prompt injection, secret commits, duplicate submission, false submission claims, worker crashes, stale leases, SQL mutation of audit events, unsupported site drift, and accidental placeholder use.

CAPTCHA, authentication, MFA, signatures, consent, and unknown legal attestations are human-only boundaries. Anti-detection tooling may improve public-page rendering but must not defeat access controls or rate limits.

Run `npm test` before release; the privacy test scans product content for credentials and private absolute home paths. Run a dedicated secret scanner in CI for history-aware detection.
