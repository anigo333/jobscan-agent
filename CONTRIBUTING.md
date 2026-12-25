# Contributing

Jobscan Agent accepts focused changes that preserve the standalone and privacy contracts in `SPEC.md`.

## Development

Use Node.js 22 or newer.

```bash
npm ci
npm run validate
npm run test:coverage
npm run pack:smoke
npm audit --omit=dev
```

Behavior changes require strict RED-GREEN-REFACTOR: add and run a focused failing test, make the minimal implementation pass, then run the full validation gates. Keep fixtures synthetic. Never add candidate facts, resumes, credentials, browser profiles, cookies, application receipts, or private logs.

Before opening a pull request, run `git diff --check` and describe exact commands and outcomes. Application execution remains disabled by default, and tests must not submit real applications.

## Issues and support

Use the public issue tracker for bugs and feature requests, but remove all candidate and employer-private data. Report security vulnerabilities privately as described in `SECURITY.md`.
