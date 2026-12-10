# Source adapters

Each adapter declares acquisition mode, stability, canonical-detail/compensation/date support, application family, required domains, and whether a browser worker is mandatory.

Configure a public JSON endpoint with:

```yaml
sources:
  - provider: greenhouse
    key: example-board
    enabled: true
    options:
      url: https://boards-api.greenhouse.io/v1/boards/example/jobs?content=true
      company: Example Corp
```

Adapters normalize stable IDs, title, company, canonical URL, requisition, description, locations, posting date, and compensation. Add adapters by implementing `SourceAdapter`, adding a neutral fixture contract test, and proving these invariants:

- pagination or advertised-total reconciliation where applicable;
- stable-ID deduplication across queries and locations;
- one canonical employer URL resolves successfully;
- zero rows is distinguished from parse/selector drift;
- failures update health and do not roll back other sources;
- network is absent from default tests.

DOM sources need a separate browser worker that returns the same normalized JSON contract. If it is unavailable or selectors drift, quarantine the source visibly.

## v0.1 readiness matrix

Readiness terms are deliberately strict:

- **Declared** — capability metadata exists.
- **Fixture-normalized** — a representative provider payload is covered by an automated normalization test.
- **Live-canary checked** — a public endpoint was fetched and its current payload parsed during release verification. This is a point-in-time check, not a production-readiness claim.
- **Production-ready** — pagination, advertised-total reconciliation, retries/rate limits, quarantine, and drift monitoring have all been verified.

| Provider                                                                    | v0.1 level                                | Acquisition behavior                                                                                                 |
| --------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Greenhouse                                                                  | Live-canary checked; not production-ready | Public API fetch plus normalized fixture. Pagination/total reconciliation and ongoing canary automation remain open. |
| Ashby                                                                       | Live-canary checked; not production-ready | Public API fetch plus normalized fixture. Pagination/total reconciliation and ongoing canary automation remain open. |
| Lever                                                                       | Fixture-normalized; not production-ready  | Public API adapter and fixture test. No passing release-time live canary is claimed.                                 |
| Hacker News Who Is Hiring                                                   | Fixture-normalized; not production-ready  | Algolia API adapter and comment-identity fixture. No passing release-time live canary is claimed.                    |
| Workday, Oracle HCM, Amazon Jobs, Netflix Careers, Shopify Careers, YC Jobs | Declared only                             | Fail visibly with `HTML_WORKER_REQUIRED`; no generic HTML parser is presented as complete.                           |
| Google Careers, Apple Jobs, BuiltIn                                         | Declared only                             | Fail visibly with `BROWSER_WORKER_REQUIRED`; the isolated browser worker is not implemented in v0.1.                 |

No v0.1 source adapter is labelled production-ready. Release-time live checks used public Figma Greenhouse and Notion Ashby boards and recorded only HTTP/payload/normalization viability; they did not exercise the missing robustness controls above.
