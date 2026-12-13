import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Store } from "../src/store.js";
import type { NormalizedJob } from "../src/sources.js";

const job: NormalizedJob = {
  id: "greenhouse:demo:1",
  provider: "greenhouse",
  sourceKey: "demo",
  title: "Engineering Director",
  company: "Example Corp",
  canonicalUrl: "https://example.com/jobs/1",
  requisition: "REQ-1",
  description: "Lead systems",
  locations: [{ country: "US", remote: true }],
  postedAt: "2026-12-01T00:00:00Z",
};
async function store() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-db-"));
  return { root, db: new Store(path.join(root, "jobscan.db")) };
}

test("store persists jobs, frozen evaluation reasons and immutable events", async () => {
  const { root, db } = await store();
  db.upsertJob(job);
  db.recordEvaluation(job.id, "criteria-hash", "eligible", []);
  db.queue(job.id);
  db.close();
  const reopened = new Store(path.join(root, "jobscan.db"));
  assert.equal(reopened.getJob(job.id)?.title, job.title);
  assert.equal(reopened.listApplications()[0]?.status, "queued");
  assert.equal(reopened.events(job.id).length, 3);
  assert.throws(() =>
    reopened.raw().prepare("UPDATE events SET type=?").run("tampered"),
  );
  reopened.close();
});

test("atomic claim prevents duplicate workers and expired lease becomes uncertain", async () => {
  const { db } = await store();
  db.upsertJob(job);
  db.recordEvaluation(job.id, "v1", "eligible", []);
  db.queue(job.id);
  const a = db.claim("worker-a", 60, new Date("2026-12-07T10:00:00Z"));
  const b = db.claim("worker-b", 60, new Date("2026-12-07T10:00:00Z"));
  assert.equal(a?.jobId, job.id);
  assert.equal(b, undefined);
  db.recoverExpired(new Date("2026-12-07T10:02:00Z"));
  assert.equal(db.listApplications()[0]?.status, "submission_uncertain");
  db.close();
});

test("heartbeat cannot revive an expired lease", async () => {
  const { db } = await store();
  db.upsertJob(job);
  db.queue(job.id);
  const claim = db.claim("worker", 1, new Date("2020-01-01T00:00:00Z"))!;
  assert.throws(
    () => db.heartbeat(claim.applicationId, claim.worker, claim.attemptId, 60),
    /active lease not found/,
  );
  db.close();
});

test("submitted requires nonempty receipt and daily quota is enforced", async () => {
  const { root, db } = await store();
  db.upsertJob(job);
  db.recordEvaluation(job.id, "v1", "eligible", []);
  db.queue(job.id);
  const claim = db.claim("worker", 60)!;
  assert.throws(
    () =>
      db.finish(claim.applicationId, "submitted", {
        worker: claim.worker,
        attemptId: claim.attemptId,
      }),
    /receipt/i,
  );
  const receipt = path.join(root, "receipt.json");
  await writeFile(
    receipt,
    JSON.stringify({
      jobId: job.id,
      company: job.company,
      requisition: job.requisition,
      canonicalUrl: job.canonicalUrl,
      attemptId: claim.attemptId,
      confirmation: "ABC-123",
    }),
  );
  db.finish(claim.applicationId, "submitted", {
    evidencePath: receipt,
    worker: claim.worker,
    attemptId: claim.attemptId,
  });
  assert.ok(db.countSubmittedOn(new Date().toISOString().slice(0, 10)) >= 1);
  assert.equal(db.listApplications()[0]?.status, "submitted");
  assert.throws(
    () =>
      db.finish(claim.applicationId, "blocked", {
        worker: claim.worker,
        attemptId: claim.attemptId,
      }),
    /invalid application transition/,
  );
  assert.throws(
    () => db.retry(claim.applicationId),
    /invalid application transition/,
  );
  db.close();
});
