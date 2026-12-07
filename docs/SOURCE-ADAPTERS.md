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
