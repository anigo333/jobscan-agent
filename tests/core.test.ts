import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { initHome, loadConfig } from "../src/config.js";
import { sourceRegistry } from "../src/sources.js";
import { evaluateJob } from "../src/policy.js";

const providers = [
  "greenhouse",
  "ashby",
  "lever",
  "workday",
  "oracle-hcm",
  "google-careers",
  "amazon-jobs",
  "apple-jobs",
  "netflix-careers",
  "shopify-careers",
  "yc-jobs",
  "hacker-news-who-is-hiring",
  "builtin",
];

test("init creates private neutral configuration and resume scaffold", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-"));
  await initHome(root);
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(path.join(root, "config.yaml"))).mode & 0o777,
    0o600,
  );
  assert.equal((await loadConfig(root)).version, 2);
  assert.equal((await loadConfig(root)).browser.backend, "camofox");
  assert.match(
    await readFile(path.join(root, "candidate.yaml"), "utf8"),
    /candidate@example\.com/,
  );
});

test("registry declares every robust source with truthful capabilities", () => {
  assert.deepEqual([...sourceRegistry.keys()].sort(), [...providers].sort());
  for (const adapter of sourceRegistry.values()) {
    assert.ok(
      ["public-api", "html", "browser"].includes(
        adapter.capabilities.discoveryMode,
      ),
    );
    assert.ok(adapter.capabilities.requiredDomains.length > 0);
  }
});

test("deterministic policy preserves explicit rejection and review reasons", () => {
  const base = {
    id: "x",
    provider: "greenhouse",
    sourceKey: "demo",
    title: "Director of Engineering",
    company: "Example Corp",
    canonicalUrl: "https://example.com/jobs/x",
    requisition: "REQ-1",
    description: "distributed systems leadership",
    locations: [{ country: "US", remote: true }],
    postedAt: "2026-12-01T00:00:00Z",
    compensation: { currency: "USD", minimum: 260000 },
  };
  const criteria = {
    includeTitles: ["Director.*Engineering"],
    excludeTitles: ["Product"],
    countries: ["US"],
    remote: true,
    relocation: true,
    minimumBase: 250000,
    currency: "USD",
    postedWithinDays: 14,
    excludedCompanies: [],
    requiredKeywords: ["distributed"],
    excludedKeywords: ["clearance"],
    requireWorkAuthorizationMatch: true,
  };
  const candidate = {
    version: 1,
    identity: { name: "Example Candidate", email: "candidate@example.com" },
    workAuthorization: { countries: ["US"], requiresSponsorship: false },
    locations: { countries: ["US"], remote: true, relocation: true },
    approvedAnswers: {},
  };
  assert.equal(
    evaluateJob(base, criteria, candidate, new Date("2026-12-07T00:00:00Z"))
      .decision,
    "eligible",
  );
  const rejected = evaluateJob(
    { ...base, title: "Product Director" },
    criteria,
    candidate,
    new Date("2026-12-07T00:00:00Z"),
  );
  assert.equal(rejected.decision, "rejected");
  assert.ok(rejected.reasons.some((r) => r.code === "TITLE_EXCLUDED"));
  const review = evaluateJob(
    { ...base, compensation: undefined },
    criteria,
    candidate,
    new Date("2026-12-07T00:00:00Z"),
  );
  assert.equal(review.decision, "review");
  assert.ok(review.reasons.some((r) => r.code === "COMPENSATION_UNKNOWN"));
});
