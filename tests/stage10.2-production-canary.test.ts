import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import * as YAML from "yaml";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { configSchema } from "../src/config.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import {
  exactCanaryAdmission,
  loadExactCanaryAuthorization,
  submitExactCanary,
} from "../src/application/canary.js";
import { ProfileStore } from "../src/onboarding/profiles.js";
import { ResumeStore } from "../src/resume/artifacts.js";
import { Store } from "../src/store.js";

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

async function authorization(overrides: Record<string, unknown> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage10-canary-"));
  const resumePath = path.join(root, "resume.pdf");
  const resume = Buffer.from("synthetic resume only\n");
  await writeFile(resumePath, resume, { mode: 0o600 });
  const now = Date.now();
  const value = {
    schemaVersion: 1,
    authorized: true,
    adapterId: "greenhouse",
    active: true,
    eligibility: "eligible",
    employer: "Synthetic Data Systems",
    title: "Director of Synthetic Infrastructure",
    requisition: "SYN-4273642012",
    wrapperCanonicalUrl: "https://careers.example.test/jobs/SYN-4273642012",
    providerUrl: "https://job-boards.greenhouse.io/example/jobs/8431398",
    providerJobId: "8431398",
    profileId: "synthetic-profile-id",
    profileSlug: "synthetic",
    profileVersion: 1,
    resumePath: path.basename(resumePath),
    resumeSha256: digest(resume),
    backend: "playwright",
    quota: 1,
    issuedAtUtc: new Date(now - 30_000).toISOString(),
    expiresAtUtc: new Date(now + 5 * 60_000).toISOString(),
    ...overrides,
  };
  const bytes = JSON.stringify(value);
  const file = path.join(root, "authorization.json");
  await writeFile(file, bytes, { mode: 0o600 });
  return { file, value, bytes, digest: digest(bytes) };
}

test("exact canary authorization is strict, digest-bound, short-lived, quota-one, and resume-bound", async () => {
  const valid = await authorization();
  const loaded = await loadExactCanaryAuthorization(valid.file, valid.digest);
  assert.equal(loaded.manifestDigest, valid.digest);
  assert.equal(loaded.authorization.providerJobId, "8431398");

  for (const [name, override, expected] of [
    ["not-authorized", { authorized: false }, /authorized/i],
    ["closed", { active: false }, /active/i],
    ["ineligible", { eligibility: "rejected" }, /eligib/i],
    ["quota", { quota: 2 }, /quota/i],
    ["backend", { backend: "selenium" }, /backend/i],
    [
      "expired",
      { expiresAtUtc: new Date(Date.now() - 1_000).toISOString() },
      /expired|time/i,
    ],
    [
      "too-long",
      { expiresAtUtc: new Date(Date.now() + 16 * 60_000).toISOString() },
      /15-minute|lifetime/i,
    ],
    ["provider-job", { providerJobId: "other" }, /provider/i],
    ["extra-key", { candidateFacts: { secret: true } }, /unrecognized|strict/i],
  ] as const) {
    const item = await authorization(override);
    await assert.rejects(
      () => loadExactCanaryAuthorization(item.file, item.digest),
      expected,
      name,
    );
  }
  await assert.rejects(
    () => loadExactCanaryAuthorization(valid.file, "0".repeat(64)),
    /digest/i,
  );
  const wrongResume = await authorization({ resumeSha256: "0".repeat(64) });
  await assert.rejects(
    () => loadExactCanaryAuthorization(wrongResume.file, wrongResume.digest),
    /resume.*hash/i,
  );
});

test("exact canary admission is impossible to broaden and ordinary readiness remains unchanged", async () => {
  const item = await authorization();
  const loaded = await loadExactCanaryAuthorization(item.file, item.digest);
  const capability = exactCanaryAdmission(loaded);
  assert.equal(greenhouseAdapter.readiness.tier, "browser-exercised");
  assert.equal(
    capability.permits({
      manifestDigest: item.digest,
      adapterId: "greenhouse",
      company: item.value.employer,
      title: item.value.title,
      requisition: item.value.requisition,
      wrapperCanonicalUrl: item.value.wrapperCanonicalUrl,
      providerUrl: item.value.providerUrl,
      providerJobId: item.value.providerJobId,
      profileId: item.value.profileId,
      profileVersion: item.value.profileVersion,
      resumeSha256: item.value.resumeSha256,
      backend: item.value.backend,
    }),
    true,
  );
  for (const drift of [
    { company: "Other" },
    { title: "Other" },
    { requisition: "Other" },
    { wrapperCanonicalUrl: "https://other.example.test/job" },
    { providerUrl: "https://job-boards.greenhouse.io/example/jobs/999" },
    { providerJobId: "999" },
    { profileId: "other" },
    { profileVersion: 2 },
    { resumeSha256: "0".repeat(64) },
    { backend: "camofox" },
    { manifestDigest: "0".repeat(64) },
  ])
    assert.equal(
      capability.permits({
        manifestDigest: item.digest,
        adapterId: "greenhouse",
        company: item.value.employer,
        title: item.value.title,
        requisition: item.value.requisition,
        wrapperCanonicalUrl: item.value.wrapperCanonicalUrl,
        providerUrl: item.value.providerUrl,
        providerJobId: item.value.providerJobId,
        profileId: item.value.profileId,
        profileVersion: item.value.profileVersion,
        resumeSha256: item.value.resumeSha256,
        backend: item.value.backend,
        ...drift,
      }),
      false,
    );
});

test("Greenhouse keeps wrapper and provider identities separate for a branded wrapper", async () => {
  const expected = {
    company: "MongoDB",
    title: "Director, Synthetic Infrastructure",
    requisition: "4273642012",
    canonicalUrl: "https://www.mongodb.com/careers/jobs/4273642012",
    wrapperCanonicalUrl: "https://www.mongodb.com/careers/jobs/4273642012",
    providerUrl: "https://job-boards.greenhouse.io/mongodb/jobs/8431398",
    providerJobId: "8431398",
  };
  const observation = {
    finalUrl: expected.providerUrl,
    company: expected.company,
    title: expected.title,
    requisition: expected.requisition,
    providerJobId: expected.providerJobId,
    active: true,
    formPresent: true,
    applyControlPresent: true,
    surfaceKind: "branded-wrapper" as const,
  };
  assert.equal(
    (await greenhouseAdapter.verifyTarget(observation, expected)).status,
    "verified",
  );
  for (const changed of [
    { providerJobId: "999" },
    { finalUrl: "https://job-boards.greenhouse.io/mongodb/jobs/999" },
    { finalUrl: "https://evil.example.test/jobs/8431398" },
    { requisition: "other" },
  ])
    assert.notEqual(
      (
        await greenhouseAdapter.verifyTarget(
          { ...observation, ...changed },
          expected,
        )
      ).status,
      "verified",
    );
});

test("Greenhouse receipt candidate requires employer confirmation plus no form and no submit", async () => {
  const baseConfirmation = {
    url: "https://job-boards.greenhouse.io/example/jobs/8431398/confirmation",
    formPresent: false,
    submitControlPresent: false,
  };

  for (const signal of [
    "Thank you for applying to Synthetic Data Systems",
    "Application was submitted to Synthetic Data Systems",
    "Application received by Synthetic Data Systems",
  ]) {
    const confirmation = { ...baseConfirmation, textSignals: [signal] };
    assert.equal(
      (
        await greenhouseAdapter.classifySubmission({
          ...confirmation,
          submitClicked: true,
          submitActionObserved: true,
          responseStatus: 200,
        })
      ).kind,
      "receipt-candidate",
      signal,
    );
    assert.ok(await greenhouseAdapter.observeReceipt(confirmation), signal);
  }

  const takingTheTimeConfirmation = {
    ...baseConfirmation,
    textSignals: [
      "Thanks for taking the time to apply to Synthetic Example Labs",
    ],
  };
  for (const changed of [
    { textSignals: ["Welcome"] },
    { formPresent: true },
    { submitControlPresent: true },
  ]) {
    const observed = { ...takingTheTimeConfirmation, ...changed };
    assert.equal(
      (
        await greenhouseAdapter.classifySubmission({
          ...observed,
          submitClicked: true,
          submitActionObserved: true,
          responseStatus: 200,
        })
      ).kind,
      "uncertain",
    );
    assert.equal(await greenhouseAdapter.observeReceipt(observed), undefined);
  }
});

test("Greenhouse recognizes taking-the-time confirmation copy", async () => {
  const confirmation = {
    url: "https://job-boards.greenhouse.io/example/jobs/8431398/confirmation",
    textSignals: [
      "Thanks for taking the time to apply to Synthetic Example Labs",
    ],
    formPresent: false,
    submitControlPresent: false,
  };

  assert.equal(
    (
      await greenhouseAdapter.classifySubmission({
        ...confirmation,
        submitClicked: true,
        submitActionObserved: true,
        responseStatus: 200,
      })
    ).kind,
    "receipt-candidate",
  );
  assert.ok(await greenhouseAdapter.observeReceipt(confirmation));
});

test("exact canary preserves policy eligibility instead of manufacturing an eligible evaluation", async () => {
  const item = await authorization();
  const loaded = await loadExactCanaryAuthorization(item.file, item.digest);
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-stage10-policy-"));
  const profiles = new ProfileStore(home);
  profiles.create("synthetic", "Synthetic Engineer");
  for (const [id, field, value] of [
    ["name", "identity.name", "Synthetic Candidate"],
    ["email", "identity.email", "candidate@example.test"],
    ["work", "legal.work_authorized", true],
    ["sponsor", "legal.requires_sponsorship", false],
  ] as const)
    profiles.addFact("synthetic", {
      id,
      field,
      value,
      authority: "verified",
      provenance: "synthetic:test",
      ownership: { profile: "synthetic" },
    });
  profiles.activate("synthetic");
  const active = profiles.show("synthetic");
  const store = new Store(path.join(home, "jobscan.db"));
  await writeFile(
    path.join(home, "candidate.yaml"),
    YAML.stringify({
      version: 1,
      identity: {
        name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      workAuthorization: { countries: [], requiresSponsorship: false },
      locations: { countries: [], remote: true, relocation: false },
      approvedAnswers: {},
    }),
    { mode: 0o600 },
  );
  const job = {
    id: `greenhouse:exact-canary:${loaded.authorization.providerJobId}`,
    provider: "greenhouse",
    sourceKey: "exact-canary",
    title: loaded.authorization.title,
    company: loaded.authorization.employer,
    canonicalUrl: loaded.authorization.wrapperCanonicalUrl,
    requisition: loaded.authorization.requisition,
    description: "Synthetic exact-target fixture.",
    locations: [],
    active: true,
  };
  await new ResumeStore(home, profiles).tailorStoredJob("synthetic", job);
  profiles.close();

  const config = configSchema.parse({
    version: 2,
    activeProfile: "synthetic",
    ai: { provider: "unconfigured", model: "" },
    browser: { backend: "playwright", headless: true },
    maxApplicationsPerDay: 1,
    criteria: {
      includeTitles: ["does-not-match"],
      excludeTitles: [],
      countries: [],
      remote: true,
      relocation: false,
      currency: "USD",
      postedWithinDays: 30,
      excludedCompanies: [],
      requiredKeywords: [],
      excludedKeywords: [],
      requireWorkAuthorizationMatch: true,
    },

    application: {
      enabled: true,
      mode: "autonomous",
      maxApplicationsPerDay: 1,
      maxConcurrent: 1,
      allowedAdapters: ["greenhouse"],
      receiptRequired: true,
      captcha: {
        mode: "autonomous",
        maxAttempts: 3,
        onFailure: "automation_blocked",
      },
      unknownRequiredAnswer: { action: "blocked_missing_fact" },
      authentication: { action: "automation_blocked" },
      legalControl: { action: "blocked_missing_fact" },
      resumeSource: "./resume.md",
      candidateProfile: "./candidate.yaml",
    },
    integrations: { hermes: { enabled: false } },
    sources: [],
  });
  await assert.rejects(
    () =>
      submitExactCanary({
        home,
        config,
        store,
        loaded: {
          ...loaded,
          authorization: {
            ...loaded.authorization,
            profileId: active.id,
            profileSlug: "synthetic",
            profileVersion: active.version,
          },
        },
      }),
    /eligible/i,
  );
  assert.equal(store.listApplications().length, 0);
  store.close();
});
