import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AuthoritativeAnswers,
  MissingAuthoritativeFactError,
} from "../src/application/answers.js";
import { validateReceipt } from "../src/application/receipts.js";
import { ApplicationCoordinator } from "../src/application/workflow.js";
import { Store } from "../src/store.js";
import type { NormalizedJob } from "../src/sources.js";

test("authoritative answers block missing facts and ground narratives in evidence ids", () => {
  const answers = new AuthoritativeAnswers({
    facts: {
      work_authorized_us: {
        value: true,
        provenance: "owner-confirmed:synthetic",
      },
    },
    evidence: {
      leadership: {
        id: "ev-leadership",
        text: "Led a synthetic platform team.",
      },
    },
  });

  assert.equal(answers.fact("work_authorized_us"), true);
  assert.throws(
    () => answers.fact("requires_sponsorship"),
    MissingAuthoritativeFactError,
  );
  assert.deepEqual(answers.narrative(["ev-leadership"]), {
    text: "Led a synthetic platform team.",
    evidenceIds: ["ev-leadership"],
  });
  assert.throws(() => answers.narrative(["missing-evidence"]), /evidence/i);
});

test("answer resolution returns ATS-consumable resolved and blocking states", () => {
  const answers = new AuthoritativeAnswers({
    facts: {
      work_authorized_us: {
        value: true,
        provenance: "owner-confirmed:synthetic",
      },
    },
    evidence: {
      leadership: {
        id: "ev-leadership",
        text: "Led a synthetic platform team.",
      },
    },
  });

  assert.deepEqual(answers.resolveFact("work_authorized_us"), {
    status: "resolved",
    answer: {
      kind: "fact",
      key: "work_authorized_us",
      value: true,
      provenance: "owner-confirmed:synthetic",
    },
  });
  assert.deepEqual(answers.resolveFact("requires_sponsorship"), {
    status: "blocked_missing_fact",
    error: {
      code: "missing_authoritative_fact",
      key: "requires_sponsorship",
      message: "missing authoritative fact: requires_sponsorship",
    },
  });
  assert.deepEqual(answers.resolveNarrative(["ev-leadership"]), {
    status: "resolved",
    answer: {
      kind: "narrative",
      text: "Led a synthetic platform team.",
      evidenceIds: ["ev-leadership"],
    },
  });
  assert.deepEqual(answers.resolveNarrative(["missing-evidence"]), {
    status: "blocked_missing_fact",
    error: {
      code: "missing_authoritative_evidence",
      evidenceIds: ["missing-evidence"],
      message: "authoritative evidence not found: missing-evidence",
    },
  });
});

test("answer resolution rejects absent values and ungrounded narratives", () => {
  const answers = new AuthoritativeAnswers({
    facts: {
      missing_value: {
        value: undefined,
        provenance: "owner-confirmed:synthetic",
      },
    },
    evidence: {
      blank: { id: "ev-blank", text: "   " },
    },
  });

  assert.deepEqual(answers.resolveFact("missing_value"), {
    status: "blocked_missing_fact",
    error: {
      code: "missing_authoritative_fact",
      key: "missing_value",
      message: "missing authoritative fact: missing_value",
    },
  });
  assert.deepEqual(answers.resolveNarrative([]), {
    status: "blocked_missing_fact",
    error: {
      code: "missing_authoritative_evidence",
      evidenceIds: [],
      message: "narrative requires authoritative evidence",
    },
  });
  assert.deepEqual(answers.resolveNarrative(["ev-blank"]), {
    status: "blocked_missing_fact",
    error: {
      code: "missing_authoritative_evidence",
      evidenceIds: ["ev-blank"],
      message: "authoritative evidence not found: ev-blank",
    },
  });
});

test("answer resolution rejects empty and whitespace-only string facts without rejecting false or zero", () => {
  const answers = new AuthoritativeAnswers({
    facts: {
      empty: { value: "", provenance: "owner-confirmed:synthetic" },
      whitespace: { value: " \t\n", provenance: "owner-confirmed:synthetic" },
      false_value: { value: false, provenance: "owner-confirmed:synthetic" },
      zero_value: { value: 0, provenance: "owner-confirmed:synthetic" },
    },
    evidence: {},
  });

  for (const key of ["empty", "whitespace"]) {
    assert.deepEqual(answers.resolveFact(key), {
      status: "blocked_missing_fact",
      error: {
        code: "missing_authoritative_fact",
        key,
        message: `missing authoritative fact: ${key}`,
      },
    });
  }
  assert.equal(answers.fact("false_value"), false);
  assert.equal(answers.fact("zero_value"), 0);
});

test("receipt validation requires exact identities, hashes, and external confirmation", () => {
  const expected = {
    schemaVersion: 1 as const,
    jobId: "greenhouse:synthetic:1",
    profileId: "synthetic-profile",
    profileVersion: 3,
    attemptId: "00000000-0000-4000-8000-000000000001",
    company: "Synthetic Corp",
    role: "Synthetic Engineer",
    requisition: "SYN-1",
    canonicalUrl: "https://example.test/jobs/1",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
  };
  const valid = {
    ...expected,
    confirmationText: "Application received",
    submittedAt: "2026-12-13T20:00:00.000Z",
    receiptUrl: "https://example.test/jobs/1/confirmation",
    screenshotPath: "/private/synthetic/confirmation.png",
  };

  assert.deepEqual(validateReceipt(valid, expected), valid);
  assert.throws(
    () => validateReceipt({ ...valid, resumeHash: "c".repeat(64) }, expected),
    /resumeHash.*match/i,
  );
  assert.throws(
    () =>
      validateReceipt(
        { ...valid, confirmationText: undefined, portalStatus: undefined },
        expected,
      ),
    /external confirmation/i,
  );
});

const syntheticJob = (id: string): NormalizedJob => ({
  id,
  provider: "greenhouse",
  sourceKey: "synthetic",
  title: "Synthetic Engineer",
  company: "Synthetic Corp",
  canonicalUrl: `https://example.test/jobs/${id}`,
  requisition: `REQ-${id}`,
  description: "Synthetic fixture only.",
  locations: [{ country: "US", remote: true }],
});

async function queuedStore(ids = ["one"]) {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-application-"));
  const store = new Store(path.join(root, "jobscan.db"));
  for (const id of ids) {
    const job = syntheticJob(id);
    store.upsertJob(job);
    const evaluation = store.recordEvaluation({
      job,
      profileId: "synthetic-profile",
      profileVersion: 3,
      criteriaVersion: "criteria-v1",
      jobContentHash: id.padEnd(64, "0").slice(0, 64),
      decision: "eligible",
      reasons: [],
    });
    store.queueEvaluation(evaluation.id);
  }
  return { store };
}

const hashes = { resumeHash: "a".repeat(64), auditHash: "b".repeat(64) };

test("v5 attempt storage migrates heartbeat metadata without losing rows", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-attempt-migration-"));
  const file = path.join(root, "jobscan.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE application_attempts(
      attempt_id TEXT PRIMARY KEY, application_id INTEGER NOT NULL,
      job_id TEXT NOT NULL, profile_id TEXT NOT NULL,
      profile_version INTEGER NOT NULL, evaluation_id INTEGER NOT NULL,
      resume_hash TEXT NOT NULL, audit_hash TEXT NOT NULL,
      status TEXT NOT NULL, worker TEXT NOT NULL, lease_until TEXT NOT NULL,
      started_at TEXT NOT NULL, finished_at TEXT, reason TEXT
    );
    INSERT INTO application_attempts VALUES(
      '00000000-0000-4000-8000-000000000001', 1, 'synthetic-job',
      'synthetic-profile', 1, 1, '${"a".repeat(64)}', '${"b".repeat(64)}',
      'applying', 'worker-a', '2026-12-13T20:01:00.000Z',
      '2026-12-13T20:00:00.000Z', NULL, NULL
    );
    PRAGMA user_version=5;
  `);
  legacy.close();

  const migrated = new Store(file);
  const columns = migrated
    .raw()
    .prepare("PRAGMA table_info(application_attempts)")
    .all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "heartbeat_at"));
  assert.equal(
    migrated.listAttempts()[0]?.heartbeatAt,
    "2026-12-13T20:00:00.000Z",
  );
  assert.equal(
    (
      migrated.raw().prepare("PRAGMA user_version").get() as {
        user_version: number;
      }
    ).user_version,
    6,
  );
  migrated.close();
});

test("attempts persist exact bindings and only validated workflow receipts can submit", async () => {
  const { store } = await queuedStore(["one", "two"]);
  const coordinator = new ApplicationCoordinator(store, {
    name: "greenhouse",
    execute: async (context) => ({
      status: "external_confirmation",
      receipt: {
        schemaVersion: 1,
        jobId: context.job.id,
        profileId: context.profileId,
        profileVersion: context.profileVersion,
        attemptId: context.attemptId,
        company: context.job.company,
        role: context.job.title,
        requisition: context.job.requisition!,
        canonicalUrl: context.job.canonicalUrl,
        confirmationText: "Application received",
        submittedAt: "2026-12-13T20:00:00.000Z",
        receiptUrl: `${context.job.canonicalUrl}/confirmation`,
        screenshotPath: "/private/synthetic/confirmation.png",
        ...hashes,
      },
    }),
    reconcile: async () => ({ status: "not_submitted" }),
  });

  assert.equal(await coordinator.processNext("worker", hashes), "submitted");
  assert.equal(store.listApplications()[0]?.status, "submitted");
  assert.equal(store.listAttempts()[0]?.status, "submitted");
  assert.equal(store.listAttempts()[0]?.resumeHash, hashes.resumeHash);
  assert.throws(
    () =>
      store
        .raw()
        .prepare(
          "UPDATE applications SET status='submitted' WHERE status='queued'",
        )
        .run(),
    /submitted.*receipt/i,
  );
  store.close();
});

test("legacy claims cannot bypass the receipt gate with a raw submitted update", async () => {
  const { store } = await queuedStore();
  const claim = store.claim("legacy-worker", 300)!;

  assert.throws(
    () =>
      store
        .raw()
        .prepare("UPDATE applications SET status='submitted' WHERE id=?")
        .run(claim.applicationId),
    /submitted.*receipt/i,
  );
  assert.equal(store.listApplications()[0]?.status, "applying");
  store.close();
});

test("database boundary rejects illegal application and attempt lifecycle writes", async () => {
  const { store } = await queuedStore();
  const application = store.listApplications()[0]!;
  assert.throws(
    () =>
      store
        .raw()
        .prepare("UPDATE applications SET status='failed_terminal' WHERE id=?")
        .run(application.id),
    /invalid application transition/i,
  );

  const claim = store.claimAttempt({
    worker: "worker-a",
    leaseSeconds: 300,
    ...hashes,
  })!;
  assert.throws(
    () =>
      store
        .raw()
        .prepare(
          "UPDATE application_attempts SET status='submitted' WHERE attempt_id=?",
        )
        .run(claim.attemptId),
    /submitted.*receipt/i,
  );
  store.close();
});

test("malformed and duplicate receipts cannot create submitted applications", async () => {
  const { store } = await queuedStore(["one", "two"]);
  let firstReceipt: unknown;
  const coordinator = new ApplicationCoordinator(store, {
    name: "greenhouse",
    execute: async (context) => {
      const receipt = {
        schemaVersion: 1 as const,
        jobId: context.job.id,
        profileId: context.profileId,
        profileVersion: context.profileVersion,
        attemptId: context.attemptId,
        company: context.job.company,
        role: context.job.title,
        requisition: context.job.requisition!,
        canonicalUrl: context.job.canonicalUrl,
        confirmationText: "Application received",
        submittedAt: "2026-12-13T20:00:00.000Z",
        receiptUrl: `${context.job.canonicalUrl}/confirmation`,
        screenshotPath: "/private/synthetic/confirmation.png",
        ...hashes,
      };
      if (!firstReceipt) {
        firstReceipt = receipt;
        return { status: "external_confirmation" as const, receipt };
      }
      return {
        status: "external_confirmation" as const,
        receipt: firstReceipt,
      };
    },
    reconcile: async () => ({ status: "not_submitted" }),
  });
  assert.equal(await coordinator.processNext("worker", hashes), "submitted");
  assert.equal(
    await coordinator.processNext("worker", hashes),
    "failed_terminal",
  );
  assert.deepEqual(
    store.listApplications().map((row) => row.status),
    ["submitted", "failed_terminal"],
  );
  store.close();
});

test("missing facts and exhausted challenges block one item while queue continues", async () => {
  const { store } = await queuedStore(["one", "two", "three"]);
  let call = 0;
  const coordinator = new ApplicationCoordinator(store, {
    name: "greenhouse",
    execute: async () => {
      call += 1;
      if (call === 1)
        return { status: "blocked_missing_fact", reason: "missing fact" };
      if (call === 2)
        return { status: "challenge_retry", reason: "captcha", retry: true };
      return { status: "automation_blocked", reason: "challenge exhausted" };
    },
    reconcile: async () => ({ status: "not_submitted" }),
  });
  assert.deepEqual(await coordinator.drain("worker", hashes, 2), [
    "blocked_missing_fact",
    "automation_blocked",
  ]);
  assert.equal(call, 3);
  assert.equal(store.listApplications()[2]?.status, "queued");
  store.close();
});

test("workflow execution timeout becomes submission uncertain", async () => {
  const { store } = await queuedStore();
  const coordinator = new ApplicationCoordinator(
    store,
    {
      name: "greenhouse",
      execute: async () => await new Promise(() => {}),
      reconcile: async () => ({ status: "not_submitted" }),
    },
    { executionTimeoutMs: 5 },
  );

  assert.equal(
    await coordinator.processNext("worker", hashes),
    "submission_uncertain",
  );
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(store.listAttempts()[0]?.status, "submission_uncertain");
  store.close();
});

test("workflow execution timeout aborts the losing workflow before later browser actions", async () => {
  const { store } = await queuedStore();
  let clicked = false;
  let observedAbort = false;
  const coordinator = new ApplicationCoordinator(
    store,
    {
      name: "greenhouse",
      execute: async (_context, options) => {
        await new Promise<void>((resolve) => {
          options.signal.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        if (!options.signal.aborted) clicked = true;
        return { status: "failed_terminal", reason: "cancelled" };
      },
      reconcile: async () => ({ status: "not_submitted" }),
    },
    { executionTimeoutMs: 5 },
  );

  assert.equal(
    await coordinator.processNext("worker", hashes),
    "submission_uncertain",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(observedAbort, true);
  assert.equal(clicked, false);
  store.close();
});

test("stale leases become uncertain and require reconciliation before retry", async () => {
  const { store } = await queuedStore();
  const claim = store.claimAttempt({
    worker: "worker",
    leaseSeconds: 1,
    now: new Date("2026-12-13T20:00:00.000Z"),
    ...hashes,
  })!;
  assert.equal(store.recoverExpired(new Date("2026-12-13T20:00:02.000Z")), 1);
  assert.throws(() => store.retryAttempt(claim.applicationId), /reconcil/i);

  const coordinator = new ApplicationCoordinator(store, {
    name: "greenhouse",
    execute: async () => ({ status: "failed_terminal", reason: "unused" }),
    reconcile: async () => ({ status: "not_submitted" }),
  });
  assert.equal(await coordinator.reconcile(claim.applicationId), "queued");
  assert.equal(store.listApplications()[0]?.status, "queued");
  store.close();
});

test("lease is stale at its exact expiry boundary and preserves attempt identity", async () => {
  const { store } = await queuedStore();
  const claim = store.claimAttempt({
    worker: "worker",
    leaseSeconds: 60,
    now: new Date("2026-12-13T20:00:00.000Z"),
    ...hashes,
  })!;

  assert.equal(store.recoverExpired(new Date("2026-12-13T20:01:00.000Z")), 1);
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(store.listAttempts()[0]?.attemptId, claim.attemptId);
  store.close();
});

test("heartbeat deterministically renews the owned application attempt lease", async () => {
  const { store } = await queuedStore();
  const claimedAt = new Date("2026-12-13T20:00:00.000Z");
  const heartbeatAt = new Date("2026-12-13T20:00:30.000Z");
  const claim = store.claimAttempt({
    worker: "worker-a",
    leaseSeconds: 60,
    now: claimedAt,
    ...hashes,
  })!;

  const leaseUntil = store.heartbeatAttempt({
    applicationId: claim.applicationId,
    worker: claim.worker,
    attemptId: claim.attemptId,
    leaseSeconds: 90,
    now: heartbeatAt,
  });

  assert.equal(leaseUntil, "2026-12-13T20:02:00.000Z");
  assert.equal(store.listApplications()[0]?.leaseUntil, leaseUntil);
  assert.equal(store.listAttempts()[0]?.leaseUntil, leaseUntil);
  assert.throws(
    () =>
      store.heartbeatAttempt({
        applicationId: claim.applicationId,
        worker: "worker-b",
        attemptId: claim.attemptId,
        leaseSeconds: 90,
        now: heartbeatAt,
      }),
    /active lease not found/i,
  );
  store.close();
});
