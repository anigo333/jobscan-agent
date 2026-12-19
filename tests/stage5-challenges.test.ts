import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    rediscover: async () => undefined,
    revalidate: async () => true,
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

test("decide rejects stale authority before callbacks or retry-budget mutation", async () => {
  const { store, claim } = await claimedStore();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 7,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  store.raw().prepare("UPDATE applications SET worker='replacement-worker' WHERE id=?").run(claim.applicationId);
  let adapterCalls = 0;
  await assert.rejects(() => engine.decide({
    authority: claim,
    adapter: {
      ...greenhouseAdapter,
      async classifyChallenge(observation) {
        adapterCalls += 1;
        return greenhouseAdapter.classifyChallenge(observation);
      },
    },
    sessionHandle: "stale-session",
    screenshotPath: "screenshots/stale.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    signal: new AbortController().signal,
    rediscover: async () => assert.fail("stale authority reached rediscovery"),
    revalidate: async () => assert.fail("stale authority reached revalidation"),
  }), /worker authority mismatch/i);
  assert.equal(adapterCalls, 0);
  const progress = store.raw().prepare("SELECT count(*) AS n FROM application_challenge_progress").get() as { n: number };
  assert.equal(progress.n, 0);
  store.close();
});

test("decide rechecks authority after every nested await", async () => {
  for (const boundary of ["adapter", "provider", "consumer"] as const) {
    const { store, claim } = await claimedStore();
    let providerCalls = 0;
    let consumerCalls = 0;
    let recoveryCalls = 0;
    const consumeChallengeRecovery = store.consumeChallengeRecovery.bind(store);
    store.consumeChallengeRecovery = (input) => {
      recoveryCalls += 1;
      return consumeChallengeRecovery(input);
    };
    const expire = () => store.raw().prepare("UPDATE applications SET lease_until='2000-01-01T00:00:00.000Z' WHERE id=?").run(claim.applicationId);
    const engine = new ChallengeEngine(store, {
      maxRediscoveryAttempts: 1,
      verificationCodeProvider: {
        async waitForCode() {
          providerCalls += 1;
          if (boundary === "provider") expire();
          return { status: "received", code: "synthetic-boundary-code" };
        },
      },
    });
    await assert.rejects(() => engine.decide({
      authority: claim,
      adapter: {
        ...greenhouseAdapter,
        async classifyChallenge(observation) {
          const result = await greenhouseAdapter.classifyChallenge(observation);
          if (boundary === "adapter") expire();
          return result;
        },
      },
      sessionHandle: "boundary-session",
      screenshotPath: "screenshots/boundary.png",
      completedControls: [],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
      signal: new AbortController().signal,
      consumeVerificationCode: async () => {
        consumerCalls += 1;
        if (boundary === "consumer") expire();
      },
    }), /lease expired/i);
    assert.equal(providerCalls, boundary === "adapter" ? 0 : 1);
    assert.equal(consumerCalls, boundary === "consumer" ? 1 : 0);
    assert.equal(recoveryCalls, 0);
    assert.equal(store.getChallengeHandoff(claim.applicationId), undefined);
    store.close();
  }
});

for (const recovery of ["reset", "verification_code"] as const) {
  for (const dimension of ["attempt", "lease", "worker", "status", "expiry", "session"] as const) {
    test(`${recovery} recovery leaves its durable budget unchanged when ${dimension} authority changes during the external await`, async () => {
      const { store, claim } = await claimedStore();
      const mutable = {
        sessionHandle: "race-session",
      };
      assert.equal(store.consumeChallengeRecovery({
        ...claim,
        kind: recovery === "reset" ? "verification_code" : "reset",
      }), true);
      store.raw().prepare(
        "UPDATE application_challenge_progress SET updated_at='2000-01-01T00:00:00.000Z' WHERE application_id=? AND attempt_id=?",
      ).run(claim.applicationId, claim.attemptId);
      const progress = () => store.raw().prepare(
        "SELECT attempt_id,application_id,reset_recoveries,verification_code_recoveries,updated_at FROM application_challenge_progress ORDER BY attempt_id",
      ).all();
      const before = progress();
      const mutateAuthority = () => {
        switch (dimension) {
          case "attempt":
            store.raw().prepare("UPDATE applications SET attempt_id='00000000-0000-4000-8000-000000000005' WHERE id=?").run(claim.applicationId);
            break;
          case "lease":
            store.raw().prepare("UPDATE applications SET lease_id='replacement-lease' WHERE id=?").run(claim.applicationId);
            break;
          case "worker":
            store.raw().prepare("UPDATE applications SET worker='replacement-worker' WHERE id=?").run(claim.applicationId);
            break;
          case "status":
            store.raw().prepare("UPDATE applications SET status='failed_retryable' WHERE id=?").run(claim.applicationId);
            store.raw().prepare("UPDATE application_attempts SET status='failed_retryable' WHERE attempt_id=?").run(claim.attemptId);
            break;
          case "expiry":
            store.raw().prepare("UPDATE applications SET lease_until='2000-01-01T00:00:00.000Z' WHERE id=?").run(claim.applicationId);
            store.raw().prepare("UPDATE application_attempts SET lease_until='2000-01-01T00:00:00.000Z' WHERE attempt_id=?").run(claim.attemptId);
            break;
          case "session":
            mutable.sessionHandle = "replacement-session";
            break;
        }
      };
      let revalidations = 0;
      const engine = new ChallengeEngine(store, {
        maxRediscoveryAttempts: 1,
        verificationCodeProvider: {
          async waitForCode() {
            return { status: "received", code: "synthetic-race-code" };
          },
        },
      });
      await assert.rejects(() => engine.decide({
        authority: claim,
        adapter: greenhouseAdapter,
        get sessionHandle() { return mutable.sessionHandle; },
        screenshotPath: "screenshots/race.png",
        completedControls: [],
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        observation: recovery === "reset"
          ? { ...base, formReset: true, textSignals: ["CAPTCHA solved"] }
          : { ...base, tokenPresent: true, textSignals: ["verification code"] },
        signal: new AbortController().signal,
        rediscover: async () => { mutateAuthority(); },
        revalidate: async () => { revalidations += 1; return true; },
        consumeVerificationCode: async () => { mutateAuthority(); },
      }), /authority|expired/i);
      assert.equal(revalidations, 0);
      assert.deepEqual(progress(), before);
      store.close();
    });
  }
}

test("an in-flight recovery reservation prevents a concurrent external action", async () => {
  const { store, claim } = await claimedStore();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let rediscoveries = 0;
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  const common = {
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "concurrent-session",
    screenshotPath: "screenshots/concurrent.png",
    completedControls: [] as string[],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    signal: new AbortController().signal,
    revalidate: async () => true,
  };
  const first = engine.decide({
    ...common,
    rediscover: async () => {
      rediscoveries += 1;
      started.resolve();
      await release.promise;
    },
  });
  await started.promise;
  assert.deepEqual(await engine.decide({
    ...common,
    rediscover: async () => { rediscoveries += 1; },
  }), { status: "automation_blocked", reason: "challenge reset recovery exhausted" });
  assert.equal(rediscoveries, 1);
  release.resolve();
  assert.deepEqual(await first, { status: "challenge_retry", rediscover: true, revalidate: true });
  store.close();
});

test("a pre-action reservation is durably replaced after restart and only the current token can start or finalize", async () => {
  const { file, store, claim } = await claimedStore();
  const abandoned = store.reserveChallengeRecovery({ ...claim, kind: "reset" });
  assert.equal(abandoned.status, "reserved");
  if (abandoned.status !== "reserved") assert.fail("reservation expected");
  store.close();

  const reopened = new Store(file);
  const replacement = reopened.reserveChallengeRecovery({ ...claim, kind: "reset" });
  assert.equal(replacement.status, "reserved");
  if (replacement.status !== "reserved") assert.fail("replacement reservation expected");
  assert.notEqual(replacement.token, abandoned.token);
  assert.equal(reopened.beginChallengeRecoveryAction({ ...claim, kind: "reset", token: abandoned.token }), false);
  assert.equal(reopened.beginChallengeRecoveryAction({ ...claim, kind: "reset", token: replacement.token }), true);
  assert.equal(reopened.finalizeChallengeRecovery({ ...claim, kind: "reset", token: abandoned.token }), false);
  assert.equal(reopened.finalizeChallengeRecovery({ ...claim, kind: "reset", token: replacement.token }), true);
  assert.equal(reopened.finalizeChallengeRecovery({ ...claim, kind: "reset", token: replacement.token }), false);
  reopened.close();
});

for (const method of ["begin", "finalize", "release"] as const) {
  for (const mismatch of ["token", "owner"] as const) {
    test(`${method} rejects a ${mismatch === "token" ? "current-owner wrong-token" : "stale-owner correct-token"} recovery reservation`, async () => {
      const { store, claim } = await claimedStore();
      const reservation = store.reserveChallengeRecovery({ ...claim, kind: "reset" });
      assert.equal(reservation.status, "reserved");
      if (reservation.status !== "reserved") assert.fail("reservation expected");
      if (method === "finalize")
        assert.equal(store.beginChallengeRecoveryAction({ ...claim, kind: "reset", token: reservation.token }), true);
      if (mismatch === "owner")
        store.raw().prepare(
          "UPDATE application_challenge_recovery_reservations SET owner='stale-owner' WHERE attempt_id=? AND kind='reset'",
        ).run(claim.attemptId);
      const token = mismatch === "token" ? "00000000-0000-4000-8000-000000000099" : reservation.token;
      const accepted = method === "begin"
        ? store.beginChallengeRecoveryAction({ ...claim, kind: "reset", token })
        : method === "finalize"
          ? store.finalizeChallengeRecovery({ ...claim, kind: "reset", token })
          : (store.releaseChallengeRecovery({ ...claim, kind: "reset", token }), false);
      if (method !== "release") assert.equal(accepted, false);
      const row = store.raw().prepare(
        "SELECT token,owner,phase FROM application_challenge_recovery_reservations WHERE attempt_id=? AND kind='reset'",
      ).get(claim.attemptId) as { token: string; owner: string; phase: string } | undefined;
      assert.ok(row);
      assert.equal(row.token, reservation.token);
      if (mismatch === "owner") assert.equal(row.owner, "stale-owner");
      assert.equal(row.phase, method === "finalize" ? "action_started" : "reserved");
      store.close();
    });
  }
}

for (const method of ["begin", "finalize", "release"] as const) {
  test(`${method} rejects the exact current recovery reservation in the wrong phase`, async () => {
    const { store, claim } = await claimedStore();
    const reservation = store.reserveChallengeRecovery({ ...claim, kind: "reset" });
    assert.equal(reservation.status, "reserved");
    if (reservation.status !== "reserved") assert.fail("reservation expected");
    const wrongPhase = method === "finalize" ? "reserved" : "action_started";
    store.raw().prepare(
      "UPDATE application_challenge_recovery_reservations SET phase=? WHERE attempt_id=? AND kind='reset'",
    ).run(wrongPhase, claim.attemptId);
    const accepted = method === "begin"
      ? store.beginChallengeRecoveryAction({ ...claim, kind: "reset", token: reservation.token })
      : method === "finalize"
        ? store.finalizeChallengeRecovery({ ...claim, kind: "reset", token: reservation.token })
        : (store.releaseChallengeRecovery({ ...claim, kind: "reset", token: reservation.token }), false);
    if (method !== "release") assert.equal(accepted, false);
    const retained = store.raw().prepare(
      "SELECT phase FROM application_challenge_recovery_reservations WHERE attempt_id=? AND kind='reset'",
    ).get(claim.attemptId) as { phase: string };
    assert.equal(retained.phase, wrongPhase);
    store.close();
  });
}

test("finalize retains an eligible action-started reservation when progress cannot commit", async () => {
  const { store, claim } = await claimedStore();
  const reservation = store.reserveChallengeRecovery({ ...claim, kind: "reset" });
  assert.equal(reservation.status, "reserved");
  if (reservation.status !== "reserved") assert.fail("reservation expected");
  assert.equal(store.beginChallengeRecoveryAction({ ...claim, kind: "reset", token: reservation.token }), true);
  store.raw().prepare("UPDATE application_challenge_progress SET reset_recoveries=-1 WHERE attempt_id=?").run(claim.attemptId);

  assert.equal(store.finalizeChallengeRecovery({ ...claim, kind: "reset", token: reservation.token }), false);
  const retained = store.raw().prepare(
    "SELECT token,phase FROM application_challenge_recovery_reservations WHERE attempt_id=? AND kind='reset'",
  ).get(claim.attemptId) as { token: string; phase: string };
  assert.equal(retained.token, reservation.token);
  assert.equal(retained.phase, "action_started");
  store.close();
});

test("negative challenge progress is never accepted as an available recovery budget", async () => {
  const { store, claim } = await claimedStore();
  assert.equal(store.consumeChallengeRecovery({ ...claim, kind: "reset" }), true);
  store.raw().prepare(
    "UPDATE application_challenge_progress SET reset_recoveries=-1 WHERE attempt_id=?",
  ).run(claim.attemptId);
  assert.deepEqual(store.reserveChallengeRecovery({ ...claim, kind: "reset" }), { status: "blocked" });
  const reservations = store.raw().prepare(
    "SELECT count(*) AS n FROM application_challenge_recovery_reservations WHERE attempt_id=? AND kind='reset'",
  ).get(claim.attemptId) as { n: number };
  assert.equal(reservations.n, 0);
  store.close();
});

for (const legacyKind of ["reset", "verification_code"] as const) {
  test(`legacy ${legacyKind} negative recovery migrates to durable uncertainty without another external action`, async () => {
    const { file, store, claim } = await claimedStore();
    const negativeColumn = legacyKind === "reset" ? "reset_recoveries" : "verification_code_recoveries";
    const otherColumn = legacyKind === "reset" ? "verification_code_recoveries" : "reset_recoveries";
    store.raw().prepare(
      `INSERT INTO application_challenge_progress(attempt_id,application_id,reset_recoveries,verification_code_recoveries,updated_at)
       VALUES(?,?,0,0,'2000-01-01T00:00:00.000Z')`,
    ).run(claim.attemptId, claim.applicationId);
    store.raw().prepare(
      `UPDATE application_challenge_progress SET ${negativeColumn}=-1,${otherColumn}=1 WHERE attempt_id=?`,
    ).run(claim.attemptId);
    store.raw().exec("DROP TABLE application_challenge_recovery_reservations");
    store.close();

    let callbacks = 0;
    for (let reopen = 0; reopen < 2; reopen += 1) {
      const migrated = new Store(file);
      const progress = migrated.raw().prepare(
        "SELECT reset_recoveries,verification_code_recoveries,updated_at FROM application_challenge_progress WHERE attempt_id=?",
      ).get(claim.attemptId) as Record<string, number | string>;
      assert.equal(progress[negativeColumn], 0);
      assert.equal(progress[otherColumn], 1);
      assert.equal(progress.updated_at, "2000-01-01T00:00:00.000Z");
      const negatives = migrated.raw().prepare(
        "SELECT count(*) AS n FROM application_challenge_progress WHERE reset_recoveries<0 OR verification_code_recoveries<0",
      ).get() as { n: number };
      assert.equal(negatives.n, 0);
      const marker = migrated.raw().prepare(
        "SELECT application_id,kind,phase FROM application_challenge_recovery_reservations WHERE attempt_id=?",
      ).get(claim.attemptId) as { application_id: number; kind: string; phase: string };
      assert.equal(marker.application_id, claim.applicationId);
      assert.equal(marker.kind, legacyKind);
      assert.equal(marker.phase, "action_started");
      assert.equal(migrated.consumeChallengeRecovery({ ...claim, kind: legacyKind }), false);
      const engine = new ChallengeEngine(migrated, {
        maxRediscoveryAttempts: 1,
        verificationCodeProvider: {
          async waitForCode() { return { status: "received", code: "synthetic-legacy-code" }; },
        },
      });
      const result = await engine.decide({
        authority: claim,
        adapter: greenhouseAdapter,
        sessionHandle: "legacy-unknown",
        screenshotPath: "screenshots/legacy.png",
        completedControls: [],
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        observation: legacyKind === "reset"
          ? { ...base, formReset: true, textSignals: ["CAPTCHA solved"] }
          : { ...base, tokenPresent: true, textSignals: ["verification code"] },
        signal: new AbortController().signal,
        rediscover: async () => { callbacks += 1; },
        revalidate: async () => { callbacks += 1; return true; },
        consumeVerificationCode: async () => { callbacks += 1; },
      });
      assert.equal(result.status, "submission_uncertain");
      assert.equal(callbacks, 0);
      migrated.close();
    }
  });
}

test("restart retries a crash before action but fails closed after an action starts", async () => {
  const before = await claimedStore();
  const preAction = before.store.reserveChallengeRecovery({ ...before.claim, kind: "reset" });
  assert.equal(preAction.status, "reserved");
  before.store.close();
  const beforeRestart = new Store(before.file);
  let beforeCallbacks = 0;
  const beforeResult = await new ChallengeEngine(beforeRestart, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  }).decide({
    authority: before.claim,
    adapter: greenhouseAdapter,
    sessionHandle: "pre-action-restart",
    screenshotPath: "screenshots/pre-action.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    signal: new AbortController().signal,
    rediscover: async () => { beforeCallbacks += 1; },
    revalidate: async () => true,
  });
  assert.equal(beforeResult.status, "challenge_retry");
  assert.equal(beforeCallbacks, 1);
  beforeRestart.close();

  const after = await claimedStore();
  let afterCallbacks = 0;
  const crashing = new ChallengeEngine(after.store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  await assert.rejects(() => crashing.decide({
    authority: after.claim,
    adapter: greenhouseAdapter,
    sessionHandle: "post-action-restart",
    screenshotPath: "screenshots/post-action.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    signal: new AbortController().signal,
    rediscover: async () => {
      afterCallbacks += 1;
      throw new Error("synthetic crash after external success");
    },
    revalidate: async () => true,
  }), /synthetic crash/);
  assert.equal(afterCallbacks, 1);
  after.store.close();
  const afterRestart = new Store(after.file);
  const blocked = await new ChallengeEngine(afterRestart, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  }).decide({
    authority: after.claim,
    adapter: greenhouseAdapter,
    sessionHandle: "post-action-restart",
    screenshotPath: "screenshots/post-action.png",
    completedControls: [],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    signal: new AbortController().signal,
    rediscover: async () => { afterCallbacks += 1; },
    revalidate: async () => true,
  });
  assert.deepEqual(blocked, {
    status: "submission_uncertain",
    reason: "challenge reset recovery action outcome is uncertain",
  });
  assert.equal(afterCallbacks, 1);
  afterRestart.close();
});

test("legacy recovery consumption cannot mutate or bypass a durable reservation", async () => {
  const { store, claim } = await claimedStore();
  const reservation = store.reserveChallengeRecovery({ ...claim, kind: "verification_code" });
  assert.equal(reservation.status, "reserved");
  assert.equal(store.consumeChallengeRecovery({ ...claim, kind: "verification_code" }), false);
  const row = store.raw().prepare(
    "SELECT verification_code_recoveries FROM application_challenge_progress WHERE attempt_id=?",
  ).get(claim.attemptId) as { verification_code_recoveries: number };
  assert.equal(row.verification_code_recoveries, 0);
  const concurrent = store.reserveChallengeRecovery({ ...claim, kind: "verification_code" });
  assert.equal(concurrent.status, "blocked");
  if (reservation.status !== "reserved") assert.fail("reservation expected");
  assert.equal(store.beginChallengeRecoveryAction({ ...claim, kind: "verification_code", token: reservation.token }), true);
  assert.equal(store.consumeChallengeRecovery({ ...claim, kind: "verification_code" }), false);
  store.close();
});

test("resume rejects expired or session-mutated authority before or between callbacks", async () => {
  for (const boundary of ["before", "rediscover", "revalidate"] as const) {
    const { store, claim } = await claimedStore();
    const engine = new ChallengeEngine(store, {
      maxRediscoveryAttempts: 1,
      verificationCodeProvider: new NoneVerificationCodeProvider(),
    });
    await engine.decide({
      authority: claim,
      adapter: greenhouseAdapter,
      sessionHandle: "bound-session",
      screenshotPath: "screenshots/bound.png",
      completedControls: [],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      observation: { ...base, textSignals: ["Sign in required"] },
      signal: new AbortController().signal,
    });
    const mutate = () => store.raw().prepare(
      boundary === "before"
        ? "UPDATE application_challenge_handoffs SET expires_at='2000-01-01T00:00:00.000Z' WHERE application_id=?"
        : "UPDATE application_challenge_handoffs SET session_handle='mutated-session' WHERE application_id=?",
    ).run(claim.applicationId);
    if (boundary === "before") mutate();
    const callbacks: string[] = [];
    await assert.rejects(() => engine.resume({
      authority: claim,
      sessionHandle: "bound-session",
      signal: new AbortController().signal,
      rediscover: async () => {
        callbacks.push("rediscover");
        if (boundary === "rediscover") mutate();
      },
      revalidate: async () => {
        callbacks.push("revalidate");
        if (boundary === "revalidate") mutate();
        return true;
      },
    }), boundary === "before" ? /handoff expired/i : /session authority mismatch/i);
    assert.deepEqual(callbacks, boundary === "before" ? [] : boundary === "rediscover" ? ["rediscover"] : ["rediscover", "revalidate"]);
    assert.equal(store.listApplications()[0]?.status, "needs_human");
    store.close();
  }
});

test("reset and verification-code recovery are durably bounded and reset cannot skip revalidation", async () => {
  const { store, claim } = await claimedStore();
  let providerCalls = 0;
  let consumed = 0;
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 99,
    verificationCodeProvider: {
      async waitForCode() {
        providerCalls += 1;
        return { status: "received", code: "synthetic-once" };
      },
    },
  });
  const common = {
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "bounded-recovery",
    screenshotPath: "screenshots/bounded-recovery.png",
    completedControls: [] as string[],
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    signal: new AbortController().signal,
  };
  await assert.rejects(() => engine.decide({
    ...common,
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
  }), /rediscovery and revalidation callbacks are required/i);
  const resetEvents: string[] = [];
  assert.deepEqual(await engine.decide({
    ...common,
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    rediscover: async () => { resetEvents.push("rediscover"); },
    revalidate: async () => { resetEvents.push("revalidate"); return true; },
  }), { status: "challenge_retry", rediscover: true, revalidate: true });
  assert.deepEqual(resetEvents, ["rediscover", "revalidate"]);
  assert.deepEqual(await engine.decide({
    ...common,
    observation: { ...base, formReset: true, textSignals: ["CAPTCHA solved"] },
    rediscover: async () => assert.fail("exhausted reset reached rediscovery"),
    revalidate: async () => assert.fail("exhausted reset reached revalidation"),
  }), { status: "automation_blocked", reason: "challenge reset recovery exhausted" });

  const verificationArgs = {
    ...common,
    observation: { ...base, tokenPresent: true, textSignals: ["verification code"] },
    consumeVerificationCode: async () => { consumed += 1; },
  };
  assert.equal((await engine.decide(verificationArgs)).status, "challenge_retry");
  assert.deepEqual(await engine.decide(verificationArgs), {
    status: "automation_blocked",
    reason: "verification code recovery exhausted",
  });
  assert.equal(providerCalls, 2);
  assert.equal(consumed, 1);
  store.close();
});

test("needs-human handoff preserves its lease through the exact expiry boundary", async () => {
  const { store, claim } = await claimedStore();
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const engine = new ChallengeEngine(store, {
    maxRediscoveryAttempts: 1,
    verificationCodeProvider: new NoneVerificationCodeProvider(),
  });
  await engine.decide({
    authority: claim,
    adapter: greenhouseAdapter,
    sessionHandle: "long-handoff",
    screenshotPath: "screenshots/long.png",
    completedControls: [],
    expiresAt,
    observation: { ...base, textSignals: ["Sign in required"] },
    signal: new AbortController().signal,
  });
  const application = store.raw().prepare("SELECT lease_until FROM applications WHERE id=?").get(claim.applicationId) as { lease_until: string };
  const attempt = store.raw().prepare("SELECT lease_until FROM application_attempts WHERE attempt_id=?").get(claim.attemptId) as { lease_until: string };
  assert.equal(application.lease_until, expiresAt);
  assert.equal(attempt.lease_until, expiresAt);
  assert.doesNotThrow(() => store.assertLiveChallengeAuthority({
    ...claim,
    sessionHandle: "long-handoff",
    permittedStatuses: ["needs_human"],
    requireHandoff: true,
    now: new Date(new Date(expiresAt).getTime() - 1),
  }));
  assert.throws(() => store.assertLiveChallengeAuthority({
    ...claim,
    sessionHandle: "long-handoff",
    permittedStatuses: ["needs_human"],
    requireHandoff: true,
    now: new Date(expiresAt),
  }), /handoff expired/i);
  store.close();
});

test("legacy identity migration installs Stage 5 schema before returning", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-stage5-legacy-"));
  const file = path.join(root, "jobscan.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE jobs(id TEXT PRIMARY KEY,provider TEXT NOT NULL,source_key TEXT NOT NULL,title TEXT NOT NULL,company TEXT NOT NULL,canonical_url TEXT NOT NULL,requisition TEXT,description TEXT NOT NULL,locations_json TEXT NOT NULL,posted_at TEXT,compensation_json TEXT,active INTEGER NOT NULL DEFAULT 1,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL);
    CREATE TABLE evaluations(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,criteria_version TEXT NOT NULL,decision TEXT NOT NULL,reasons_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE applications(job_id TEXT PRIMARY KEY,status TEXT NOT NULL,worker TEXT,lease_until TEXT,attempt_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,evidence_path TEXT,reason TEXT,updated_at TEXT NOT NULL,submitted_at TEXT);
    CREATE TABLE events(id INTEGER PRIMARY KEY,job_id TEXT NOT NULL,type TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE source_health(source_key TEXT PRIMARY KEY,provider TEXT NOT NULL,status TEXT NOT NULL,row_count INTEGER NOT NULL DEFAULT 0,latency_ms INTEGER NOT NULL DEFAULT 0,warning TEXT,last_success TEXT,updated_at TEXT NOT NULL);
  `);
  legacy.close();
  const migrated = new Store(file);
  const columns = (table: string) => (migrated.raw().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(({ name }) => name);
  assert.ok(columns("applications").includes("lease_id"));
  assert.ok(columns("application_attempts").includes("lease_id"));
  assert.ok(columns("application_challenge_progress").includes("verification_code_recoveries"));
  assert.ok(columns("application_challenge_handoffs").includes("session_handle"));
  migrated.close();
});