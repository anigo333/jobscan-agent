import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AtsAdapter, JobIdentity, PageClassificationObservation, ReceiptObservation, SubmitObservation } from "../src/application/adapters/types.js";
import { observeFinalSubmission, resetSubmissionObserverForTests } from "../src/application/submission-observer.js";
import { validateAuthoritativeReceipt, type ReceiptArtifact } from "../src/application/receipts.js";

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
  await writeFile(file, bytes, { mode: 0o600 });
  const info = await lstat(file, { bigint: true });
  return {
    path: file,
    sha256: sha256(bytes),
    device: info.dev,
    inode: info.ino,
    createdNanoseconds: info.birthtimeNs,
  };
}

async function receiptFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage6a-receipt-"));
  return {
    root,
    artifacts: {
      screenshot: await artifact(root, "receipt.png", "receipt screenshot"),
      review: await artifact(root, "pre-submit-review.json", "immutable review"),
      audit: await artifact(root, "audit.json", "redacted audit"),
      resume: await artifact(root, "resume.pdf", "exact resume"),
    },
  };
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
  const result = await validateAuthoritativeReceipt({
    expected: target,
    authority,
    observeAuthority: async () => authority,
    submission: submission(),
    receipt: exactReceipt,
    artifacts: fixture.artifacts,
  });
  assert.equal(result.status, "validated");
  if (result.status === "validated") {
    assert.equal(result.receipt.company, target.company);
    assert.equal(result.receipt.resumeHash, fixture.artifacts.resume.sha256);
  }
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
    const result = await validateAuthoritativeReceipt({ expected: target, authority, observeAuthority: async () => authority, artifacts: fixture.artifacts, ...mutation });
    assert.equal(result.status, "rejected", name);
  }
});

test("missing, replaced, and hash-mismatched screenshot/review/audit/resume artifacts fail closed", async () => {
  for (const role of ["screenshot", "review", "audit", "resume"] as const) {
    for (const mutation of ["missing", "replaced", "hash"] as const) {
      const fixture = await receiptFixture();
      const selected = fixture.artifacts[role];
      if (mutation === "missing") await unlink(selected.path);
      if (mutation === "replaced") {
        const bytes = await readFile(selected.path);
        await unlink(selected.path);
        await writeFile(selected.path, bytes, { mode: 0o600 });
      }
      if (mutation === "hash") await writeFile(selected.path, "changed");
      const result = await validateAuthoritativeReceipt({
        expected: target, authority, observeAuthority: async () => authority,
        submission: submission(), receipt: exactReceipt, artifacts: fixture.artifacts,
      });
      assert.equal(result.status, "rejected", `${role}-${mutation}`);
    }
  }
});

test("adapter observation can never declare submitted", async () => {
  const fixture = await receiptFixture();
  const result = await validateAuthoritativeReceipt({
    expected: target, authority, observeAuthority: async () => authority,
    submission: submission(),
    receipt: { ...exactReceipt, submitted: true } as ReceiptObservation & { submitted: boolean },
    artifacts: fixture.artifacts,
  });
  assert.equal(result.status, "rejected");
});
