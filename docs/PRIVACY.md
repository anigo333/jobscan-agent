# Privacy and threat model

Private assets include identity, contact data, work authorization, resume, answers, cookies, browser profiles, and receipts. They must never be committed. Runtime state defaults to a private home; normal logs contain lifecycle metadata, not form values.

Threats addressed: source prompt injection, secret commits, duplicate submission, false submission claims, worker crashes, stale leases, SQL mutation of audit events, unsupported site drift, and accidental placeholder use.

CAPTCHA, authentication, MFA, signatures, consent, and unknown legal attestations are human-only boundaries. Anti-detection tooling may improve public-page rendering but must not defeat access controls or rate limits.

Run `npm run privacy:scan` before release. It scans the full Git history and the exact npm tarball for secret patterns, private absolute home paths, and configured personal markers. CI uses a pinned history-aware secret scanner with full checkout depth. Backups are full-private artifacts: manifests provide integrity, not encryption; keep them outside source control with mode-`0600` files and apply the operator's encrypted-storage retention policy.
