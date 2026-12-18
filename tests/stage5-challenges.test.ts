import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  ChallengeEngine,
  NoneVerificationCodeProvider,
  type ChallengeObservation,
} from "../src/application/challenges.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import { Store } from "../src/store.js";
import type { NormalizedJob } from "../src/sources.js";

const job: NormalizedJob = {
  id: "greenhouse:synthetic:stage5",
  provider: "greenhouse",
  sourceKey: "synthetic",
  title: "Synthetic Engineer",
  company: "Synthetic Corp",
  canonicalUrl: "https://boards.greenhouse.io/synthetic/jobs/stage5",
  requisition: "SYN-5",
  description: "Synthetic fixture",
  locations: ["Remote"],
  active: true,
};

async function claimedStore() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage5-"));
  const file = path.join(root, "jobscan.db");
  const store = new Store(file);
  store.upsertJob(job);
  const evaluation = store.recordEvaluation({
    job,
    profileId: "synthetic-profile",
    profileVersion: 1,
    criteriaVersion: "stage5",
    jobContentHash: "c".repeat(64),
    decision: "eligible",
    reasons: [],
  });
  store.queueEvaluation(evaluation.id);
  const claim = store.claimAttempt({
    worker: "stage5-worker",
    leaseSeconds: 300,
    applicantId: "synthetic-applicant",
    workflow: "greenhouse",
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
  })!;
  return { file, store, claim };
}

const base: ChallengeObservation = {
  url: "https://boards.greenhouse.io/synthetic/jobs/stage5",
  textSignals: [],
  formPresent: true,
  submitControlPresent: true,
  tokenPresent: false,
  applicationPostObserved: false,
  formReset: false,
  receiptVisible: false,
};

test("adapter observations classify every frozen challenge class without lifecycle authority", async () => {
  const signals = new Map([
    ["captcha", "CAPTCHA challenge"],
    ["authentication", "Sign in required"],
    ["verification_code", "Enter verification code"],
    ["signature", "Electronic signature required"],
    ["consent_legal", "Legal consent required"],
    ["anti_spam", "Anti-spam rejection"],
    ["unknown_required", "Required control is unsupported"],
  ] as const);
  for (const [kind, signal] of signals)
    assert.equal(
      (await greenhouseAdapter.classifyChallenge({ ...base, textSignals: [signal] })).kind,
      kind,
    );
  const forged = await greenhouseAdapter.classifyChallenge({
    ...base,
    textSignals: ["application submitted", "receipt validated"],
  });
  assert.deepEqual(forged, { kind: "none" });
  assert.equal("status" in forged, false);
});

test("durable handoff preserves same attempt, lease, session, URL, screenshot, controls, action, and expiry across restart", async () => {
  const { file, store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  const result = await engine.decide({
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "browser-session-synthetic",
    screenshotPath: "screenshots/challenge.png",
    completedControls: ["name:sha256:aaa", "resume:sha256:bbb"],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, textSignals: ["CAPTCHA challenge"] },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "needs_human");
  if (result.status !== "needs_human") assert.fail("handoff expected");
  assert.equal(result.handoff.attemptId, claim.attemptId);
  assert.equal(result.handoff.leaseId, claim.leaseId);
  assert.equal(result.handoff.sessionHandle, "browser-session-synthetic");
  assert.equal(result.handoff.url, base.url);
  assert.equal(result.handoff.screenshotPath, "screenshots/challenge.png");
  assert.deepEqual(result.handoff.completedControls, ["name:sha256:aaa", "resume:sha256:bbb"]);
  assert.match(result.handoff.requiredUserAction, /CAPTCHA/i);
  store.close();

  const reopened = new Store(file);
  assert.deepEqual(reopened.getChallengeHandoff(claim.applicationId), result.handoff);
  reopened.close();
});

test("resume retains exact authority and revalidates reset fields before continuation", async () => {
  const { store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  const handoff = await engine.decide({
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "same-session",
    screenshotPath: "screenshots/auth.png",
    completedControls: ["email:sha256:ccc"],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, textSignals: ["Sign in required"] },
    signal: new AbortController().signal,
  });
  assert.equal(handoff.status, "needs_human");
  const events: string[] = [];
  const resumed = await engine.resume({
    authority: claim,
    sessionHandle: "same-session",
    signal: new AbortController().signal,
    rediscover: async () => events.push("rediscover"),
    revalidate: async () => {
      events.push("revalidate");
      return true;
    },
  });
  assert.deepEqual(resumed, { status: "resumed" });
  assert.deepEqual(events, ["rediscover", "revalidate"]);
  assert.equal(store.listApplications()[0]?.status, "applying");
  const second = await claimedStore();
  const secondEngine = new ChallengeEngine(second.store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  await secondEngine.decide({
    authority: second.claim,
    adapter: greenhouseAdapter,
    sessionHandle: "second-session",
    screenshotPath: "screenshots/second.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, textSignals: ["Sign in required"] },
    signal: new AbortController().signal,
  });
  let staleAuthorityCallbacks = 0;
  await assert.rejects(
    () => secondEngine.resume({
      authority: { ...second.claim, attemptId: "00000000-0000-4000-8000-000000000000" },
      sessionHandle: "second-session",
      signal: new AbortController().signal,
      rediscover: async () => { staleAuthorityCallbacks += 1; },
      revalidate: async () => { staleAuthorityCallbacks += 1; return true; },
    }),
    /attempt.*authority/i,
  );
  await assert.rejects(
    () => secondEngine.resume({
      authority: { ...second.claim, leaseId: "stale-lease" },
      sessionHandle: "second-session",
      signal: new AbortController().signal,
      rediscover: async () => { staleAuthorityCallbacks += 1; },
      revalidate: async () => { staleAuthorityCallbacks += 1; return true; },
    }),
    /lease.*authority/i,
  );
  assert.equal(staleAuthorityCallbacks, 0);
  second.store.close();
  store.close();
});

test("bounded decision table never promotes observations, tokens, 2xx, or receipt candidates to submitted", async () => {
  const { store, claim } = await claimedStore();
  let providerCalls = 0;
  let consumed = 0;
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: {
      async waitForCode() {
        providerCalls += 1;
        return { status: "received", code: "synthetic-code-value" };
      },
    },
  });
  const common = {
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "bounded-session",
    screenshotPath: "screenshots/bounded.png",
    completedControls: [] as string[],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    signal: new AbortController().signal,
  };
  const verification = await engine.decide({
    ...common,
    observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
    consumeVerificationCode: async (code) => {
      assert.equal(code, "synthetic-code-value");
      consumed += 1;
    },
  });
  assert.deepEqual(verification, { status: "challenge_retry", rediscover: true, revalidate: true });
  assert.equal(providerCalls, 1);
  assert.equal(consumed, 1);
  const providerWithoutConsumer = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: {
      async waitForCode() {
        return { status: "received", code: "never-durable-code" };
      },
    },
  });
  const codeHandoff = await providerWithoutConsumer.decide({
    ...common,
    sessionHandle: "provider-no-consumer",
    observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
  });
  assert.equal(codeHandoff.status, "needs_human");
  assert.doesNotMatch(JSON.stringify(store.durableSnapshot()), /never-durable-code/);
  store.resumeChallengeHandoff({ ...claim, sessionHandle: "provider-no-consumer" });

  assert.deepEqual(
    await engine.decide({ ...common, observation: { ...base, textSignals: ["anti-spam rejection"] } }),
    { status: "failed_retryable", reason: "ATS anti-spam response" },
  );
  assert.deepEqual(
    await engine.decide({ ...common, observation: { ...base, applicationPostObserved: true, responseStatus: 200 } }),
    { status: "submission_uncertain", reason: "application POST succeeded but form remains without receipt" },
  );
  assert.deepEqual(
    await engine.decide({ ...common, observation: base }),
    { status: "automation_blocked", reason: "challenge token absent and application form remains" },
  );
  assert.deepEqual(
    await engine.decide({ ...common, observation: { ...base, formPresent: false, submitControlPresent: false, receiptVisible: true } }),
    { status: "receipt_candidate" },
  );
  assert.equal(store.listApplications()[0]?.status, "applying");
  const receiptCount = store.raw().prepare("SELECT count(*) AS n FROM application_receipts").get() as
    | { n: number }
    | undefined;
  assert.equal(receiptCount?.n, 0);
  store.close();
});

test("reset recovery is bounded to one rediscovery and revalidation across restart", async () => {
  const { file, store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  const args = {
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "reset-session",
    screenshotPath: "screenshots/reset.png",
    completedControls: [] as string[],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    signal: new AbortController().signal,
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
  };
  assert.deepEqual(await engine.decide(args), { status: "challenge_retry", rediscover: true, revalidate: true });
  store.close();
  const reopened = new Store(file);
  const restartedEngine = new ChallengeEngine(reopened, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  assert.deepEqual(await restartedEngine.decide(args), { status: "automation_blocked", reason: "challenge reset recovery exhausted" });
  reopened.close();
});

test("none provider creates same-session human handoff and codes are absent from durable diagnostics", async () => {
  const { store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  const result = await engine.decide({
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "code-session",
    screenshotPath: "screenshots/code.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "needs_human");
  assert.doesNotMatch(JSON.stringify(store.durableSnapshot()), /synthetic-code-value|verificationCode|"code"/i);
  store.close();
});

test("handoff persistence rejects raw completed-control values", async () => {
  const { store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  await assert.rejects(
    () => engine.decide({
      authority: claim,
      adapter: greenhouseAdapter,
      sessionHandle: "redaction-session",
      screenshotPath: "screenshots/redaction.png",
      completedControls: ["email:raw-candidate-value"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      observation: { ...base, textSignals: ["CAPTCHA challenge"] },
      signal: new AbortController().signal,
    }),
    /completed control references must be redacted/i,
  );
  assert.equal(store.getChallengeHandoff(claim.applicationId), undefined);
  store.close();
});

test("abort at adapter, provider, consumer, rediscovery, and revalidation awaits prevents later actions", async () => {
  for (const boundary of ["adapter", "provider", "consumer", "rediscover", "revalidate"] as const) {
    const { store, claim } = await claimedStore();
    const controller = new AbortController();
    const events: string[] = [];
    const adapter = {
      ...greenhouseAdapter,
      async classifyChallenge(observation: Parameters<typeof greenhouseAdapter.classifyChallenge>[0]) {
        events.push("adapter");
        if (boundary === "adapter") controller.abort();
        return greenhouseAdapter.classifyChallenge(observation);
      },
    };
    const engine = new ChallengeEngine(store, {
      maxRediscoveryAttempts: 1,
      verificationCodeProvider: {
        async waitForCode() {
          events.push("provider");
          if (boundary === "provider") controller.abort();
          return { status: "received", code: "never-persist-this" };
        },
      },
    });
    const result = await engine.decide({
      authority: claim,
      adapter,
      sessionHandle: "abort-session",
      screenshotPath: "screenshots/abort.png",
      completedControls: [],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
      signal: controller.signal,
      consumeVerificationCode: async () => {
        events.push("consumer");
        if (boundary === "consumer") controller.abort();
      },
    });
    if (["adapter", "provider", "consumer"].includes(boundary)) {
      assert.deepEqual(result, { status: "cancelled" });
      assert.equal(store.getChallengeHandoff(claim.applicationId), undefined);
    } else {
      await engine.decide({
        authority: claim,
        adapter: greenhouseAdapter,
        sessionHandle: "abort-session",
        screenshotPath: "screenshots/abort.png",
        completedControls: [],
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        observation: { ...base, textSignals: ["Sign in required"] },
        signal: new AbortController().signal,
      });
      const resumeController = new AbortController();
      const resumed = await engine.resume({
        authority: claim,
        sessionHandle: "abort-session",
        signal: resumeController.signal,
        rediscover: async () => {
          events.push("rediscover");
          if (boundary === "rediscover") resumeController.abort();
        },
        revalidate: async () => {
          events.push("revalidate");
          if (boundary === "revalidate") resumeController.abort();
          return true;
        },
      });
      assert.deepEqual(resumed, { status: "cancelled" });
      assert.equal(store.listApplications()[0]?.status, "needs_human");
      assert.deepEqual(
        events.filter((event) => event === "revalidate"),
        boundary === "rediscover" ? [] : ["revalidate"],
      );
    }
    store.close();
  }
});