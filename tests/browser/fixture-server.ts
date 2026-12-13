import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createReceipt } from "../../src/application/receipts.js";
import { initHome } from "../../src/config.js";
import { ProfileStore } from "../../src/onboarding/profiles.js";
import { startLocalServer } from "../../src/server/index.js";
import { Store } from "../../src/store.js";

const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage8-browser-"));
await initHome(root);
const profiles = new ProfileStore(root);
profiles.create("review", "Synthetic Review Director");
const importPath = path.join(root, "synthetic-import.yaml");
await writeFile(
  importPath,
  `synthetic: true
facts:
  - id: accept-name
    field: identity.name
    value: Synthetic Accepted Name
  - id: edit-email
    field: identity.email
    value: before@example.test
  - id: reject-note
    field: profile.note
    value: Synthetic rejected note
`,
);
const stagedImport = await profiles.stageImport("review", importPath);
profiles.close();
const store = new Store(path.join(root, "jobscan.db"));
const job = {
  id: "fixture:greenhouse:stage8-browser",
  provider: "greenhouse",
  sourceKey: "fixture-board",
  title: "Synthetic Platform Director",
  company: "Example Test Company",
  canonicalUrl: "https://example.test/jobs/stage8-browser",
  requisition: "SYN-BROWSER-8",
  description: "Lead synthetic systems",
  locations: [{ country: "US", remote: true }],
};
store.upsertJob(job);
const evaluation = store.recordEvaluation({
  job,
  profileId: "synthetic-profile",
  profileVersion: 1,
  criteriaVersion: "criteria-stage8-browser",
  jobContentHash: "b".repeat(64),
  decision: "eligible",
  reasons: [{ code: "TITLE_INCLUDED", message: "Synthetic title matched" }],
});
store.queueEvaluation(evaluation.id);
const claim = store.claimAttempt({
  worker: "synthetic-browser-worker",
  leaseSeconds: 300,
  applicantId: "synthetic-browser-applicant",
  workflow: "greenhouse",
  resumeHash: "c".repeat(64),
  auditHash: "d".repeat(64),
});
if (!claim) throw new Error("synthetic browser attempt was not claimed");
store.finishAttempt(claim.applicationId, "automation_blocked", {
  worker: claim.worker,
  attemptId: claim.attemptId,
  reason: "synthetic authentication checkpoint",
});
const receiptJob = {
  ...job,
  id: "fixture:greenhouse:stage8-browser-receipt",
  canonicalUrl: "https://example.test/jobs/stage8-browser-receipt",
  requisition: "SYN-BROWSER-RECEIPT",
};
store.upsertJob(receiptJob);
const receiptEvaluation = store.recordEvaluation({
  job: receiptJob,
  profileId: "synthetic-profile",
  profileVersion: 1,
  criteriaVersion: "criteria-stage8-browser",
  jobContentHash: "e".repeat(64),
  decision: "eligible",
  reasons: [
    { code: "TITLE_INCLUDED", message: "Synthetic receipt title matched" },
  ],
});
store.queueEvaluation(receiptEvaluation.id);
const receiptClaim = store.claimAttempt({
  worker: "synthetic-receipt-worker",
  leaseSeconds: 300,
  applicantId: "synthetic-browser-applicant",
  workflow: "greenhouse",
  resumeHash: "f".repeat(64),
  auditHash: "a".repeat(64),
});
if (!receiptClaim) throw new Error("synthetic receipt attempt was not claimed");
const receipt = createReceipt(
  {
    schemaVersion: 1,
    jobId: receiptJob.id,
    applicantId: "synthetic-browser-applicant",
    profileId: "synthetic-profile",
    profileVersion: 1,
    attemptId: receiptClaim.attemptId,
    workflow: "greenhouse",
    company: receiptJob.company,
    role: receiptJob.title,
    requisition: receiptJob.requisition,
    canonicalUrl: receiptJob.canonicalUrl,
    jobContentHash: "e".repeat(64),
    resumeHash: "f".repeat(64),
    auditHash: "a".repeat(64),
  },
  {
    confirmationText: "synthetic validated receipt",
    submittedAt: "2026-12-13T20:00:00.000Z",
    receiptUrl: `${receiptJob.canonicalUrl}/confirmation`,
    screenshotPath: "/synthetic/receipt.png",
  },
);
const receiptHash = createHash("sha256")
  .update(JSON.stringify(receipt))
  .digest("hex");
store.recordValidatedReceipt({ ...receiptClaim, receipt, receiptHash });
const queuedJob = {
  ...job,
  id: "fixture:greenhouse:stage8-browser-queued",
  canonicalUrl: "https://example.test/jobs/stage8-browser-queued",
  requisition: "SYN-BROWSER-QUEUED",
};
store.upsertJob(queuedJob);
const queuedEvaluation = store.recordEvaluation({
  job: queuedJob,
  profileId: "synthetic-profile",
  profileVersion: 1,
  criteriaVersion: "criteria-stage8-browser",
  jobContentHash: "1".repeat(64),
  decision: "eligible",
  reasons: [
    { code: "TITLE_INCLUDED", message: "Synthetic queued title matched" },
  ],
});
store.queueEvaluation(queuedEvaluation.id);
store.close();

const service = await startLocalServer(root, {
  port: 0,
  authToken: "synthetic-browser-auth-token",
  diagnostics: async () => ({
    model: { ready: false, detail: "synthetic model unavailable" },
    browser: { ready: false, detail: "synthetic browser unavailable" },
    sources: { ready: false, detail: "no synthetic source connected" },
  }),
});
console.log(
  JSON.stringify({
    origin: `http://${service.host}:${service.port}`,
    token: service.authToken,
    root,
    receiptHash,
    importId: stagedImport.id,
  }),
);

const shutdown = () => void service.close().then(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
await new Promise(() => undefined);
