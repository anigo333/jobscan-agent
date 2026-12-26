import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AtsAdapter, JobIdentity, PageClassificationObservation, ReceiptObservation, SubmitObservation } from "../src/application/adapters/types.js";
import { observeFinalSubmission, resetSubmissionObserverForTests } from "../src/application/submission-observer.js";
import { validateAuthoritativeReceipt, type ReceiptArtifact } from "../src/application/receipts.js";
import { Store } from "../src/store.js";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const target: JobIdentity = {
  company: "Synthetic Corp",
  title: "Synthetic Engineer",
  requisition: "SYN-6A",
  canonicalUrl: "https://apply.example.test/jobs/syn-6a",
};
const authority = { attemptId: "attempt-6a", leaseId: "lease-6a" };

function page(overrides: Partial<PageClassificationObservation> = {}): PageClassificationObservation {
  return {
    url: target.canonicalUrl,
    textSignals: [],
    formPresent: true,
    submitControlPresent: true,
    validationErrors: [],
    network: [],
    diagnostics: [],
    ...overrides,
  };
}

function adapter(receipt?: ReceiptObservation, mutate: Partial<AtsAdapter> = {}): AtsAdapter {
  return {
    id: "synthetic",
    readiness: {
      tier: "fixture-tested",
      evidence: ["synthetic-stage6a"],
      missingGates: ["live-canary"],
      operations: {
        detection: true, applicationSurface: true, targetVerification: true,
        controlNormalization: true, challengeClassification: true,
        submissionClassification: true, receiptObservation: true, reconciliation: false,
      },
    },
    async detect() { return { matched: true, confidence: "url-and-dom", evidence: ["synthetic"] }; },
    async locateApplication() { return { status: "located", url: target.canonicalUrl, kind: "direct", finalOrigin: "https://apply.example.test" }; },
    async verifyTarget() { return { status: "verified", identity: target, finalUrl: target.canonicalUrl }; },
    async normalizeControls(values) { return values; },
    async classifyChallenge(observation) {
      const signal = observation.textSignals.join(" ");
      if (/captcha/i.test(signal)) return { kind: "captcha" };
      if (/anti.?spam|428/i.test(signal)) return { kind: "anti_spam" };
      return { kind: "none" };
    },
    async classifySubmission(observation: SubmitObservation) {
      if (observation.challengeKind !== "none") return { kind: "rejected", reason: observation.challengeKind };
      if (!observation.submitActionObserved) return { kind: "not-submitted" };
      if (observation.formPresent || observation.submitControlPresent) return { kind: "uncertain", reason: "form remains" };
      return { kind: "receipt-candidate" };
    },
    async observeReceipt() { return receipt; },
    async reconcile() { return { status: "unsupported", reason: "synthetic" }; },
    ...mutate,
  };
}

const permissiveAdapter = (receipt?: ReceiptObservation) =>
  adapter(receipt, {
    async classifySubmission() {
      return { kind: "receipt-candidate" };
    },
  });

async function runObservation(options: {
  before?: PageClassificationObservation;
  after?: PageClassificationObservation;
  receipt?: ReceiptObservation;
  adapter?: AtsAdapter;
  authoritySequence?: Array<typeof authority | undefined>;
  signal?: AbortSignal;
}) {
  resetSubmissionObserverForTests();
  let clicks = 0;
  let snapshots = 0;
  let reserved = false;
  const sequence = [...(options.authoritySequence ?? [authority, authority, authority, authority, authority])];
  const result = await observeFinalSubmission({
    authority,
    reviewDigest: "a".repeat(64),
    verifyImmutableReview: async () => true,
    reserveFinalSubmit: async () => {
      if (reserved) return undefined;
      reserved = true;
      return "submit-action-1";
    },
    observeAuthority: async () => sequence.shift() ?? authority,
    observePage: async () => snapshots++ === 0 ? (options.before ?? page()) : (options.after ?? page({
      url: `${target.canonicalUrl}/confirmation`, formPresent: false, submitControlPresent: false,
      network: [{ method: "POST", redactedUrl: "https://apply.example.test/jobs/syn-6a/submit?[REDACTED]", status: 200 }],
    })),
    clickFinalSubmit: async () => { clicks += 1; },
    adapter: options.adapter ?? adapter(options.receipt),
    signal: options.signal,
    now: () => new Date("2026-12-19T14:00:00.000Z"),
  });
  return { result, clicks };
}

const exactReceipt: ReceiptObservation = {
  surface: "dedicated",
  confirmationText: "Application received by Synthetic Corp",
  receiptUrl: "https://apply.example.test/jobs/syn-6a/confirmation",
  company: target.company,
  role: target.title,
  requisition: target.requisition,
  canonicalUrl: target.canonicalUrl,
};

test("observer binds one final action and captures only bounded redacted transaction metadata", async () => {
  const { result, clicks } = await runObservation({ receipt: exactReceipt });
  assert.equal(result.status, "receipt_candidate");
  assert.equal(clicks, 1);
  if (result.status !== "receipt_candidate") return;
  assert.deepEqual(result.observation.finalPost, {
    status: 200,
    redactedUrl: "https://apply.example.test/jobs/syn-6a/submit?[REDACTED]",
  });
  assert.equal(JSON.stringify(result).includes("requestBody"), false);
  assert.equal(JSON.stringify(result).includes("responseBody"), false);
});

test("broad text, analytics 2xx, generic redirect, and final POST 2xx with form remaining never become receipt candidates", async () => {
  for (const [name, after] of [
    ["job-description-success", page({ textSignals: ["Successful candidates build systems"] })],
    ["analytics", page({ network: [{ method: "POST", redactedUrl: "https://analytics.example.test/event", status: 200 }] })],
    ["generic-redirect", page({ url: "https://apply.example.test/jobs" })],
    ["post-form-remains", page({ network: [{ method: "POST", redactedUrl: "https://apply.example.test/jobs/syn-6a/submit", status: 200 }] })],
  ] as const) {
    const { result } = await runObservation({
      after,
      receipt: exactReceipt,
      adapter: permissiveAdapter(exactReceipt),
    });
    assert.notEqual(result.status, "receipt_candidate", name);
  }
});

test("reCAPTCHA reload, HTTP 428, and anti-spam remain non-success", async () => {
  for (const [name, after] of [
    ["recaptcha", page({ textSignals: ["reCAPTCHA"], network: [{ method: "POST", redactedUrl: target.canonicalUrl, status: 200 }] })],
    ["428", page({ textSignals: ["HTTP 428 anti-spam"], network: [{ method: "POST", redactedUrl: target.canonicalUrl, status: 428 }] })],
  ] as const) {
    const { result } = await runObservation({ after, receipt: exactReceipt });
    assert.equal(result.status, "rejected", name);
  }
});

test("duplicate and concurrent final-submit calls execute the irreversible action once", async () => {
  resetSubmissionObserverForTests();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let clicks = 0;
  let reserved = false;
  const input = {
    authority,
    reviewDigest: "b".repeat(64),
    verifyImmutableReview: async () => true,
    reserveFinalSubmit: async () => {
      if (reserved) return undefined;
      reserved = true;
      return "submit-action-1";
    },
    observeAuthority: async () => authority,
    observePage: async () => page(),
    clickFinalSubmit: async () => { clicks += 1; await gate; },
    adapter: adapter(),
  };
  const first = observeFinalSubmission(input);
  while (clicks === 0) await new Promise((resolve) => setImmediate(resolve));
  const second = await observeFinalSubmission(input);
  release();
  await first;
  assert.equal(second.status, "duplicate_blocked");
  assert.equal(clicks, 1);
});

test("durable submit reservation prevents a duplicate action after process-local state resets", async () => {
  resetSubmissionObserverForTests();
  let reserved = false;
  let clicks = 0;
  let snapshots = 0;
  const input = {
    authority,
    reviewDigest: "b".repeat(64),
    verifyImmutableReview: async () => true,
    reserveFinalSubmit: async () => {
      if (reserved) return undefined;
      reserved = true;
      return "submit-action-1";
    },
    observeAuthority: async () => authority,
    observePage: async () =>
      snapshots++ % 2 === 0
        ? page()
        : page({ formPresent: false, submitControlPresent: false }),
    clickFinalSubmit: async () => { clicks += 1; },
    adapter: adapter(),
  };
  await observeFinalSubmission(input);
  resetSubmissionObserverForTests();
  const duplicate = await observeFinalSubmission(input);
  assert.equal(duplicate.status, "duplicate_blocked");
  assert.equal(clicks, 1);
});

test("stale authority and cancellation before or after awaited boundaries stop later actions", async () => {
  const stale = { attemptId: "other", leaseId: "other" };
  assert.equal((await runObservation({ authoritySequence: [stale] })).clicks, 0);
  const controller = new AbortController();
  const cancelling = adapter(undefined, {
    async classifySubmission() { controller.abort(); return { kind: "receipt-candidate" }; },
  });
  const { result } = await runObservation({ adapter: cancelling, signal: controller.signal });
  assert.equal(result.status, "cancelled");
});

test("authority change after adapter and browser awaits cannot produce a receipt candidate", async () => {
  const stale = { attemptId: "other", leaseId: "other" };
  const { result } = await runObservation({
    receipt: exactReceipt,
    authoritySequence: [authority, authority, authority, authority, stale],
  });
  assert.equal(result.status, "submission_uncertain");
});

async function artifact(root: string, name: string, value: string): Promise<ReceiptArtifact> {
  const file = path.join(root, name);
  const bytes = Buffer.from(value);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, bytes, { mode: 0o600 });
  const info = await lstat(file, { bigint: true });
  return {
    path: file,
    sha256: sha256(bytes),
    device: info.dev,
    inode: info.ino,
    createdNanoseconds: info.birthtimeNs,
    modifiedNanoseconds: info.mtimeNs,
    changedNanoseconds: info.ctimeNs,
  };
}

async function artifactMetadata(file: string): Promise<ReceiptArtifact> {
  const bytes = await readFile(file);
  const info = await lstat(file, { bigint: true });
  return {
    path: file,
    sha256: sha256(bytes),
    device: info.dev,
    inode: info.ino,
    createdNanoseconds: info.birthtimeNs,
    modifiedNanoseconds: info.mtimeNs,
    changedNanoseconds: info.ctimeNs,
  };
}

async function replaceWithDistinctFileIdentity(file: string): Promise<void> {
  const original = await open(file, "r");
  try {
    const bytes = await original.readFile();
    const before = await original.stat({ bigint: true });
    const replacement = `${file}.replacement`;
    await writeFile(replacement, bytes, { mode: 0o600, flag: "wx" });
    const distinct = await lstat(replacement, { bigint: true });
    assert.notDeepEqual(
      [distinct.dev, distinct.ino],
      [before.dev, before.ino],
      "replacement fixture must have a distinct filesystem identity",
    );
    await rename(replacement, file);
    const current = await lstat(file, { bigint: true });
    assert.deepEqual([current.dev, current.ino], [distinct.dev, distinct.ino]);
  } finally {
    await original.close();
  }
}

async function receiptFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage6a-receipt-"));
  const attemptDirectory = path.join(root, "applications", "synthetic-job", authority.attemptId);
  const reviewDigest = "a".repeat(64);
  return {
    root,
    attemptDirectory,
    reviewDigest,
    artifacts: {
      screenshot: await artifact(attemptDirectory, "screenshots/post-submit.png", "receipt screenshot"),
      review: await artifact(attemptDirectory, "pre-submit-review.json", `${JSON.stringify({ reviewDigest })}\n`),
      audit: await artifact(attemptDirectory, "audit.json", "redacted audit"),
      resume: await artifact(attemptDirectory, "resume.pdf", "exact resume"),
    },
  };
}

async function validateFixture(
  fixture: Awaited<ReturnType<typeof receiptFixture>>,
  overrides: Record<string, unknown> = {},
) {
  return validateAuthoritativeReceipt({
    expected: target,
    authority,
    observeAuthority: async () => authority,
    submission: submission(),
    receipt: exactReceipt,
    artifacts: fixture.artifacts,
    artifactBinding: {
      privateRoot: fixture.root,
      jobId: "synthetic-job",
      attemptId: authority.attemptId,
      reviewDigest: fixture.reviewDigest,
      auditHash: fixture.artifacts.audit.sha256,
      resumeHash: fixture.artifacts.resume.sha256,
    },
    ...overrides,
  } as Parameters<typeof validateAuthoritativeReceipt>[0]);
}

function submission(overrides: Record<string, unknown> = {}) {
  return {
    authority,
    reviewDigest: "a".repeat(64),
    submitActionId: "submit-action-1",
    submittedAt: "2026-12-19T14:00:00.000Z",
    initialUrl: target.canonicalUrl,
    finalUrl: exactReceipt.receiptUrl,
    formPresent: false,
    submitControlPresent: false,
    validationErrors: [],
    challengeKind: "none" as const,
    diagnostics: [],
    finalPost: { status: 200, redactedUrl: "https://apply.example.test/jobs/syn-6a/submit" },
    ...overrides,
  };
}

test("strict authority accepts only exact employer receipt surface with current authority and hash-valid artifacts", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture);
  assert.equal(result.status, "validated");
  if (result.status === "validated") {
    assert.equal(result.receipt.company, target.company);
    assert.equal(result.receipt.resumeHash, fixture.artifacts.resume.sha256);
  }
});

test("strict authority rejects aliased roles and wrong canonical attempt role paths", async () => {
  const aliased = await receiptFixture();
  const aliasResult = await validateFixture(aliased, {
    artifacts: {
      screenshot: aliased.artifacts.review,
      review: aliased.artifacts.review,
      audit: aliased.artifacts.review,
      resume: aliased.artifacts.review,
    },
  });
  assert.equal(aliasResult.status, "rejected", "one unrelated file cannot satisfy every role");

  const wrongRole = await receiptFixture();
  wrongRole.artifacts.screenshot = await artifact(
    wrongRole.attemptDirectory,
    "screenshots/unrelated.png",
    "receipt screenshot",
  );
  assert.equal((await validateFixture(wrongRole)).status, "rejected", "wrong role name must fail");

  const wrongAttempt = await receiptFixture();
  wrongAttempt.artifacts.audit = await artifact(
    path.join(wrongAttempt.root, "applications", "synthetic-job", "other-attempt"),
    "audit.json",
    "redacted audit",
  );
  assert.equal((await validateFixture(wrongAttempt)).status, "rejected", "wrong attempt path must fail");

  const hardLinked = await receiptFixture();
  await unlink(hardLinked.artifacts.audit.path);
  await link(hardLinked.artifacts.review.path, hardLinked.artifacts.audit.path);
  hardLinked.artifacts.review = await artifactMetadata(hardLinked.artifacts.review.path);
  hardLinked.artifacts.audit = await artifactMetadata(hardLinked.artifacts.audit.path);
  assert.equal(
    (await validateFixture(hardLinked, {
      artifactBinding: {
        privateRoot: hardLinked.root,
        jobId: "synthetic-job",
        attemptId: authority.attemptId,
        reviewDigest: hardLinked.reviewDigest,
        auditHash: hardLinked.artifacts.audit.sha256,
        resumeHash: hardLinked.artifacts.resume.sha256,
      },
    })).status,
    "rejected",
    "canonical role paths backed by one inode must fail",
  );
});

test("strict authority independently rejects a wrong canonical review path", async () => {
  const fixture = await receiptFixture();
  fixture.artifacts.review = await artifact(
    fixture.attemptDirectory,
    "review-copy.json",
    `${JSON.stringify({ reviewDigest: fixture.reviewDigest })}\n`,
  );

  assert.equal((await validateFixture(fixture)).status, "rejected");
});

test("strict authority independently rejects a wrong canonical resume path", async () => {
  const fixture = await receiptFixture();
  fixture.artifacts.resume = await artifact(
    fixture.attemptDirectory,
    "resume-copy.pdf",
    "exact resume",
  );

  assert.equal((await validateFixture(fixture)).status, "rejected");
});

test("strict authority independently binds audit hash to the persisted attempt", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    artifactBinding: {
      privateRoot: fixture.root,
      jobId: "synthetic-job",
      attemptId: authority.attemptId,
      reviewDigest: fixture.reviewDigest,
      auditHash: "b".repeat(64),
      resumeHash: fixture.artifacts.resume.sha256,
    },
  });

  assert.equal(result.status, "rejected");
});

test("strict authority independently binds resume hash to the persisted attempt", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    artifactBinding: {
      privateRoot: fixture.root,
      jobId: "synthetic-job",
      attemptId: authority.attemptId,
      reviewDigest: fixture.reviewDigest,
      auditHash: fixture.artifacts.audit.sha256,
      resumeHash: "b".repeat(64),
    },
  });

  assert.equal(result.status, "rejected");
});

test("strict authority independently binds artifact review digest to the submission", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    artifactBinding: {
      privateRoot: fixture.root,
      jobId: "synthetic-job",
      attemptId: authority.attemptId,
      reviewDigest: "b".repeat(64),
      auditHash: fixture.artifacts.audit.sha256,
      resumeHash: fixture.artifacts.resume.sha256,
    },
  });

  assert.equal(result.status, "rejected");
});

test("strict authority binds the observation digest to the persisted canonical review", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    submission: submission({ reviewDigest: "b".repeat(64) }),
  });
  assert.equal(result.status, "rejected");

  const wrongPersistedReview = await receiptFixture();
  wrongPersistedReview.artifacts.review = await artifact(
    wrongPersistedReview.attemptDirectory,
    "pre-submit-review.json",
    `${JSON.stringify({ reviewDigest: "b".repeat(64) })}\n`,
  );
  assert.equal(
    (await validateFixture(wrongPersistedReview)).status,
    "rejected",
    "hash-valid persisted review with another digest must fail",
  );
});

test("strict authority detects in-place mutation followed by same-byte restoration", async () => {
  const fixture = await receiptFixture();
  const original = await readFile(fixture.artifacts.review.path);
  await writeFile(fixture.artifacts.review.path, "different bytes");
  await writeFile(fixture.artifacts.review.path, original);
  assert.equal((await validateFixture(fixture)).status, "rejected");
});

test("receipt validator independently enforces form disappearance before generic page evidence", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    submission: submission({ formPresent: true, submitControlPresent: true }),
    receipt: { ...exactReceipt, surface: "page" },
  });
  assert.deepEqual(result, {
    status: "rejected",
    reason: "form or final submit control remains present",
  });
});

test("receipt authority rejects supporting evidence, unresolved gates, identity drift, and stale leases", async () => {
  const fixture = await receiptFixture();
  const cases = [
    ["broad success", { receipt: { ...exactReceipt, surface: "page" as const }, submission: submission({ formPresent: true, submitControlPresent: true }) }],
    ["broad success after form disappearance", { receipt: { ...exactReceipt, surface: "page" as const, confirmationText: "Thank you! Success!" }, submission: submission() }],
    ["confirmation email alone", { receipt: { ...exactReceipt, surface: "email" as never }, submission: submission() }],
    ["identity", { receipt: { ...exactReceipt, company: "Other Corp" }, submission: submission() }],
    ["missing company", { receipt: { ...exactReceipt, company: undefined }, submission: submission() }],
    ["validation", { receipt: exactReceipt, submission: submission({ validationErrors: ["required field"] }) }],
    ["challenge", { receipt: exactReceipt, submission: submission({ challengeKind: "captcha" }) }],
    ["stale", { receipt: exactReceipt, submission: submission(), observeAuthority: async () => ({ attemptId: "other", leaseId: "other" }) }],
  ] as const;
  for (const [name, mutation] of cases) {
    const result = await validateFixture(fixture, mutation);
    assert.equal(result.status, "rejected", name);
  }
});

test("unchanged artifacts validate while missing, replaced, hash-mismatched, symlinked, and path-swapped roles fail closed", async () => {
  assert.equal((await validateFixture(await receiptFixture())).status, "validated");
  for (const role of ["screenshot", "review", "audit", "resume"] as const) {
    for (const mutation of ["missing", "replaced", "hash", "symlink", "path-swap"] as const) {
      const fixture = await receiptFixture();
      const selected = fixture.artifacts[role];
      if (mutation === "missing") await unlink(selected.path);
      if (mutation === "replaced")
        await replaceWithDistinctFileIdentity(selected.path);
      if (mutation === "hash") await writeFile(selected.path, "changed");
      if (mutation === "symlink") {
        const target = `${selected.path}.target`;
        await writeFile(target, await readFile(selected.path), { mode: 0o600 });
        await unlink(selected.path);
        await symlink(target, selected.path);
      }
      if (mutation === "path-swap") {
        const other = fixture.artifacts[role === "review" ? "audit" : "review"];
        const temporary = `${selected.path}.swap`;
        await rename(selected.path, temporary);
        await rename(other.path, selected.path);
        await rename(temporary, other.path);
      }
      const result = await validateFixture(fixture);
      assert.equal(result.status, "rejected", `${role}-${mutation}`);
    }
  }
});

test("adapter observation can never declare submitted", async () => {
  const fixture = await receiptFixture();
  const result = await validateFixture(fixture, {
    receipt: { ...exactReceipt, submitted: true } as ReceiptObservation & { submitted: boolean },
  });
  assert.equal(result.status, "rejected");
});

test("only a validated strict receipt with the current worker and lease can persist submitted", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage6a-store-"));
  const store = new Store(path.join(root, "jobscan.db"));
  const job = {
    id: "synthetic-job", provider: "synthetic", sourceKey: "synthetic",
    title: target.title, company: target.company, canonicalUrl: target.canonicalUrl,
    requisition: target.requisition, description: "Synthetic fixture only.",
    locations: [{ country: "US", remote: true }],
  };
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job, profileId: "synthetic-profile", profileVersion: 1,
    criteriaVersion: "synthetic-v1", jobContentHash: "c".repeat(64),
    decision: "eligible", reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "worker-current", leaseSeconds: 300,
    applicantId: "synthetic-applicant", workflow: "synthetic",
    resumeHash: "a".repeat(64), auditHash: "b".repeat(64),
  })!;
  const attemptDirectory = path.join(root, "applications", job.id, claim.attemptId);
  const reviewDigest = "d".repeat(64);
  const artifacts = {
    screenshot: await artifact(attemptDirectory, "screenshots/post-submit.png", "post submit"),
    review: await artifact(attemptDirectory, "pre-submit-review.json", `${JSON.stringify({ reviewDigest })}\n`),
    audit: await artifact(attemptDirectory, "audit.json", "attempt audit"),
    resume: await artifact(attemptDirectory, "resume.pdf", "attempt resume"),
  };
  store.raw().prepare("UPDATE application_attempts SET resume_hash=?,audit_hash=? WHERE attempt_id=?")
    .run(artifacts.resume.sha256, artifacts.audit.sha256, claim.attemptId);
  const strict = await validateAuthoritativeReceipt({
    expected: target,
    authority: { attemptId: claim.attemptId, leaseId: claim.leaseId },
    observeAuthority: async () => ({ attemptId: claim.attemptId, leaseId: claim.leaseId }),
    submission: submission({ authority: { attemptId: claim.attemptId, leaseId: claim.leaseId }, reviewDigest }),
    receipt: exactReceipt, artifacts,
    artifactBinding: {
      privateRoot: root, jobId: job.id, attemptId: claim.attemptId, reviewDigest,
      auditHash: artifacts.audit.sha256, resumeHash: artifacts.resume.sha256,
    },
  });
  assert.equal(strict.status, "validated");
  if (strict.status !== "validated") return;

  assert.throws(() => store.recordValidatedReceipt({
    ...claim, worker: "worker-stale", receipt: strict.receipt,
    receiptHash: strict.receipt.receiptHash,
  }), /authority|lease|worker/i);
  assert.equal(store.listApplications()[0]?.status, "applying");

  store.raw().prepare("UPDATE applications SET worker=? WHERE id=?")
    .run("worker-stale", claim.applicationId);
  assert.throws(() => store.recordValidatedReceipt({
    ...claim, worker: "worker-stale", receipt: strict.receipt,
    receiptHash: strict.receipt.receiptHash,
  }), /authority|lease|worker/i);
  store.raw().prepare("UPDATE applications SET worker=? WHERE id=?")
    .run(claim.worker, claim.applicationId);

  store.raw().prepare("UPDATE application_attempts SET lease_id=? WHERE attempt_id=?")
    .run("wrong-lease", claim.attemptId);
  assert.throws(() => store.recordValidatedReceipt({
    ...claim, receipt: strict.receipt, receiptHash: strict.receipt.receiptHash,
  }), /authority|lease/i);
  store.raw().prepare("UPDATE application_attempts SET lease_id=? WHERE attempt_id=?")
    .run(claim.leaseId, claim.attemptId);

  store.recordValidatedReceipt({
    ...claim, receipt: strict.receipt, receiptHash: strict.receipt.receiptHash,
  });
  assert.equal(store.listApplications()[0]?.status, "submitted");
  assert.equal(store.listAttempts()[0]?.status, "submitted");
  store.close();
});

test("reconciliation persists a strict receipt only for exact uncertain worker and lease authority", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage6b-reconcile-store-"));
  const store = new Store(path.join(root, "jobscan.db"));
  const job = {
    id: "synthetic-job-reconcile", provider: "synthetic", sourceKey: "synthetic",
    title: target.title, company: target.company, canonicalUrl: target.canonicalUrl,
    requisition: target.requisition, description: "Synthetic fixture only.",
    locations: [{ country: "US", remote: true }],
  };
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job, profileId: "synthetic-profile", profileVersion: 1,
    criteriaVersion: "synthetic-v1", jobContentHash: "c".repeat(64),
    decision: "eligible", reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "worker-current", leaseSeconds: 1,
    applicantId: "synthetic-applicant", workflow: "synthetic",
    resumeHash: "a".repeat(64), auditHash: "b".repeat(64),
    now: new Date("2026-12-19T14:00:00.000Z"),
  })!;
  const attemptDirectory = path.join(root, "applications", job.id, claim.attemptId);
  const reviewDigest = "d".repeat(64);
  const artifacts = {
    screenshot: await artifact(attemptDirectory, "screenshots/post-submit.png", "post submit"),
    review: await artifact(attemptDirectory, "pre-submit-review.json", `${JSON.stringify({ reviewDigest })}\n`),
    audit: await artifact(attemptDirectory, "audit.json", "attempt audit"),
    resume: await artifact(attemptDirectory, "resume.pdf", "attempt resume"),
  };
  store.raw().prepare("UPDATE application_attempts SET resume_hash=?,audit_hash=? WHERE attempt_id=?")
    .run(artifacts.resume.sha256, artifacts.audit.sha256, claim.attemptId);
  const strict = await validateAuthoritativeReceipt({
    expected: target,
    authority: { attemptId: claim.attemptId, leaseId: claim.leaseId },
    observeAuthority: async () => ({ attemptId: claim.attemptId, leaseId: claim.leaseId }),
    submission: submission({ authority: { attemptId: claim.attemptId, leaseId: claim.leaseId }, reviewDigest }),
    receipt: exactReceipt, artifacts,
    artifactBinding: {
      privateRoot: root, jobId: job.id, attemptId: claim.attemptId, reviewDigest,
      auditHash: artifacts.audit.sha256, resumeHash: artifacts.resume.sha256,
    },
  });
  assert.equal(strict.status, "validated");
  if (strict.status !== "validated") return;
  assert.equal(store.recoverExpired(new Date("2026-12-19T14:00:02.000Z")), 1);

  const persist = (worker: string, leaseId: string) => store.recordReconciledValidatedReceipt({
    applicationId: claim.applicationId,
    attemptId: claim.attemptId,
    worker,
    leaseId,
    receipt: strict.receipt,
    receiptHash: strict.receipt.receiptHash,
  });
  assert.throws(() => persist("worker-stale", claim.leaseId), /authority/i);
  assert.throws(() => persist(claim.worker, "lease-stale"), /authority/i);
  assert.equal(store.listApplications()[0]?.status, "submission_uncertain");
  persist(claim.worker, claim.leaseId);
  assert.equal(store.listApplications()[0]?.status, "submitted");
  assert.equal(store.listAttempts()[0]?.status, "submitted");
  assert.throws(() => persist(claim.worker, claim.leaseId), /authority/i);
  assert.equal(
    Number((store.raw().prepare("SELECT count(*) AS n FROM application_receipts").get() as { n: number }).n),
    1,
  );
  store.close();
});
