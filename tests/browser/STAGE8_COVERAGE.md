# Stage 8 authenticated UI coverage specification

All fixtures must be synthetic, application execution must remain disabled unless a test explicitly exercises enablement, and no browser test may invoke an application worker or submit to an external site.

| Surface | Required behavior | Test level | Current evidence |
| --- | --- | --- | --- |
| Authentication | An unauthenticated state request is rejected and cannot read private state. | API | `tests/server.test.ts` asserts `GET /api/state` returns 401 without a bearer token. |
| Mutation authentication | A mutation without authorization is rejected before changing state. | API/browser request | `tests/server.test.ts` asserts `POST /api/profiles` returns 401 and the profile count remains unchanged. |
| CSRF | An authenticated mutation without `x-csrf-token` is rejected without changing state. | API | `tests/server.test.ts` asserts 403 for profile creation without CSRF and the profile count remains unchanged. |
| External readiness | The authenticated web surface remains usable while model, browser, and source diagnostics are degraded, and each dependency is reported independently. | Browser | `test_stage8_onboarding_queue_and_receipt_inspection_without_submission` asserts all three unavailable cards while continuing the workflow. |
| Onboarding review | Imported/staged facts expose explicit accept, edit, and reject controls; accepting or editing preserves provenance, and rejecting does not promote the fact. | Browser + persisted state | `test_stage8_authenticated_onboarding_exposes_staged_fact_review_controls` exercises all three mutations and verifies persisted values, provenance, disposition, and rejection. |
| Queue inspection | Queue identity, profile binding, state, and reason are visible without starting an application. | Browser | The synthetic fixture renders a queued item while applications remain off. |
| Attempt inspection | Attempt identity, job binding, terminal state, and blocker reason are visible. | Browser | The synthetic fixture renders an `automation_blocked` attempt and reason. |
| Blocker inspection | Blocked, failed, human-required, and uncertain applications are separated from the queue view without suppressing unaffected items. | Browser/API | The synthetic fixture covers `automation_blocked`; add one synthetic uncertain case when that UI is implemented. |
| Receipt inspection | Only validated receipt records are shown with attempt identity, immutable hash, and creation time; raw form values are never displayed or logged. | Browser/API | The synthetic fixture inserts through `recordValidatedReceipt` and checks its receipt hash. |
| No submission | Inspection and onboarding coverage performs no external navigation, starts no application worker, and leaves application execution disabled except in the explicit enable/disable control test. | Browser + fixture audit | Fixture URLs use `example.test`; the browser flow only calls the local loopback service. |

The focused RED must fail on the missing staged-fact review controls, not on server startup, authentication, browser launch, or fixture creation. Browser screenshots belong under `.hermes/browser-artifacts/`, which is ignored by git.