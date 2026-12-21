import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { NormalizedJob } from "../src/sources.js";
import { Store } from "../src/store.js";

const job: NormalizedJob = {
  id: "greenhouse:synthetic:stage7-review",
  provider: "greenhouse",
  sourceKey: "synthetic",
  title: "Synthetic Engineer",
  company: "Synthetic Corp",
  canonicalUrl: "https://example.test/jobs/stage7-review",
  requisition: "SYN-STAGE7",
  description: "Synthetic fixture only.",
  locations: [{ country: "US", remote: true }],
};

async function uncertainStore() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage7-review-"));
  const store = new Store(path.join(root, "jobscan.db"));
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: "c".repeat(64),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "synthetic-worker",
    leaseSeconds: 1,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    now: new Date("2026-12-13T20:00:00.000Z"),
  })!;
  store.recoverExpired(new Date("2026-12-13T20:00:02.000Z"));
  return { store, claim };
}

test("direct SQLite cannot make an uncertain application retryable before reconciliation", async () => {
  const { store, claim } = await uncertainStore();

  assert.throws(
    () =>
      store
        .raw()
        .prepare("UPDATE applications SET status='queued' WHERE id=?")
        .run(claim.applicationId),
    /reconcil|transition/i,
  );
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(store.listAttempts()[0]?.status, "submission_uncertain");
  store.close();
});

test("Store retry explicitly rejects uncertainty when the redundant DB guard is neutralized", async () => {
  const { store, claim } = await uncertainStore();
  store
    .raw()
    .exec("DROP TRIGGER applications_uncertain_retry_requires_reconciliation");

  assert.throws(() => store.retryAttempt(claim.applicationId), /reconcil/i);
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  assert.equal(store.listAttempts()[0]?.status, "submission_uncertain");
  store.close();
});

test("direct SQLite cannot insert forged receipt evidence", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-stage7-receipt-review-"),
  );
  const store = new Store(path.join(root, "jobscan.db"));
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: "c".repeat(64),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "synthetic-worker",
    leaseSeconds: 300,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
  })!;

  assert.throws(
    () =>
      store
        .raw()
        .prepare(
          "INSERT INTO application_receipts(attempt_id,application_id,receipt_hash,receipt_json,created_at) VALUES(?,?,?,?,?)",
        )
        .run(
          claim.attemptId,
          claim.applicationId,
          "f".repeat(64),
          JSON.stringify({ forged: true }),
          "2026-12-13T20:00:00.000Z",
        ),
    /validated receipt writer/i,
  );
  assert.equal(store.listApplications()[0]?.status, "applying");
  store.close();
});

test("claim atomically enforces maximum concurrency", async () => {
  const { store, claim } = await uncertainStore();
  store.reconcileNotSubmitted(claim.applicationId, claim.attemptId);
  const first = store.claimAttempt({
    worker: "synthetic-worker-2",
    leaseSeconds: 300,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    maxApplicationsPerDay: 5,
    maxConcurrent: 1,
    day: "2026-12-13",
    now: new Date("2026-12-13T21:00:00.000Z"),
  });
  assert.ok(first);

  const secondJob = {
    ...job,
    id: `${job.id}:two`,
    requisition: "SYN-STAGE7-2",
  };
  store.upsertJob(secondJob);
  const evaluation = store.recordEvaluation({
    job: secondJob,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "criteria-v1",
    jobContentHash: "d".repeat(64),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  assert.equal(
    store.claimAttempt({
      worker: "synthetic-worker-3",
      leaseSeconds: 300,
      applicantId: "synthetic-applicant",
      workflow: "greenhouse",
      resumeHash: "a".repeat(64),
      auditHash: "b".repeat(64),
      maxApplicationsPerDay: 5,
      maxConcurrent: 1,
      day: "2026-12-13",
      now: new Date("2026-12-13T21:00:01.000Z"),
    }),
    undefined,
  );
  store.close();
});
