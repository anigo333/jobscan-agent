import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { NormalizedJob } from "../src/sources.js";
import { Store } from "../src/store.js";

const job: NormalizedJob = {
  id: "greenhouse:synthetic:atomicity",
  provider: "greenhouse",
  sourceKey: "synthetic",
  title: "Synthetic Engineer",
  company: "Synthetic Corp",
  canonicalUrl: "https://example.test/jobs/atomicity",
  requisition: "SYN-ATOMIC",
  description: "Synthetic fixture only.",
  locations: [{ country: "US", remote: true }],
};

test("attempt finalization rolls back the application when attempt persistence fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-attempt-atomicity-"));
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
    worker: "worker-a",
    leaseSeconds: 300,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
  })!;
  store.raw().exec(`
    CREATE TRIGGER synthetic_attempt_finalization_failure
    BEFORE UPDATE OF status ON application_attempts
    WHEN OLD.status='applying' AND NEW.status='failed_terminal'
    BEGIN SELECT RAISE(ABORT,'synthetic attempt persistence failure'); END;
  `);

  assert.throws(
    () =>
      store.finishAttempt(claim.applicationId, "failed_terminal", {
        worker: claim.worker,
        attemptId: claim.attemptId,
        reason: "synthetic failure",
      }),
    /synthetic attempt persistence failure/i,
  );
  assert.equal(store.listApplications()[0]?.status, "applying");
  assert.equal(store.listAttempts()[0]?.status, "applying");
  store.close();
});
