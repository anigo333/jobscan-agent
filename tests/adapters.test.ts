import test from "node:test";
import assert from "node:assert/strict";
import { sourceRegistry } from "../src/sources.js";

test("every source adapter parses a neutral fixture into the normalized contract", () => {
  for (const [name, adapter] of sourceRegistry) {
    const [job] = adapter.parse(
      {
        jobs: [
          {
            id: `${name}-1`,
            title: "Engineering Manager",
            company: "Example Corp",
            absolute_url: `https://${adapter.capabilities.requiredDomains[0]}/jobs/1`,
            description: "Lead reliable systems",
            location: { name: "Remote - US" },
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
      { key: "fixture", options: { company: "Example Corp" } },
    );
    assert.ok(job, `${name} returned no fixture job`);
    assert.equal(job.provider, name);
    assert.match(job.canonicalUrl, /^https:\/\//);
    assert.ok(job.id && job.title && job.company);
  }
});

test("browser sources fail visibly instead of silently returning zero", async () => {
  for (const adapter of sourceRegistry.values()) {
    if (adapter.capabilities.browserRequired)
      await assert.rejects(
        adapter.fetch({ key: "fixture", options: {} }, { fetch }),
        /BROWSER_WORKER_REQUIRED/,
      );
  }
});
