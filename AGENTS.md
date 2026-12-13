# Jobscan Agent contributor contract

- `SPEC.md` is authoritative. Block rather than weaken or reinterpret it.
- Jobscan must be fully usable without Hermes installed. Hermes is optional integration only.
- Application execution is disabled by default. Do not submit a real application unless a dedicated canary task explicitly authorizes the exact target.
- Never fabricate candidate facts, application receipts, provider responses, browser results, or test evidence.
- Use strict RED-GREEN-REFACTOR for behavior changes: run the focused failing test before production code, then focused green and full regression.
- Keep all fixtures synthetic. No personal identifiers, resumes, credentials, cookies, browser profiles, receipts, or private documents may enter git or package artifacts.
- Canonical validation: `npm run validate && npm run test:coverage && npm run pack:smoke && npm audit --omit=dev`.
- Do not weaken tests, privacy gates, receipt gates, identity binding, lifecycle guards, or deterministic eligibility to achieve green.
- Before committing, inspect `git status` and stage only owned paths. Do not overwrite or discard unrelated work.
- Completion requires persistent artifacts, exact commands and outputs in the task summary, and a clean diff check. A self-report alone is not evidence.
