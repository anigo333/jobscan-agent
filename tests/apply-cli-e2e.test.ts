import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import * as YAML from "yaml";
import { Store } from "../src/store.js";
import { ProfileStore } from "../src/onboarding/profiles.js";
import { ResumeStore } from "../src/resume/artifacts.js";
import type { BrowserBackend } from "../src/browser/backends.js";
import type { BrowserTransport } from "../src/browser/runtime.js";
import type { AtsAdapter } from "../src/application/adapters/types.js";
import { inventoriedAdapters } from "../src/application/adapters/inventoried.js";
import {
  validateAuthoritativeReceipt,
  type ReceiptArtifact,
} from "../src/application/receipts.js";
import {
  assembleStandaloneAuthority,
  detectionFromPage,
  executeApplicationQueue,
  inspectApplicationQueue,
  parseApplicationLimit,
  targetFromPage,
} from "../src/application/runtime-factory.js";
import { loadConfig } from "../src/config.js";
import {
  criteriaVersion,
  frozenEvaluationIdentityMatches,
  jobContentHash,
} from "../src/scanner.js";

const run = (root: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );

async function initialized(name: string) {
  const root = await mkdtemp(path.join(tmpdir(), name));
  assert.equal(run(root, "init").status, 0);
  return root;
}

async function processEntryFixture(
  name: string,
  queueShape: readonly (
    | "eligible"
    | "unsupported"
    | Readonly<{ provider: string; tailor?: boolean }>
  )[] = ["eligible"],
) {
  const root = await initialized(name);
  const configPath = path.join(root, "config.yaml");
  const rawConfig = YAML.parse(await readFile(configPath, "utf8"));
  rawConfig.activeProfile = "synthetic";
  rawConfig.application.enabled = true;
  rawConfig.application.allowedAdapters = ["synthetic-ready"];
  await writeFile(configPath, YAML.stringify(rawConfig));

  const profiles = new ProfileStore(root);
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

  const store = new Store(path.join(root, "jobscan.db"));
  const profile = profiles.show("synthetic");
  const jobIds: string[] = [];
  for (const [index, kind] of queueShape.entries()) {
    const jobId = `synthetic:cli:${index + 1}`;
    const provider =
      kind === "eligible"
        ? "synthetic-ready"
        : kind === "unsupported"
          ? "unsupported"
          : kind.provider;
    const job = {
      id: jobId,
      provider,
      sourceKey: "synthetic",
      title: "Synthetic Engineer",
      company: "Synthetic Corp",
      canonicalUrl: `https://ats.example.test/jobs/${jobId}`,
      requisition: "SYN-CLI-1",
      description: "Synthetic fixture only.",
      locations: [],
    };
    store.upsertJob(job);
    const evaluation = store.recordEvaluation({
      job,
      profileId: profile.id,
      profileVersion: profile.version,
      criteriaVersion: criteriaVersion(rawConfig.criteria),
      jobContentHash: jobContentHash(job),
      decision: "eligible",
      reasons: [],
    });
    store.queueEvaluation(evaluation.id);
    if (kind === "eligible" || (typeof kind === "object" && kind.tailor))
      await new ResumeStore(root, profiles).tailorStoredJob(
        "synthetic",
        store.getJob(jobId)!,
      );
    jobIds.push(jobId);
  }
  store.close();
  profiles.close();
  return { root, jobId: jobIds[0]!, jobIds };
}

function spawnProcessEntry(
  root: string,
  scenario: "uncertain" | "timeout" | "sigterm" | "unsupported-backend",
  limit = 1,
  runtimeAdapterId?: string,
) {
  const eventsPath = path.join(root, "runtime-events.log");
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      root,
      "apply",
      "--profile",
      "synthetic",
      "--mode",
      "autonomous",
      "--limit",
      String(limit),
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "test",
        JOBSCAN_TEST_RUNTIME_MODULE: path.resolve(
          "tests/fixtures/process-entry-runtime.ts",
        ),
        JOBSCAN_TEST_RUNTIME_SCENARIO: scenario,
        JOBSCAN_TEST_RUNTIME_EVENTS: eventsPath,
        ...(runtimeAdapterId
          ? { JOBSCAN_TEST_RUNTIME_ADAPTER_ID: runtimeAdapterId }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (value: string) => (stdout += value));
  child.stderr.on("data", (value: string) => (stderr += value));
  return {
    child,
    eventsPath,
    completed: new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve) =>
      child.once("close", (code) => resolve({ code, stdout, stderr })),
    ),
  };
}

function reconcileProcessEntry(
  root: string,
  applicationId: number,
  reconciliation: "not-submitted" | "unresolved" | "failure" = "not-submitted",
  eventsPath?: string,
) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      root,
      "applications",
      "reconcile",
      String(applicationId),
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "test",
        JOBSCAN_TEST_RUNTIME_MODULE: path.resolve(
          "tests/fixtures/process-entry-runtime.ts",
        ),
        JOBSCAN_TEST_RUNTIME_SCENARIO: "uncertain",
        JOBSCAN_TEST_RECONCILIATION: reconciliation,
        ...(eventsPath
          ? {
              JOBSCAN_TEST_RUNTIME_EVENTS: eventsPath,
              JOBSCAN_TEST_RECORD_RECONCILIATION_ATTEMPT: "1",
            }
          : {}),
      },
    },
  );
}

function queue(
  store: Store,
  id: string,
  provider = "greenhouse",
  criteriaVersion = "criteria-v1",
) {
  const job = {
    id,
    provider,
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: `https://${provider}.example.test/jobs/${id.replaceAll(":", "-")}`,
    requisition: id,
    description: "Synthetic fixture only.",
    locations: [],
  };
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion,
    jobContentHash: jobContentHash(job),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
}

async function persistSyntheticReceipt(
  store: Store,
  root: string,
  job: NonNullable<ReturnType<Store["getJob"]>>,
) {
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-receipt-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: jobContentHash(job),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "synthetic-receipt-worker",
    leaseSeconds: 300,
    applicantId: "synthetic-receipt-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
  })!;
  const directory = path.join(root, "applications", job.id, claim.attemptId);
  const artifact = async (
    name: string,
    value: string,
  ): Promise<ReceiptArtifact> => {
    const file = path.join(directory, name);
    const bytes = Buffer.from(value);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { mode: 0o600 });
    const info = await lstat(file, { bigint: true });
    return {
      path: file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      device: info.dev,
      inode: info.ino,
      createdNanoseconds: info.birthtimeNs,
      modifiedNanoseconds: info.mtimeNs,
      changedNanoseconds: info.ctimeNs,
    };
  };
  const reviewDigest = "d".repeat(64);
  const artifacts = {
    screenshot: await artifact("screenshots/post-submit.png", "post submit"),
    review: await artifact(
      "pre-submit-review.json",
      `${JSON.stringify({ reviewDigest })}\n`,
    ),
    audit: await artifact("audit.json", "attempt audit"),
    resume: await artifact("resume.pdf", "attempt resume"),
  };
  store
    .raw()
    .prepare(
      "UPDATE application_attempts SET resume_hash=?,audit_hash=? WHERE attempt_id=?",
    )
    .run(artifacts.resume.sha256, artifacts.audit.sha256, claim.attemptId);
  const target = {
    company: job.company,
    title: job.title,
    requisition: job.requisition ?? "",
    canonicalUrl: job.canonicalUrl,
  };
  const authority = { attemptId: claim.attemptId, leaseId: claim.leaseId! };
  const strict = await validateAuthoritativeReceipt({
    expected: target,
    authority,
    observeAuthority: async () => authority,
    submission: {
      authority,
      reviewDigest,
      submitActionId: "synthetic-submit-action",
      submittedAt: "2026-12-19T14:00:00.000Z",
      initialUrl: job.canonicalUrl,
      finalUrl: `${job.canonicalUrl}/confirmation`,
      formPresent: false,
      submitControlPresent: false,
      validationErrors: [],
      challengeKind: "none",
      diagnostics: [],
    },
    receipt: {
      surface: "dedicated",
      confirmationText: `Application received by ${job.company}`,
      receiptUrl: `${job.canonicalUrl}/confirmation`,
      company: target.company,
      role: target.title,
      requisition: target.requisition,
      canonicalUrl: target.canonicalUrl,
    },
    artifacts,
    artifactBinding: {
      privateRoot: root,
      jobId: job.id,
      attemptId: claim.attemptId,
      reviewDigest,
      auditHash: artifacts.audit.sha256,
      resumeHash: artifacts.resume.sha256,
    },
  });
  assert.equal(strict.status, "validated");
  if (strict.status !== "validated")
    throw new Error("synthetic receipt rejected");
  store.recordValidatedReceipt({
    ...claim,
    receipt: strict.receipt,
    receiptHash: strict.receipt.receiptHash,
  });
  return strict.receipt.receiptHash;
}

test("apply dry-run is observational from process entry and creates no files or WAL sidecars", async () => {
  const root = await initialized("jobscan-stage7-dry-");
  const dbPath = path.join(root, "jobscan.db");
  const store = new Store(dbPath);
  queue(store, "synthetic:dry:1");
  store.close();
  const beforeFiles = (await readdir(root)).sort();
  const beforeDb = await readFile(dbPath);
  const beforeStat = await stat(dbPath);

  const result = run(root, "apply", "--profile", "synthetic", "--dry-run");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).dryRun, true);
  assert.deepEqual((await readdir(root)).sort(), beforeFiles);
  assert.deepEqual(await readFile(dbPath), beforeDb);
  assert.equal((await stat(dbPath)).mtimeMs, beforeStat.mtimeMs);
  assert.equal(
    beforeFiles.some((file) => /-wal|-shm/.test(file)),
    false,
  );
});

test("disabled autonomous apply blocks before queue mutation", async () => {
  const root = await initialized("jobscan-stage7-disabled-");
  const dbPath = path.join(root, "jobscan.db");
  const store = new Store(dbPath);
  queue(store, "synthetic:disabled:1");
  const before = store.durableSnapshot();
  store.close();

  const result = run(
    root,
    "apply",
    "--profile",
    "synthetic",
    "--mode",
    "autonomous",
    "--limit",
    "1",
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /applications are disabled/i);
  const after = new Store(dbPath);
  assert.deepEqual(after.durableSnapshot(), before);
  after.close();
});

test("inactive autonomous process gate does not recover an expired applying attempt", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-inactive-recovery-",
  );
  const dbPath = path.join(root, "jobscan.db");
  const store = new Store(dbPath);
  const application = store.listApplications()[0]!;
  const claim = store.claimAttempt({
    worker: "synthetic-expired-worker",
    leaseSeconds: 1,
    applicantId: application.profileId,
    workflow: "synthetic-ready",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    applicationId: application.id,
    now: new Date("2020-01-01T00:00:00.000Z"),
  });
  assert.ok(claim);
  const before = store.durableSnapshot();
  store.close();
  const profiles = new ProfileStore(root);
  profiles.archive("synthetic");
  profiles.close();
  const arranged = new Store(dbPath);
  const beforeRejectedInvocation = arranged.durableSnapshot();
  arranged.close();

  const result = await spawnProcessEntry(root, "uncertain").completed;

  assert.equal(result.code, 1);
  assert.match(result.stderr, /profile is not active/i);
  const after = new Store(dbPath);
  assert.notDeepEqual(beforeRejectedInvocation, before);
  assert.deepEqual(after.durableSnapshot(), beforeRejectedInvocation);
  assert.equal(after.listApplications()[0]?.status, "applying");
  assert.equal(after.listAttempts()[0]?.status, "applying");
  after.close();
});

test("active autonomous profile without apply authority blocks before runtime or attempt mutation", async () => {
  const root = await initialized("jobscan-stage7-not-apply-ready-");
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.activeProfile = "synthetic";
  config.application.enabled = true;
  config.application.allowedAdapters = ["synthetic-ready"];
  await writeFile(configPath, YAML.stringify(config));

  const profiles = new ProfileStore(root);
  profiles.create("synthetic", "Synthetic Engineer");
  profiles.addFact("synthetic", {
    id: "name",
    field: "identity.name",
    value: "Synthetic Candidate",
    authority: "verified",
    provenance: "synthetic:test",
    ownership: { profile: "synthetic" },
  });
  profiles.activate("synthetic");
  assert.equal(profiles.show("synthetic").status, "active");
  assert.equal(profiles.readiness("synthetic", "apply", true).ready, false);

  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:not-apply-ready:1");
  const before = store.durableSnapshot();
  store.close();
  profiles.close();

  const invocation = spawnProcessEntry(root, "uncertain");
  const result = await invocation.completed;

  assert.equal(result.code, 1);
  assert.match(result.stderr, /profile is not ready/i);
  await assert.rejects(() => stat(invocation.eventsPath), /ENOENT/);
  const after = new Store(path.join(root, "jobscan.db"));
  assert.deepEqual(after.durableSnapshot(), before);
  assert.equal(after.listAttempts().length, 0);
  after.close();
});

test("authorized autonomous process recovers an expired attempt before executing queued work", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-authorized-recovery-",
    ["eligible", "eligible"],
  );
  const dbPath = path.join(root, "jobscan.db");
  const store = new Store(dbPath);
  const [expired] = store.listApplications();
  const claim = store.claimAttempt({
    worker: "synthetic-expired-worker",
    leaseSeconds: 1,
    applicantId: expired!.profileId,
    workflow: "synthetic-ready",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    applicationId: expired!.id,
    now: new Date("2020-01-01T00:00:00.000Z"),
  });
  assert.ok(claim);
  store.close();

  const result = await spawnProcessEntry(root, "uncertain").completed;

  assert.equal(result.code, 0, result.stderr);
  const after = new Store(dbPath);
  assert.deepEqual(
    after.listApplications().map(({ status }) => status),
    ["submission_uncertain", "submission_uncertain"],
  );
  assert.equal(
    after
      .events(expired!.jobId)
      .filter(({ type }) => String(type).includes("submission_uncertain"))
      .length,
    1,
  );
  after.close();
});

test("application queue inspection enforces profile binding, allowlist, readiness, active jobs, quota, concurrency, and limit without mutation", async () => {
  const root = await initialized("jobscan-stage7-inspect-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:unsupported:1", "unsupported");
  queue(store, "synthetic:greenhouse:2", "greenhouse");
  queue(store, "synthetic:greenhouse:3", "greenhouse");
  const before = store.durableSnapshot();

  const results = inspectApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: inventoriedAdapters,
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    now: new Date("2026-12-19T12:00:00.000Z"),
  });

  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map((item) => item.status),
    ["blocked_unsupported_adapter", "blocked_adapter_not_ready"],
  );
  assert.match(results[1]!.reason, /live canary|production-ready/i);
  assert.deepEqual(store.durableSnapshot(), before);
  store.close();
});

test("application queue inspection continues after a blocked item and exact limit is validated", async () => {
  const root = await initialized("jobscan-stage7-limit-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:unsupported:1", "unsupported");
  queue(store, "synthetic:greenhouse:2", "greenhouse");
  const results = inspectApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: inventoriedAdapters,
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    now: new Date("2026-12-19T12:00:00.000Z"),
  });
  assert.equal(results.length, 2);
  assert.equal(parseApplicationLimit("2"), 2);
  assert.throws(() => parseApplicationLimit("0"), /positive integer/);
  assert.throws(() => parseApplicationLimit("2.5"), /positive integer/);
  store.close();
});

test("runtime target and adapter authority comes only from browser observations", () => {
  const page = {
    url: "https://boards.greenhouse.io/observed/jobs/42",
    title: "Observed role",
    redactedText: "[REDACTED]",
    formPresent: true,
    submitControlPresent: true,
    validationErrors: [],
    network: [],
    screenshots: [],
    uploadedFiles: [],
    frameUrls: ["https://job-boards.greenhouse.io/embed/42"],
    providerMarkers: ["form#application", "meta:greenhouse"],
    target: {
      company: "Observed Corp",
      title: "Observed role",
      requisition: "OBS-42",
      active: false,
      surfaceKind: "embedded" as const,
    },
  };
  assert.deepEqual(detectionFromPage(page), {
    url: page.url,
    dom: {
      frameUrls: page.frameUrls,
      markers: page.providerMarkers,
    },
  });
  assert.deepEqual(targetFromPage(page), {
    finalUrl: page.url,
    ...page.target,
    formPresent: true,
    applyControlPresent: true,
  });
});

test("autonomous queue execution continues after blocked items and executes exactly the eligible limit", async () => {
  const root = await initialized("jobscan-stage7-execute-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:unsupported:1", "unsupported");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  queue(store, "synthetic:ready:3", "synthetic-ready");
  queue(store, "synthetic:ready:4", "synthetic-ready");
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const executed: string[] = [];

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    execute: async (item) => {
      executed.push(item.jobId);
      return "failed_terminal";
    },
  });

  assert.deepEqual(executed, ["synthetic:ready:2", "synthetic:ready:3"]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["blocked_unsupported_adapter", "failed_terminal", "failed_terminal"],
  );
  assert.equal(
    results.some(({ jobId }) => jobId === "synthetic:ready:4"),
    false,
  );
  store.close();
});

test("autonomous queue execution contains per-item setup failures and continues", async () => {
  const root = await initialized("jobscan-stage7-continue-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:ready:1", "synthetic-ready");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  let calls = 0;
  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    execute: async () => {
      calls += 1;
      if (calls === 1) throw new Error("private setup detail");
      return "failed_terminal";
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["failed_terminal", "failed_terminal"],
  );
  assert.doesNotMatch(JSON.stringify(results), /private setup detail/);
  store.close();
});

test("autonomous queue execution rechecks eligibility immediately before each engine call", async () => {
  const root = await initialized("jobscan-stage7-recheck-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:ready:1", "synthetic-ready");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  queue(store, "synthetic:ready:3", "synthetic-ready");
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const executed: string[] = [];

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    execute: async (item) => {
      executed.push(item.jobId);
      if (executed.length === 1) {
        store.raw().exec("DROP TRIGGER evaluations_no_update");
        store
          .raw()
          .prepare(
            "UPDATE evaluations SET decision='rejected' WHERE job_id='synthetic:ready:2'",
          )
          .run();
      }
      return "failed_terminal";
    },
  });

  assert.deepEqual(executed, ["synthetic:ready:1", "synthetic:ready:3"]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["failed_terminal", "blocked_ineligible_evaluation", "failed_terminal"],
  );
  store.close();
});

test("an engine-boundary refusal does not consume the exact execution limit", async () => {
  const root = await initialized("jobscan-stage7-refusal-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:ready:1", "synthetic-ready");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  queue(store, "synthetic:ready:3", "synthetic-ready");
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const invoked: string[] = [];

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    execute: async (item) => {
      invoked.push(item.jobId);
      return invoked.length === 1 ? undefined : "failed_terminal";
    },
  });

  assert.deepEqual(invoked, [
    "synthetic:ready:1",
    "synthetic:ready:2",
    "synthetic:ready:3",
  ]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["skipped", "failed_terminal", "failed_terminal"],
  );
  store.close();
});

test("queue execution scans bounded queued pages, rechecks immediately, and preserves the exact eligible limit", async () => {
  const root = await initialized("jobscan-stage7-bounded-queue-");
  const store = new Store(path.join(root, "jobscan.db"));
  for (let index = 0; index < 150; index += 1)
    queue(store, `synthetic:historical:${index}`, "unsupported");
  store
    .raw()
    .prepare(
      "DELETE FROM applications WHERE job_id LIKE 'synthetic:historical:%'",
    )
    .run();
  for (let index = 0; index < 70; index += 1)
    queue(store, `synthetic:blocked:${index}`, "unsupported");
  queue(store, "synthetic:ready:atomic-refusal", "synthetic-ready");
  queue(store, "synthetic:ready:eligibility-drift", "synthetic-ready");
  queue(store, "synthetic:ready:executed", "synthetic-ready");

  const originalRaw = store.raw.bind(store);
  const pageSizes: number[] = [];
  const database = originalRaw();
  const tracedDatabase = new Proxy(database, {
    get(target, property, receiver) {
      if (property !== "prepare")
        return Reflect.get(target, property, receiver);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("a.status='queued'")) return statement;
        return new Proxy(statement, {
          get(statementTarget, statementProperty, statementReceiver) {
            if (statementProperty !== "all")
              return Reflect.get(
                statementTarget,
                statementProperty,
                statementReceiver,
              );
            return (...parameters: unknown[]) => {
              const limit = parameters.at(-1);
              if (typeof limit === "number") pageSizes.push(limit);
              return statementTarget.all(...parameters);
            };
          },
        });
      };
    },
  });
  Object.defineProperty(store, "raw", { value: () => tracedDatabase });
  Object.defineProperty(store, "listApplications", {
    value: () => {
      throw new Error("queue execution must not scan the application history");
    },
  });

  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const invoked: string[] = [];
  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async (item) => {
      invoked.push(item.jobId);
      if (item.jobId === "synthetic:ready:atomic-refusal") {
        originalRaw().exec("DROP TRIGGER evaluations_no_update");
        originalRaw()
          .prepare(
            "UPDATE evaluations SET decision='rejected' WHERE job_id='synthetic:ready:eligibility-drift'",
          )
          .run();
        return undefined;
      }
      return "failed_terminal";
    },
  });

  assert.deepEqual(invoked, [
    "synthetic:ready:atomic-refusal",
    "synthetic:ready:executed",
  ]);
  assert.deepEqual(
    results.slice(-3).map(({ status }) => status),
    ["skipped", "blocked_ineligible_evaluation", "failed_terminal"],
  );
  assert.equal(results.length, 73);
  assert.ok(pageSizes.length >= 3);
  assert.ok(
    pageSizes.every((size) => size <= 32),
    pageSizes.join(","),
  );
  store.close();
});

test("queue execution refuses stale frozen job and criteria identities without consuming the exact eligible limit", async () => {
  const root = await initialized("jobscan-stage7-frozen-identity-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:stale-job", "synthetic-ready", "criteria-v2");
  store.upsertJob({
    ...store.getJob("synthetic:stale-job")!,
    description: "Materially changed after the eligible evaluation was frozen.",
  });
  queue(store, "synthetic:stale-criteria", "synthetic-ready", "criteria-v1");
  queue(store, "synthetic:current", "synthetic-ready", "criteria-v2");
  for (const [applicationId, jobId] of [
    [store.listApplications()[0]!.id, "synthetic:stale-job"],
    [store.listApplications()[1]!.id, "synthetic:stale-criteria"],
  ] as const)
    assert.equal(
      store.claimAttempt({
        worker: "synthetic-atomic-worker",
        leaseSeconds: 300,
        applicantId: "synthetic-profile",
        workflow: "synthetic-ready",
        resumeHash: "a".repeat(64),
        auditHash: "b".repeat(64),
        applicationId,
        expectedIdentity: {
          profileId: "synthetic-profile",
          profileVersion: 1,
          criteriaVersion: "criteria-v2",
          jobContentHash: jobContentHash(store.getJob(jobId)!),
        },
      }),
      undefined,
    );
  assert.deepEqual(store.listAttempts(), []);
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const invoked: string[] = [];

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v2",
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async (item) => {
      invoked.push(item.jobId);
      const claim = store.claimAttempt({
        worker: "synthetic-worker",
        leaseSeconds: 300,
        applicantId: "synthetic-profile",
        workflow: "synthetic-ready",
        resumeHash: "a".repeat(64),
        auditHash: "b".repeat(64),
        applicationId: item.applicationId,
      });
      assert.ok(claim);
      store.finishAttempt(claim.applicationId, "failed_terminal", {
        worker: claim.worker,
        attemptId: claim.attemptId,
        reason: "synthetic terminal result",
      });
      return "failed_terminal";
    },
  });

  assert.deepEqual(invoked, ["synthetic:current"]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["blocked_job_content_drift", "blocked_criteria_drift", "failed_terminal"],
  );
  assert.equal(store.listAttempts().length, 1);
  assert.equal(store.listAttempts()[0]?.jobId, "synthetic:current");
  assert.deepEqual(
    store.listApplications().map(({ status }) => status),
    ["queued", "queued", "failed_terminal"],
  );
  store.close();
});

test("atomic claim rejects every expected identity mutation before backend execution", async (t) => {
  const exactIdentity = {
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v2",
    jobContentHash: "",
  };
  const cases = [
    ["profileId", "other-profile"],
    ["profileVersion", 2],
    ["criteriaVersion", "criteria-v1"],
    ["jobContentHash", "f".repeat(64)],
  ] as const;

  for (const [field, value] of cases)
    await t.test(`refuses mismatched ${field}`, async () => {
      const root = await mkdtemp(
        path.join(tmpdir(), "jobscan-atomic-identity-"),
      );
      const store = new Store(path.join(root, "jobscan.db"));
      const jobId = `synthetic:atomic:${field}`;
      queue(store, jobId, "synthetic-ready", exactIdentity.criteriaVersion);
      const application = store.listApplications()[0]!;
      const expectedIdentity = {
        ...exactIdentity,
        jobContentHash: jobContentHash(store.getJob(jobId)!),
        [field]: value,
      };
      let backendExecutions = 0;
      const claim = store.claimAttempt({
        worker: "synthetic-atomic-worker",
        leaseSeconds: 300,
        applicantId: "synthetic-profile",
        workflow: "synthetic-ready",
        resumeHash: "a".repeat(64),
        auditHash: "b".repeat(64),
        applicationId: application.id,
        expectedIdentity,
      });
      if (claim) backendExecutions += 1;

      assert.equal(claim, undefined);
      assert.equal(backendExecutions, 0);
      assert.deepEqual(store.listAttempts(), []);
      assert.equal(store.listApplications()[0]?.status, "queued");
      store.close();
    });

  await t.test("claims an exact identity", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jobscan-atomic-identity-"));
    const store = new Store(path.join(root, "jobscan.db"));
    const jobId = "synthetic:atomic:exact";
    queue(store, jobId, "synthetic-ready", exactIdentity.criteriaVersion);
    const application = store.listApplications()[0]!;
    let backendExecutions = 0;
    const claim = store.claimAttempt({
      worker: "synthetic-atomic-worker",
      leaseSeconds: 300,
      applicantId: "synthetic-profile",
      workflow: "synthetic-ready",
      resumeHash: "a".repeat(64),
      auditHash: "b".repeat(64),
      applicationId: application.id,
      expectedIdentity: {
        ...exactIdentity,
        jobContentHash: jobContentHash(store.getJob(jobId)!),
      },
    });
    if (claim) backendExecutions += 1;

    assert.ok(claim);
    assert.equal(backendExecutions, 1);
    assert.equal(store.listAttempts().length, 1);
    assert.equal(store.listApplications()[0]?.status, "applying");
    store.close();
  });
});

test("frozen evaluation identity rejects every single-field mutation", () => {
  const current = {
    profileId: "synthetic-profile",
    profileVersion: 2,
    criteriaVersion: "criteria-v2",
    jobContentHash: "a".repeat(64),
  };
  assert.equal(frozenEvaluationIdentityMatches(current, current), true);
  for (const queued of [
    { ...current, profileId: "other-profile" },
    { ...current, profileVersion: 1 },
    { ...current, criteriaVersion: "criteria-v1" },
    { ...current, jobContentHash: "b".repeat(64) },
  ])
    assert.equal(frozenEvaluationIdentityMatches(queued, current), false);
});

test("queue termination before execution starts no attempts and leaves all work queued", async () => {
  const root = await initialized("jobscan-stage7-terminated-before-queue-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:ready:1", "synthetic-ready");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  const shutdown = new AbortController();
  shutdown.abort(new Error("SIGTERM"));
  let executions = 0;
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    terminationSignal: shutdown.signal,
    execute: async () => {
      executions += 1;
      return "failed_terminal";
    },
  });

  assert.deepEqual(results, []);
  assert.equal(executions, 0);
  assert.deepEqual(store.listAttempts(), []);
  assert.deepEqual(
    store.listApplications().map(({ status }) => status),
    ["queued", "queued"],
  );
  store.close();
});

test("queue termination during an attempt stops before the next queued application", async () => {
  const root = await initialized("jobscan-stage7-terminated-during-queue-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:ready:1", "synthetic-ready");
  queue(store, "synthetic:ready:2", "synthetic-ready");
  const shutdown = new AbortController();
  const invoked: string[] = [];
  const ready = {
    ...inventoriedAdapters[0]!,
    id: "synthetic-ready",
    readiness: {
      ...inventoriedAdapters[0]!.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [ready],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 2,
    terminationSignal: shutdown.signal,
    execute: async (item) => {
      invoked.push(item.jobId);
      shutdown.abort(new Error("SIGTERM"));
      return "submission_uncertain";
    },
  });

  assert.deepEqual(invoked, ["synthetic:ready:1"]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["submission_uncertain"],
  );
  assert.equal(store.listApplications()[1]?.status, "queued");
  assert.equal(
    results.some(
      ({ status }) => status === "submitted" || status === "failed_retryable",
    ),
    false,
  );
  store.close();
});

test("queue admission independently enforces allowlist, active-job recheck, daily quota, and concurrency", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const readyGreenhouse = {
    ...greenhouse,
    id: "synthetic-ready",
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
    },
  };
  const options = {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["synthetic-ready"],
    adapters: [readyGreenhouse],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    now: new Date("2026-12-19T12:00:00.000Z"),
  };

  for (const [name, arrange, expected] of [
    [
      "allowlist",
      (store: Store) => ({
        store,
        options: { ...options, allowedAdapters: [] },
      }),
      "blocked_adapter_not_allowed",
    ],
    [
      "active",
      (store: Store) => {
        store.raw().prepare("UPDATE jobs SET active=0").run();
        return { store, options };
      },
      "blocked_inactive_job",
    ],
    [
      "quota",
      (store: Store) => {
        Object.defineProperty(store, "countSubmittedOn", { value: () => 5 });
        return { store, options };
      },
      "blocked_daily_quota",
    ],
    [
      "concurrency",
      (store: Store) => {
        queue(store, "synthetic:concurrent:0", "synthetic-ready");
        store.claimAttempt({
          worker: "synthetic-worker",
          leaseSeconds: 300,
          applicantId: "synthetic-applicant",
          workflow: "synthetic-ready",
          resumeHash: "a".repeat(64),
          auditHash: "b".repeat(64),
        });
        return { store, options };
      },
      "blocked_max_concurrency",
    ],
  ] as const) {
    const root = await initialized(`jobscan-stage7-${name}-`);
    const store = new Store(path.join(root, "jobscan.db"));
    queue(store, `synthetic:${name}:1`, "synthetic-ready");
    const arranged = arrange(store);
    const result = inspectApplicationQueue(arranged.store, arranged.options);
    assert.equal(result[0]?.status, expected, name);
    store.close();
  }
});

test("queue admission rejects immutable profile drift before execution", async () => {
  const root = await initialized("jobscan-stage7-profile-drift-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:profile-drift:1");
  const result = inspectApplicationQueue(store, {
    profileId: "different-profile",
    profileVersion: 2,
    allowedAdapters: ["greenhouse"],
    adapters: inventoriedAdapters,
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
  });
  assert.equal(result[0]?.status, "blocked_profile_mismatch");
  store.close();
});

test("queue admission cannot promote Greenhouse with broad, synthetic, missing, mismatched, or unauthorized canary claims", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const claimedReady = {
    ...greenhouse,
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic", "broad-live-canary", "different-target"],
      missingGates: [],
      operations: Object.fromEntries(
        Object.keys(greenhouse.readiness.operations).map((operation) => [
          operation,
          true,
        ]),
      ) as typeof greenhouse.readiness.operations,
    },
  };
  const root = await initialized("jobscan-stage7-greenhouse-canary-gate-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:greenhouse:unauthorized");
  let browserOrEngineExecutions = 0;

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: [claimedReady],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async () => {
      browserOrEngineExecutions += 1;
      return "submitted";
    },
  });

  assert.equal(results[0]?.status, "blocked_adapter_not_ready");
  assert.match(results[0]?.reason ?? "", /authorized exact-target canary/i);
  assert.equal(browserOrEngineExecutions, 0);
  assert.deepEqual(store.listAttempts(), []);
  assert.equal(store.listApplications()[0]?.status, "queued");
  store.close();
});

test("queue admission rejects an exact-target Greenhouse canary whose receipt hash is absent from authoritative storage", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const job = {
    id: "greenhouse:synthetic:receipt-gate",
    provider: "greenhouse",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: "https://boards.greenhouse.io/synthetic/jobs/receipt-gate",
    requisition: "SYN-RECEIPT-GATE",
    description: "Synthetic fixture only.",
    locations: [],
  };
  const readyGreenhouse = {
    ...greenhouse,
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-exact-target-canary"],
      missingGates: [],
      operations: Object.fromEntries(
        Object.keys(greenhouse.readiness.operations).map((operation) => [
          operation,
          true,
        ]),
      ) as typeof greenhouse.readiness.operations,
      exactTargetCanary: {
        authorized: true as const,
        adapterId: "greenhouse",
        company: job.company,
        title: job.title,
        requisition: job.requisition,
        canonicalUrl: job.canonicalUrl,
        receiptHash: "f".repeat(64),
        restartDedupeVerified: true as const,
        reconciliationVerified: true as const,
      },
    },
  } satisfies AtsAdapter;
  const root = await initialized("jobscan-stage7-receipt-gate-");
  const store = new Store(path.join(root, "jobscan.db"));
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: jobContentHash(job),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  let browserOrEngineExecutions = 0;

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: [readyGreenhouse],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async () => {
      browserOrEngineExecutions += 1;
      return "submitted";
    },
  });

  assert.equal(results[0]?.status, "blocked_adapter_not_ready");
  assert.equal(browserOrEngineExecutions, 0);
  assert.deepEqual(store.listAttempts(), []);
  assert.equal(store.listApplications()[0]?.status, "queued");
  assert.equal(
    Number(
      (
        store
          .raw()
          .prepare("SELECT count(*) AS count FROM application_receipts")
          .get() as { count: number }
      ).count,
    ),
    0,
  );
  store.close();
});

test("queue admission rejects an exact-target Greenhouse canary bound to a different authoritative receipt", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const root = await initialized("jobscan-stage7-receipt-mismatch-");
  const store = new Store(path.join(root, "jobscan.db"));
  const persistedJob = {
    id: "greenhouse:synthetic:persisted-receipt",
    provider: "greenhouse",
    sourceKey: "synthetic",
    title: "Different Synthetic Engineer",
    company: "Different Synthetic Corp",
    canonicalUrl:
      "https://boards.greenhouse.io/different/jobs/persisted-receipt",
    requisition: "SYN-DIFFERENT-RECEIPT",
    description: "Synthetic fixture only.",
    locations: [],
  };
  store.upsertJob(persistedJob);
  const persistedReceiptHash = await persistSyntheticReceipt(
    store,
    root,
    store.getJob(persistedJob.id)!,
  );
  const queuedJob = {
    id: "greenhouse:synthetic:queued-target",
    provider: "greenhouse",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: "https://boards.greenhouse.io/synthetic/jobs/queued-target",
    requisition: "SYN-QUEUED-TARGET",
    description: "Synthetic fixture only.",
    locations: [],
  };
  store.upsertJob(queuedJob);
  const evaluation = store.recordEvaluation({
    job: queuedJob,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: jobContentHash(queuedJob),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const readyGreenhouse = {
    ...greenhouse,
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-exact-target-canary"],
      missingGates: [],
      operations: Object.fromEntries(
        Object.keys(greenhouse.readiness.operations).map((operation) => [
          operation,
          true,
        ]),
      ) as typeof greenhouse.readiness.operations,
      exactTargetCanary: {
        authorized: true as const,
        adapterId: "greenhouse",
        company: queuedJob.company,
        title: queuedJob.title,
        requisition: queuedJob.requisition,
        canonicalUrl: queuedJob.canonicalUrl,
        receiptHash: persistedReceiptHash,
        restartDedupeVerified: true as const,
        reconciliationVerified: true as const,
      },
    },
  } satisfies AtsAdapter;
  let browserOrEngineExecutions = 0;

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: [readyGreenhouse],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async () => {
      browserOrEngineExecutions += 1;
      return "submitted";
    },
  });

  assert.equal(results[0]?.status, "blocked_adapter_not_ready");
  assert.equal(browserOrEngineExecutions, 0);
  assert.deepEqual(
    store.listAttempts().filter((attempt) => attempt.jobId === queuedJob.id),
    [],
  );
  assert.equal(
    store.listApplications().find((item) => item.jobId === queuedJob.id)
      ?.status,
    "queued",
  );
  store.close();
});

test("queue admission rejects same-visible-target Greenhouse receipt authority from a different job and profile", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const root = await initialized("jobscan-stage7-receipt-identity-");
  const store = new Store(path.join(root, "jobscan.db"));
  const sharedTarget = {
    provider: "greenhouse",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: "https://boards.greenhouse.io/synthetic/jobs/shared-target",
    requisition: "SYN-SHARED-TARGET",
    description: "Synthetic fixture only.",
    locations: [],
  };
  const persistedJob = {
    ...sharedTarget,
    id: "greenhouse:synthetic:receipt-job-a",
  };
  store.upsertJob(persistedJob);
  const persistedReceiptHash = await persistSyntheticReceipt(
    store,
    root,
    store.getJob(persistedJob.id)!,
  );
  const queuedJob = {
    ...sharedTarget,
    id: "greenhouse:synthetic:queued-job-b",
  };
  store.upsertJob(queuedJob);
  const queuedEvaluation = store.recordEvaluation({
    job: queuedJob,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: jobContentHash(queuedJob),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(queuedEvaluation.id);
  const readyGreenhouse = {
    ...greenhouse,
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-exact-target-canary"],
      missingGates: [],
      operations: Object.fromEntries(
        Object.keys(greenhouse.readiness.operations).map((operation) => [
          operation,
          true,
        ]),
      ) as typeof greenhouse.readiness.operations,
      exactTargetCanary: {
        authorized: true as const,
        adapterId: "greenhouse",
        company: queuedJob.company,
        title: queuedJob.title,
        requisition: queuedJob.requisition,
        canonicalUrl: queuedJob.canonicalUrl,
        receiptHash: persistedReceiptHash,
        restartDedupeVerified: true as const,
        reconciliationVerified: true as const,
      },
    },
  } satisfies AtsAdapter;
  let browserOrEngineExecutions = 0;

  const results = await executeApplicationQueue(store, {
    profileId: "synthetic-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: [readyGreenhouse],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
    execute: async () => {
      browserOrEngineExecutions += 1;
      return "submitted";
    },
  });

  assert.equal(results[0]?.status, "blocked_adapter_not_ready");
  assert.equal(browserOrEngineExecutions, 0);
  assert.deepEqual(
    store.listAttempts().filter((attempt) => attempt.jobId === queuedJob.id),
    [],
  );
  assert.equal(
    store.listApplications().find((item) => item.jobId === queuedJob.id)
      ?.status,
    "queued",
  );
  store.close();
});

test("queue admission keeps an authoritative Greenhouse receipt bound to the exact job and profile eligible", async () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  const root = await initialized("jobscan-stage7-receipt-exact-identity-");
  const store = new Store(path.join(root, "jobscan.db"));
  const job = {
    id: "greenhouse:synthetic:exact-receipt-job",
    provider: "greenhouse",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: "https://boards.greenhouse.io/synthetic/jobs/exact-target",
    requisition: "SYN-EXACT-TARGET",
    description: "Synthetic fixture only.",
    locations: [],
  };
  store.upsertJob(job);
  const receiptHash = await persistSyntheticReceipt(
    store,
    root,
    store.getJob(job.id)!,
  );
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-receipt-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v2",
    jobContentHash: jobContentHash(job),
    decision: "eligible",
    reasons: [],
  });
  assert.equal(
    store.queueEvaluation(evaluation.id, {
      allowCrossProfileDuplicate: true,
      reason: "synthetic exact-identity readiness fixture",
    }),
    true,
  );
  const readyGreenhouse = {
    ...greenhouse,
    readiness: {
      ...greenhouse.readiness,
      tier: "production-ready" as const,
      evidence: ["synthetic-exact-target-canary"],
      missingGates: [],
      operations: Object.fromEntries(
        Object.keys(greenhouse.readiness.operations).map((operation) => [
          operation,
          true,
        ]),
      ) as typeof greenhouse.readiness.operations,
      exactTargetCanary: {
        authorized: true as const,
        adapterId: "greenhouse",
        company: job.company,
        title: job.title,
        requisition: job.requisition,
        canonicalUrl: job.canonicalUrl,
        receiptHash,
        restartDedupeVerified: true as const,
        reconciliationVerified: true as const,
      },
    },
  } satisfies AtsAdapter;

  const results = inspectApplicationQueue(store, {
    profileId: "synthetic-receipt-profile",
    profileVersion: 1,
    allowedAdapters: ["greenhouse"],
    adapters: [readyGreenhouse],
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    limit: 1,
  });

  assert.equal(results[0]?.status, "eligible");
  assert.equal(results[0]?.jobId, job.id);
  store.close();
});

test("applications list and show return structured JSON without private answer values", async () => {
  const root = await initialized("jobscan-stage7-list-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:list:1");
  const id = store.listApplications()[0]!.id;
  store.close();

  const listed = run(root, "applications", "list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).applications.length, 1);
  const shown = run(root, "applications", "show", String(id));
  assert.equal(shown.status, 0, shown.stderr);
  const document = JSON.parse(shown.stdout);
  assert.equal(document.application.id, id);
  assert.deepEqual(document.attempts, []);
  assert.doesNotMatch(shown.stdout, /answers|identity\.email|full_name/i);
});

test("applications retry cannot bypass reconciliation for submission uncertainty", async () => {
  const root = await initialized("jobscan-stage7-retry-");
  const store = new Store(path.join(root, "jobscan.db"));
  queue(store, "synthetic:retry:1");
  const claim = store.claimAttempt({
    worker: "synthetic-worker",
    leaseSeconds: 1,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    now: new Date("2026-12-19T12:00:00.000Z"),
  })!;
  store.recoverExpired(new Date("2026-12-19T12:00:02.000Z"));
  store.close();

  const result = run(
    root,
    "applications",
    "retry",
    String(claim.applicationId),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /reconcil/i);
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(persisted.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(persisted.listAttempts()[0]?.status, "submission_uncertain");
  assert.throws(() => persisted.retryAttempt(claim.applicationId), /reconcil/i);
  persisted.close();
});

test("applications reconcile routes uncertain attempts through standalone coordinator authority", async () => {
  const cli = await readFile("src/cli.ts", "utf8");
  assert.match(cli, /coordinator\.reconcile\(id\)/);
  assert.match(cli, /allowUncertain: true/);
  assert.doesNotMatch(
    cli,
    /authoritative reconciliation is unavailable for this adapter/,
  );
  const factory = await readFile("src/application/runtime-factory.ts", "utf8");
  assert.match(factory, /adapter\.reconcile/);
  assert.match(factory, /loadReconciliationArtifacts/);
});

test("public applications reconcile authoritatively releases a proven not-submitted attempt for retry", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-reconcile-not-submitted-",
  );
  const applied = await spawnProcessEntry(root, "uncertain").completed;
  assert.equal(applied.code, 0, applied.stderr);
  const before = new Store(path.join(root, "jobscan.db"));
  const applicationId = before.listApplications()[0]!.id;
  assert.equal(before.listApplications()[0]?.status, "submission_uncertain");
  before.close();

  const reconciled = reconcileProcessEntry(root, applicationId);

  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.deepEqual(JSON.parse(reconciled.stdout), { status: "queued" });
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(persisted.listApplications()[0]?.status, "queued");
  assert.equal(persisted.listAttempts()[0]?.status, "failed_retryable");
  persisted.close();
});

test("public applications reconcile binds the adapter to applications.attempt_id despite inverted timestamps", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-reconcile-attempt-binding-",
  );
  const applied = await spawnProcessEntry(root, "uncertain").completed;
  assert.equal(applied.code, 0, applied.stderr);
  const before = new Store(path.join(root, "jobscan.db"));
  const application = before.listApplications()[0]!;
  const authoritative = before.listAttempts()[0]!;
  const decoyAttemptId = "00000000-0000-4000-8000-000000000098";
  before
    .raw()
    .prepare(
      `INSERT INTO application_attempts(
         attempt_id,application_id,job_id,applicant_id,profile_id,profile_version,
         workflow,job_content_hash,evaluation_id,resume_hash,audit_hash,status,
         worker,lease_id,lease_until,heartbeat_at,started_at,finished_at,reason
       )
       SELECT ?,application_id,job_id,applicant_id,profile_id,profile_version,
         workflow,job_content_hash,evaluation_id,resume_hash,audit_hash,status,
         'decoy-worker','decoy-lease',lease_until,
         '2026-12-31T00:00:00.000Z','2026-12-31T00:00:00.000Z',finished_at,reason
       FROM application_attempts WHERE attempt_id=?`,
    )
    .run(decoyAttemptId, authoritative.attemptId);
  before
    .raw()
    .prepare(
      "UPDATE application_attempts SET started_at='2026-01-01T00:00:00.000Z' WHERE attempt_id=?",
    )
    .run(authoritative.attemptId);
  const persistedAttemptId = (
    before
      .raw()
      .prepare("SELECT attempt_id FROM applications WHERE id=?")
      .get(application.id) as { attempt_id: string }
  ).attempt_id;
  assert.equal(persistedAttemptId, authoritative.attemptId);
  before.close();
  const eventsPath = path.join(root, "reconciliation-attempt-events.log");

  const reconciled = reconcileProcessEntry(
    root,
    application.id,
    "not-submitted",
    eventsPath,
  );

  assert.equal(reconciled.status, 0, reconciled.stderr);
  assert.deepEqual(JSON.parse(reconciled.stdout), { status: "queued" });
  assert.equal(
    (await readFile(eventsPath, "utf8"))
      .split("\n")
      .find((event) => event.startsWith("reconcile:")),
    `reconcile:${authoritative.attemptId}`,
  );
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(
    persisted
      .listAttempts()
      .find((attempt) => attempt.attemptId === authoritative.attemptId)?.status,
    "failed_retryable",
  );
  assert.equal(
    persisted
      .listAttempts()
      .find((attempt) => attempt.attemptId === decoyAttemptId)?.status,
    "submission_uncertain",
  );
  persisted.close();
});

test("public applications reconcile keeps unresolved and failed authority uncertain with redacted failure status", async (t) => {
  for (const reconciliation of ["unresolved", "failure"] as const)
    await t.test(reconciliation, async () => {
      const { root } = await processEntryFixture(
        `jobscan-stage7-reconcile-${reconciliation}-`,
      );
      const applied = await spawnProcessEntry(root, "uncertain").completed;
      assert.equal(applied.code, 0, applied.stderr);
      const before = new Store(path.join(root, "jobscan.db"));
      const applicationId = before.listApplications()[0]!.id;
      before.close();

      const reconciled = reconcileProcessEntry(
        root,
        applicationId,
        reconciliation,
      );

      assert.equal(reconciled.status, 1, reconciled.stdout);
      assert.deepEqual(JSON.parse(reconciled.stdout), {
        status: "submission_uncertain",
      });
      assert.doesNotMatch(
        `${reconciled.stdout}${reconciled.stderr}`,
        /synthetic private reconciliation failure|portal unavailable/i,
      );
      const persisted = new Store(path.join(root, "jobscan.db"));
      assert.equal(
        persisted.listApplications()[0]?.status,
        "submission_uncertain",
      );
      assert.equal(persisted.listAttempts()[0]?.status, "submission_uncertain");
      assert.throws(() => persisted.retryAttempt(applicationId), /reconcil/i);
      persisted.close();
    });
});

test("public applications reconcile is idempotent after a terminal authoritative outcome", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-reconcile-repeat-",
  );
  const applied = await spawnProcessEntry(root, "uncertain").completed;
  assert.equal(applied.code, 0, applied.stderr);
  const before = new Store(path.join(root, "jobscan.db"));
  const applicationId = before.listApplications()[0]!.id;
  before.close();

  const first = reconcileProcessEntry(root, applicationId);
  const repeated = reconcileProcessEntry(root, applicationId);

  assert.equal(first.status, 0, first.stderr);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout), { status: "queued" });
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(persisted.listAttempts().length, 1);
  persisted.close();
});

test("public applications reconcile obeys the disabled gate without mutating uncertainty", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-reconcile-disabled-",
  );
  const applied = await spawnProcessEntry(root, "uncertain").completed;
  assert.equal(applied.code, 0, applied.stderr);
  const before = new Store(path.join(root, "jobscan.db"));
  const applicationId = before.listApplications()[0]!.id;
  before.close();
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.application.enabled = false;
  await writeFile(configPath, YAML.stringify(config));

  const reconciled = reconcileProcessEntry(root, applicationId);

  assert.equal(reconciled.status, 1);
  assert.match(reconciled.stderr, /applications are disabled/i);
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(persisted.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(persisted.listAttempts()[0]?.status, "submission_uncertain");
  persisted.close();
});

test("Greenhouse readiness is not promoted without authorized live evidence", () => {
  const greenhouse = inventoriedAdapters.find(
    (adapter) => adapter.id === "greenhouse",
  )!;
  assert.notEqual(greenhouse.readiness.tier, "live-canary");
  assert.notEqual(greenhouse.readiness.tier, "production-ready");
  assert.ok(greenhouse.readiness.missingGates.includes("live-receipt-canary"));
});

test("legacy runner is labelled non-authoritative and absent from the public CLI module graph", async () => {
  const runner = await readFile("src/runner.ts", "utf8");
  assert.match(runner, /legacy|non-authoritative/i);
  assert.match(runner, /authority:\s*false/);

  const root = await initialized("jobscan-stage7-module-graph-");
  const coverage = await mkdtemp(
    path.join(tmpdir(), "jobscan-stage7-module-coverage-"),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      root,
      "apply",
      "--dry-run",
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, NODE_V8_COVERAGE: coverage },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const loaded = (
    await Promise.all(
      (await readdir(coverage)).map(async (file) =>
        JSON.parse(await readFile(path.join(coverage, file), "utf8")),
      ),
    )
  ).flatMap((report) =>
    (report.result as { url: string }[]).map(({ url }) => url),
  );
  assert.equal(
    loaded.some((url) => /\/src\/runner\.(?:ts|js)(?:$|\?)/.test(url)),
    false,
    `legacy runner entered the CLI module graph: ${loaded.join("\n")}`,
  );
});

test("standalone factory composes the accepted ATS-neutral engine without Hermes or runner imports", async () => {
  const factory = await readFile("src/application/runtime-factory.ts", "utf8");
  assert.match(factory, /ProductionApplicationWorkflow/);
  assert.match(factory, /ApplicationCoordinator/);
  assert.match(factory, /AttemptArtifactStore/);
  assert.match(factory, /selectConfiguredBrowserBackend/);
  assert.match(factory, /createStandaloneApplicationOperations/);
  assert.match(factory, /createPreSubmitReview/);
  assert.match(factory, /authorizeAndActPreSubmitReview/);
  assert.match(factory, /observeFinalSubmission/);
  assert.match(factory, /validateAuthoritativeReceipt/);
  assert.doesNotMatch(factory, /pre-submit review composition is unavailable/);
  assert.doesNotMatch(factory, /strict receipt validation is unavailable/);
  assert.doesNotMatch(factory, /transport\s*=\s*await input\.backend\.open/);
  assert.doesNotMatch(factory, /operations:\s*ApplicationEngineOperations/);
  assert.doesNotMatch(factory, /Hermes|\.\.\/runner|\.\/runner/);
});

test("autonomous process entry invokes queue execution instead of inspection-only output", async () => {
  const cli = await readFile("src/cli.ts", "utf8");
  assert.match(
    cli,
    /const results = await executeApplicationQueue\(db,[\s\S]*?mode: "autonomous"/,
  );
  assert.match(cli, /assembleStandaloneAuthority/);
  assert.doesNotMatch(
    cli,
    /const results = inspectApplicationQueue\(db,[\s\S]*?mode: "autonomous"/,
  );
});

test("configured autonomous mode needs no per-job confirmation flag", async () => {
  const root = await initialized("jobscan-stage7-no-confirm-");
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.application.enabled = true;
  await writeFile(configPath, YAML.stringify(config));
  const result = run(
    root,
    "apply",
    "--profile",
    "synthetic",
    "--mode",
    "autonomous",
    "--limit",
    "1",
  );
  assert.doesNotMatch(result.stderr, /confirm|approval/i);
});

test("standalone factory executes the accepted engine with observed browser authority and private attempt artifacts", async () => {
  const root = await initialized("jobscan-stage7-vertical-");
  const configPath = path.join(root, "config.yaml");
  const rawConfig = YAML.parse(await readFile(configPath, "utf8"));
  rawConfig.activeProfile = "synthetic";
  rawConfig.application.enabled = true;
  rawConfig.application.allowedAdapters = ["synthetic-ready"];
  await writeFile(configPath, YAML.stringify(rawConfig));

  const profiles = new ProfileStore(root);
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

  const store = new Store(path.join(root, "jobscan.db"));
  const jobId = "synthetic:vertical:1";
  const job = {
    id: jobId,
    provider: "synthetic-ready",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    canonicalUrl: "https://ats.example.test/jobs/vertical-1",
    requisition: "SYN-1",
    description: "Synthetic fixture only.",
    locations: [],
  };
  store.upsertJob(job);
  const profile = profiles.show("synthetic");
  const evaluation = store.recordEvaluation({
    job,
    profileId: profile.id,
    profileVersion: profile.version,
    criteriaVersion: criteriaVersion(rawConfig.criteria),
    jobContentHash: jobContentHash(job),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const storedJob = store.getJob(jobId)!;
  const resumes = new ResumeStore(root, profiles);
  await resumes.tailorStoredJob("synthetic", storedJob);
  profiles.close();

  let uploaded: { name: string; size: number; sha256: string } | undefined;
  let submitted = false;
  const controls = () => [
    {
      kind: "file" as const,
      locator: { strategy: "id" as const, value: "resume" },
      label: "Resume",
      required: true,
      visible: true,
      disabled: false,
      inputType: "file",
      ...(uploaded ? { uploadedFile: uploaded } : {}),
    },
    {
      kind: "submit" as const,
      locator: { strategy: "id" as const, value: "submit" },
      label: "Submit",
      required: false,
      visible: true,
      disabled: false,
    },
  ];
  const transport: BrowserTransport = {
    async navigate() {},
    async waitFor() {},
    async fill() {},
    async read() {
      return null;
    },
    async upload(_selector, file) {
      const bytes = await readFile(file);
      uploaded = {
        name: path.basename(file),
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    async click() {
      submitted = true;
    },
    async snapshot() {
      return {
        url: job.canonicalUrl,
        title: job.title,
        text: "",
        controls: [],
      };
    },
    async discoverControls() {
      return controls();
    },
    async observePage() {
      return {
        url: job.canonicalUrl,
        title: submitted ? "Application received" : job.title,
        redactedText: "[REDACTED]",
        formPresent: !submitted,
        submitControlPresent: !submitted,
        validationErrors: [],
        network: [],
        screenshots: [],
        uploadedFiles: uploaded
          ? [{ locatorId: "id:resume", ...uploaded }]
          : [],
        frameUrls: [],
        providerMarkers: ["synthetic-ats"],
        target: {
          company: job.company,
          title: job.title,
          requisition: job.requisition,
          active: true,
          surfaceKind: "direct" as const,
        },
      };
    },
    async captureScreenshot(name) {
      return { name, bytes: Buffer.from("synthetic-image") };
    },
    async readUploadedFile() {
      return uploaded ?? null;
    },
    async solveChallenge() {
      return false;
    },
    async close() {},
  };
  const backend: BrowserBackend = {
    name: "synthetic-test",
    capabilities: {
      autonomousChallengeHandling: false,
      reactiveControls: true,
      fileUploads: true,
      snapshots: true,
    },
    async diagnose() {
      return { ready: true, detail: "synthetic test backend" };
    },
    async open() {
      return transport;
    },
  };
  const adapter: AtsAdapter = {
    id: "synthetic-ready",
    readiness: {
      tier: "production-ready",
      evidence: ["synthetic-authorized-test-double"],
      missingGates: [],
      operations: {
        detection: true,
        applicationSurface: true,
        targetVerification: true,
        controlNormalization: true,
        challengeClassification: true,
        submissionClassification: true,
        receiptObservation: true,
        reconciliation: true,
      },
    },
    async detect() {
      return {
        matched: true,
        confidence: "url-and-dom",
        evidence: ["synthetic"],
      };
    },
    async locateApplication(input) {
      return {
        status: "located",
        url: input.url,
        kind: "direct",
        finalOrigin: new URL(input.url).origin,
      };
    },
    async verifyTarget(observation) {
      return observation.active
        ? {
            status: "verified",
            identity: {
              company: job.company,
              title: job.title,
              requisition: job.requisition,
              canonicalUrl: job.canonicalUrl,
            },
            finalUrl: observation.finalUrl,
          }
        : { status: "inactive", reason: "inactive" };
    },
    async normalizeControls(observed) {
      return observed.map((control) =>
        control.kind === "file"
          ? { ...control, semantic: "resume" as const }
          : control.kind === "submit"
            ? { ...control, semantic: "submit" as const }
            : control,
      );
    },
    async classifyChallenge() {
      return { kind: "none" };
    },
    async classifySubmission() {
      return { kind: "uncertain", reason: "synthetic no receipt" };
    },
    async observeReceipt() {
      return undefined;
    },
    async reconcile() {
      return { status: "not-submitted" };
    },
  };

  const authority = await assembleStandaloneAuthority({
    home: root,
    config: await loadConfig(root, { migrate: false }),
    store,
    profileSlug: "synthetic",
    jobId,
    adapters: [adapter],
    backend,
  });
  assert.deepEqual(Object.keys(authority.resume).sort(), [
    "artifactHash",
    "auditHash",
    "resumeHash",
  ]);
  const status = await authority.coordinator.processNext("synthetic-worker", {
    applicationId: store.listApplications()[0]!.id,
    applicantId: authority.profile.profileId,
    resumeHash: authority.resume.resumeHash,
    auditHash: authority.resume.auditHash,
  });

  assert.equal(
    submitted,
    true,
    `accepted engine must reach the final Submit action: ${store.listApplications()[0]?.reason ?? "no reason"}`,
  );
  assert.equal(status, "submission_uncertain");
  const attempt = store.listAttempts()[0]!;
  const artifactDirectory = path.join(
    root,
    "applications",
    jobId,
    attempt.attemptId,
  );
  const artifactNames = (await readdir(artifactDirectory)).sort();
  assert.ok(artifactNames.includes("resume.pdf"));
  assert.ok(artifactNames.includes("audit.json"));
  assert.ok(artifactNames.includes("answers.json"));
  assert.ok(artifactNames.includes("pre-submit-review.json"));
  assert.equal(
    createHash("sha256")
      .update(await readFile(path.join(artifactDirectory, "audit.json")))
      .digest("hex"),
    authority.resume.auditHash,
  );
  assert.equal((await stat(artifactDirectory)).mode & 0o777, 0o700);
  assert.doesNotMatch(
    JSON.stringify({ status }),
    /candidate@example\.test|Synthetic Candidate/,
  );
  store.close();
});

test("public autonomous CLI reaches Submit and emits only redacted uncertain output with bound private artifacts", async () => {
  const { root, jobId } = await processEntryFixture(
    "jobscan-stage7-process-entry-",
  );
  const processEntry = spawnProcessEntry(root, "uncertain");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.results[0]?.status, "submission_uncertain");
  assert.doesNotMatch(
    `${result.stdout}${result.stderr}`,
    /candidate@example\.test|Synthetic Candidate/,
  );
  assert.match(
    await readFile(processEntry.eventsPath, "utf8"),
    /submit\nclose\n/,
  );

  const store = new Store(path.join(root, "jobscan.db"));
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.notEqual(store.listApplications()[0]?.status, "submitted");
  const attempt = store.listAttempts()[0]!;
  const artifactDirectory = path.join(
    root,
    "applications",
    jobId,
    attempt.attemptId,
  );
  const artifactNames = (await readdir(artifactDirectory)).sort();
  assert.ok(artifactNames.includes("resume.pdf"));
  assert.ok(artifactNames.includes("audit.json"));
  assert.ok(artifactNames.includes("answers.json"));
  assert.ok(artifactNames.includes("pre-submit-review.json"));
  assert.equal((await stat(artifactDirectory)).mode & 0o777, 0o700);

  const profiles = new ProfileStore(root);
  const resume = await new ResumeStore(root, profiles).showStoredJob(
    "synthetic",
    store.getJob(jobId)!,
  );
  profiles.close();
  assert.equal(
    createHash("sha256")
      .update(await readFile(path.join(artifactDirectory, "audit.json")))
      .digest("hex"),
    createHash("sha256")
      .update(await readFile(resume.claimAuditPath))
      .digest("hex"),
  );
  store.close();
});

test("public autonomous CLI applies the exact eligible limit across a mixed synthetic queue", async () => {
  const { root, jobIds } = await processEntryFixture(
    "jobscan-stage7-process-limit-",
    ["unsupported", "eligible", "eligible", "eligible"],
  );
  const processEntry = spawnProcessEntry(root, "uncertain", 2);
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(
    output.results.map((item: { status: string }) => item.status),
    [
      "blocked_unsupported_adapter",
      "submission_uncertain",
      "submission_uncertain",
    ],
  );
  assert.doesNotMatch(result.stdout, new RegExp(jobIds.join("|")));
  assert.equal(
    (await readFile(processEntry.eventsPath, "utf8"))
      .split("\n")
      .filter((event) => event === "submit").length,
    2,
  );
  const store = new Store(path.join(root, "jobscan.db"));
  assert.deepEqual(
    store.listApplications().map((application) => application.status),
    ["queued", "submission_uncertain", "submission_uncertain", "queued"],
  );
  store.close();
});

test("public autonomous CLI rechecks frozen eligibility and never invokes the engine after decision drift", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-ineligible-entry-",
  );
  const store = new Store(path.join(root, "jobscan.db"));
  store.raw().exec("DROP TRIGGER evaluations_no_update");
  store.raw().prepare("UPDATE evaluations SET decision='rejected'").run();
  store.close();

  const processEntry = spawnProcessEntry(root, "uncertain");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    JSON.parse(result.stdout).results[0]?.status,
    "blocked_ineligible_evaluation",
  );
  assert.equal(
    await readFile(processEntry.eventsPath, "utf8").catch(() => ""),
    "",
  );
  const persisted = new Store(path.join(root, "jobscan.db"));
  assert.equal(persisted.listApplications()[0]?.status, "queued");
  assert.deepEqual(persisted.listAttempts(), []);
  persisted.close();
});

test("public autonomous CLI disabled gate prevents synthetic engine invocation", async () => {
  const { root } = await processEntryFixture("jobscan-stage7-disabled-entry-");
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.application.enabled = false;
  await writeFile(configPath, YAML.stringify(config));

  const processEntry = spawnProcessEntry(root, "uncertain");
  const result = await processEntry.completed;

  assert.equal(result.code, 1);
  assert.match(result.stderr, /applications are disabled/i);
  assert.equal(
    await readFile(processEntry.eventsPath, "utf8").catch(() => ""),
    "",
  );
  const store = new Store(path.join(root, "jobscan.db"));
  assert.equal(store.listApplications()[0]?.status, "queued");
  assert.deepEqual(store.listAttempts(), []);
  store.close();
});

test("public autonomous CLI never reflects an arbitrary unsupported browser backend", async () => {
  const { root } = await processEntryFixture("jobscan-stage7-private-backend-");
  const privateBackend = "private_backend:Candidate-Secret 4821";
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.browser.backend = privateBackend;
  await writeFile(configPath, YAML.stringify(config));

  const processEntry = spawnProcessEntry(root, "unsupported-backend");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).results[0]?.status, "failed_terminal");
  assert.doesNotMatch(
    `${result.stdout}${result.stderr}`,
    new RegExp(privateBackend),
  );
});

test("public autonomous CLI emits bounded reasons for arbitrary unsupported and non-allowlisted adapters", async (t) => {
  const privateAdapters = [
    "Alpha 4821_private:id-value/path",
    "https://private.example.test/adapter-id_4821",
  ] as const;

  await t.test("unsupported adapter", async () => {
    const privateAdapter = privateAdapters[0];
    const { root } = await processEntryFixture(
      "jobscan-stage7-private-unsupported-adapter-",
      [{ provider: privateAdapter }],
    );

    const result = await spawnProcessEntry(root, "uncertain").completed;

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).results, [
      {
        status: "blocked_unsupported_adapter",
        reason: "unsupported_adapter",
      },
    ]);
    assert.equal(
      `${result.stdout}${result.stderr}`.includes(privateAdapter),
      false,
    );
  });

  await t.test("adapter not allowlisted", async () => {
    const privateAdapter = privateAdapters[1];
    const { root } = await processEntryFixture(
      "jobscan-stage7-private-unallowlisted-adapter-",
      [{ provider: privateAdapter }],
    );
    const configPath = path.join(root, "config.yaml");
    const config = YAML.parse(await readFile(configPath, "utf8"));
    config.application.allowedAdapters = [];
    await writeFile(configPath, YAML.stringify(config));

    const result = await spawnProcessEntry(root, "uncertain", 1, privateAdapter)
      .completed;

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).results, [
      {
        status: "blocked_adapter_not_allowed",
        reason: "adapter_not_allowed",
      },
    ]);
    assert.equal(
      `${result.stdout}${result.stderr}`.includes(privateAdapter),
      false,
    );
  });
});

test("public autonomous CLI output omits private queue identity, profile, configuration, URLs, and per-attempt artifacts", async () => {
  const { root, jobId } = await processEntryFixture(
    "jobscan-stage7-redacted-output-",
  );
  const privateValues = [
    "synthetic",
    jobId,
    "synthetic-ready",
    "https://ats.example.test",
    root,
    "candidate@example.test",
    "Synthetic Candidate",
  ];

  const result = await spawnProcessEntry(root, "uncertain").completed;

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    mode: "autonomous",
    limit: 1,
    results: [{ status: "submission_uncertain" }],
  });
  for (const privateValue of privateValues)
    assert.equal(
      `${result.stdout}${result.stderr}`.includes(privateValue),
      false,
      privateValue,
    );
});

test("public autonomous CLI timeout after Submit closes authority and stays uncertain", async () => {
  const { root } = await processEntryFixture("jobscan-stage7-timeout-");
  const processEntry = spawnProcessEntry(root, "timeout");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    JSON.parse(result.stdout).results[0]?.status,
    "submission_uncertain",
  );
  assert.match(
    await readFile(processEntry.eventsPath, "utf8"),
    /submit\nclose\n/,
  );
  const store = new Store(path.join(root, "jobscan.db"));
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.notEqual(store.listApplications()[0]?.status, "submitted");
  assert.match(store.listApplications()[0]?.reason ?? "", /timed out/i);
  assert.match(store.listAttempts()[0]?.reason ?? "", /timed out/i);
  store.close();
});

test("public autonomous CLI SIGTERM after Submit closes authority and stays uncertain", async () => {
  const { root } = await processEntryFixture("jobscan-stage7-sigterm-");
  const processEntry = spawnProcessEntry(root, "sigterm");
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const events = await readFile(processEntry.eventsPath, "utf8").catch(
      () => "",
    );
    if (events.includes("submit")) break;
    await delay(10);
  }
  processEntry.child.kill("SIGTERM");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    JSON.parse(result.stdout).results[0]?.status,
    "submission_uncertain",
  );
  assert.match(
    await readFile(processEntry.eventsPath, "utf8"),
    /submit\nclose\n/,
  );
  const store = new Store(path.join(root, "jobscan.db"));
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.notEqual(store.listApplications()[0]?.status, "submitted");
  assert.match(store.listApplications()[0]?.reason ?? "", /termination/i);
  assert.match(store.listAttempts()[0]?.reason ?? "", /termination/i);
  store.close();
});

test("public autonomous CLI SIGTERM after Submit does not start or submit the next queued application", async () => {
  const { root } = await processEntryFixture(
    "jobscan-stage7-sigterm-stops-queue-",
    ["eligible", "eligible"],
  );
  const processEntry = spawnProcessEntry(root, "sigterm", 2);
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const events = await readFile(processEntry.eventsPath, "utf8").catch(
      () => "",
    );
    if (events.includes("submit")) break;
    await delay(10);
  }
  processEntry.child.kill("SIGTERM");
  const result = await processEntry.completed;

  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(
    output.results.map(({ status }: { status: string }) => status),
    ["submission_uncertain"],
  );
  const events = await readFile(processEntry.eventsPath, "utf8");
  assert.equal(
    events.split("\n").filter((event) => event === "submit").length,
    1,
  );
  assert.match(events, /submit\nclose\n/);
  const store = new Store(path.join(root, "jobscan.db"));
  assert.deepEqual(
    store.listApplications().map(({ status }) => status),
    ["submission_uncertain", "queued"],
  );
  assert.equal(store.listAttempts().length, 1);
  assert.equal(store.listAttempts()[0]?.status, "submission_uncertain");
  store.close();
});
