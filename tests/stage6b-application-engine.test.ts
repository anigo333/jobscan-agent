import assert from "node:assert/strict";
import test from "node:test";
import type { AtsAdapter } from "../src/application/adapters/types.js";
import { AtsAdapterRegistry } from "../src/application/adapters/registry.js";
import {
  AtsApplicationEngine,
  type ApplicationEngineOperations,
} from "../src/application/engine.js";
import type { WorkflowContext } from "../src/application/workflow.js";

const context: WorkflowContext = {
  applicationId: 7,
  attemptId: "attempt-stage6b",
  applicantId: "synthetic-applicant",
  profileId: "synthetic-profile",
  profileVersion: 1,
  workflow: "ats-neutral",
  jobContentHash: "a".repeat(64),
  resumeHash: "b".repeat(64),
  auditHash: "c".repeat(64),
  job: {
    id: "synthetic-job",
    provider: "synthetic-provider",
    sourceKey: "synthetic",
    title: "Synthetic Engineer",
    company: "Synthetic Corp",
    requisition: "SYN-6B",
    canonicalUrl: "https://apply.example.test/jobs/SYN-6B",
    description: "Synthetic fixture only.",
    locations: [{ country: "US", remote: true }],
  },
};

function adapter(id = "synthetic-provider"): AtsAdapter {
  return {
    id,
    readiness: {
      tier: "fixture-tested",
      evidence: ["synthetic"],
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
    async detect() { return { matched: true, confidence: "url-and-dom", evidence: ["synthetic"] }; },
    async locateApplication(input) { return { status: "located", url: input.url, kind: "direct", finalOrigin: new URL(input.url).origin }; },
    async verifyTarget(observation, expected) {
      return observation.finalUrl === expected.canonicalUrl
        ? { status: "verified", identity: expected, finalUrl: observation.finalUrl }
        : { status: "mismatch", reason: "target mismatch" };
    },
    async normalizeControls(controls) { return controls; },
    async classifyChallenge() { return { kind: "none" }; },
    async classifySubmission() { return { kind: "receipt-candidate" }; },
    async observeReceipt() {
      return {
        surface: "dedicated",
        receiptUrl: "https://apply.example.test/jobs/SYN-6B/receipt",
        company: "Synthetic Corp",
        role: "Synthetic Engineer",
        requisition: "SYN-6B",
        canonicalUrl: context.job.canonicalUrl,
        confirmationText: "Synthetic Corp received Synthetic Engineer SYN-6B",
      };
    },
    async reconcile() { return { status: "unresolved", reason: "unused" }; },
  };
}

function operations(events: string[]): ApplicationEngineOperations {
  const step = <T>(name: string, value: T) => async () => { events.push(name); return value; };
  return {
    applicationsEnabled: true,
    heartbeat: step("heartbeat", undefined),
    open: step("open", { sessionHandle: "fixture-session" }),
    navigate: step("navigate", undefined),
    detection: step("detection", { url: context.job.canonicalUrl, dom: { frameUrls: [], markers: ["synthetic"] } }),
    observeTarget: step("target-observation", {
      finalUrl: context.job.canonicalUrl,
      company: context.job.company,
      title: context.job.title,
      requisition: context.job.requisition!,
      active: true,
      formPresent: true,
      applyControlPresent: true,
      surfaceKind: "direct" as const,
    }),
    discover: step("discover", ["controls"]),
    plan: step("plan", ["plan"]),
    execute: step("execute", { status: "executed" as const }),
    upload: step("upload", { status: "uploaded" as const }),
    validate: step("validate", { status: "validated" as const }),
    bindReview: step("review", { digest: "d".repeat(64) }),
    handleChallenge: step("challenge", { status: "continue" as const }),
    submit: step("submit", {
      status: "receipt_candidate" as const,
      page: {
        url: "https://apply.example.test/jobs/SYN-6B/receipt",
        textSignals: ["Synthetic Corp received Synthetic Engineer SYN-6B"],
        formPresent: false,
        submitControlPresent: false,
      },
      observation: { authority: { attemptId: context.attemptId, leaseId: "lease-stage6b" } },
    }),
    persistArtifacts: step("persist", { status: "persisted" as const }),
    validateReceipt: step("strict-receipt", { status: "rejected" as const, reason: "synthetic strict validator proof" }),
    close: step("close", undefined),
  };
}

function nonHeartbeat(events: string[]) {
  return events.filter((event) => event !== "heartbeat");
}

test("one ATS-neutral production engine performs every operation in fail-closed order", async () => {
  const events: string[] = [];
  const engine = new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), operations(events));
  const result = await engine.execute(context, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: "submission_uncertain", reason: "synthetic strict validator proof" });
  assert.deepEqual(nonHeartbeat(events), [
    "open", "navigate", "detection", "target-observation", "challenge", "discover", "plan",
    "execute", "upload", "validate", "review", "submit",
    "persist", "strict-receipt", "close",
  ]);
});

test("shared engine is adapter-neutral and never selects from context.job.provider", async () => {
  const events: string[] = [];
  const selected = adapter("selected-by-detection");
  const engine = new AtsApplicationEngine(new AtsAdapterRegistry([selected]), operations(events));
  const result = await engine.execute(context, { signal: new AbortController().signal });
  assert.equal(result.status, "submission_uncertain");
  assert.ok(events.includes("discover"));
});

test("abort after every externally awaited seam prevents every later action and still closes", async (t) => {
  const seams = [
    ["open", "open"], ["navigate", "navigate"], ["detection", "detection"],
    ["target-observation", "observeTarget"], ["discover", "discover"], ["plan", "plan"],
    ["execute", "execute"], ["upload", "upload"], ["validate", "validate"],
    ["review", "bindReview"], ["challenge", "handleChallenge"], ["submit", "submit"],
    ["persist", "persistArtifacts"], ["strict-receipt", "validateReceipt"],
  ] as const;
  for (const [seam, operation] of seams) await t.test(seam, async () => {
    const events: string[] = [];
    const controller = new AbortController();
    const ops = operations(events);
    const original = ops[operation] as (...args: unknown[]) => Promise<unknown>;
    (ops as unknown as Record<string, unknown>)[operation] = async (...args: unknown[]) => {
      const value = await original(...args);
      controller.abort(new Error(`cancelled after ${seam}`));
      return value;
    };
    const result = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), ops)
      .execute(context, { signal: controller.signal });
    assert.notEqual(result.status, "strict_receipt");
    assert.equal(events.at(-1), "close");
    const position = nonHeartbeat(events).indexOf(seam);
    assert.deepEqual(nonHeartbeat(events).slice(position + 1), ["close"]);
  });
});

test("durable same-session handoff is the only outcome that preserves the browser", async () => {
  const handoffEvents: string[] = [];
  const handoff = operations(handoffEvents);
  handoff.handleChallenge = async () => {
    handoffEvents.push("challenge");
    return { status: "needs_human", reason: "synthetic handoff", durable: true };
  };
  const handoffResult = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), handoff)
    .execute(context, { signal: new AbortController().signal });
  assert.equal(handoffResult.status, "needs_human");
  assert.equal(handoffEvents.includes("close"), false);

  const blockedEvents: string[] = [];
  const blocked = operations(blockedEvents);
  blocked.handleChallenge = async () => ({ status: "automation_blocked", reason: "not durable" });
  const blockedResult = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), blocked)
    .execute(context, { signal: new AbortController().signal });
  assert.equal(blockedResult.status, "automation_blocked");
  assert.equal(blockedEvents.at(-1), "close");
});

test("unknown engine exceptions are non-success and close the browser", async () => {
  const events: string[] = [];
  const ops = operations(events);
  ops.execute = async () => { events.push("execute"); throw new Error("synthetic unknown failure"); };
  const result = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), ops)
    .execute(context, { signal: new AbortController().signal });
  assert.deepEqual(result, { status: "failed_terminal", reason: "synthetic unknown failure" });
  assert.equal(events.at(-1), "close");
});

test("engine reconciliation accepts adapter evidence only through the shared strict validator", async () => {
  const events: string[] = [];
  const ops = operations(events);
  ops.reconcile = async () => {
    events.push("adapter-reconcile");
    return {
      status: "submitted",
      receipt: (await adapter().observeReceipt({
        url: context.job.canonicalUrl,
        textSignals: [],
        formPresent: false,
        submitControlPresent: false,
      }))!,
      submission: { reconciled: true },
    };
  };
  ops.loadReconciliationArtifacts = async () => {
    events.push("load-artifacts");
    return { persisted: true };
  };
  const result = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), ops)
    .reconcile(context, {
      attemptId: context.attemptId,
      leaseId: "lease-stage6b",
      worker: "worker-stage6b",
    });
  assert.deepEqual(result, { status: "unresolved", reason: "synthetic strict validator proof" });
  assert.deepEqual(events, [
    "open",
    "detection",
    "adapter-reconcile",
    "load-artifacts",
    "strict-receipt",
    "close",
  ]);
});

test("engine reconciliation preserves proof-not-submitted and unresolved without receipt authority", async () => {
  for (const result of [
    { status: "not_submitted" as const },
    { status: "unresolved" as const, reason: "synthetic portal unavailable" },
  ]) {
    const events: string[] = [];
    const ops = operations(events);
    ops.reconcile = async () => result;
    ops.loadReconciliationArtifacts = async () => { throw new Error("must not load"); };
    const observed = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), ops)
      .reconcile(context, {
        attemptId: context.attemptId,
        leaseId: "lease-stage6b",
        worker: "worker-stage6b",
      });
    assert.deepEqual(observed, result);
    assert.deepEqual(events, ["open", "detection", "close"]);
  }
});

test("engine reconciliation opens and closes an isolated browser session without heartbeating an uncertain lease", async () => {
  const events: string[] = [];
  const ops = operations(events);
  ops.heartbeat = async () => {
    throw new Error("uncertain attempts have no active heartbeat authority");
  };
  ops.reconcile = async () => ({ status: "not_submitted" });
  ops.loadReconciliationArtifacts = async () => ({});
  const result = await new AtsApplicationEngine(
    new AtsAdapterRegistry([adapter()]),
    ops,
  ).reconcile(context, {
    attemptId: context.attemptId,
    leaseId: "lease-stage6b",
    worker: "worker-stage6b",
  });
  assert.deepEqual(result, { status: "not_submitted" });
  assert.deepEqual(events, ["open", "detection", "close"]);
});

test("stale reconciliation authority is rejected before adapter observation", async () => {
  const events: string[] = [];
  const ops = operations(events);
  ops.reconcile = async () => {
    events.push("adapter-reconcile");
    return { status: "not_submitted" };
  };
  ops.loadReconciliationArtifacts = async () => ({ persisted: true });
  const result = await new AtsApplicationEngine(new AtsAdapterRegistry([adapter()]), ops)
    .reconcile(context, {
      attemptId: "stale-attempt",
      leaseId: "stale-lease",
      worker: "stale-worker",
    });
  assert.deepEqual(result, { status: "unresolved", reason: "reconciliation attempt authority is stale" });
  assert.deepEqual(events, []);
});

test("abort during adapter receipt observation prevents artifact persistence and strict validation", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  const cancelling = adapter();
  cancelling.observeReceipt = async (observation) => {
    const receipt = await adapter().observeReceipt(observation);
    events.push("adapter-receipt");
    controller.abort();
    return receipt;
  };
  const result = await new AtsApplicationEngine(
    new AtsAdapterRegistry([cancelling]),
    operations(events),
  ).execute(context, { signal: controller.signal });
  assert.notEqual(result.status, "strict_receipt");
  assert.equal(events.includes("persist"), false);
  assert.equal(events.includes("strict-receipt"), false);
  assert.equal(events.at(-1), "close");
});

test("abort returned from an awaited seam prevents the next operation", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  const configured = operations(events);
  const engine = new AtsApplicationEngine(
    new AtsAdapterRegistry([adapter()]),
    {
      ...configured,
      heartbeat: async () => {
        if (events.includes("discover"))
          controller.abort("cancel-after-discovery");
        return configured.heartbeat(context);
      },
    },
  );
  const result = await engine.execute(context, { signal: controller.signal });
  assert.deepEqual(result, {
    status: "failed_terminal",
    reason: "workflow cancelled",
  });
  assert.equal(events.includes("plan"), false);
  assert.equal(events.at(-1), "close");
});

test("generic post-await abort guard stops a resolved operation without relying on another heartbeat", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  const configured = operations(events);
  configured.validateReceipt = async () => {
    events.push("strict-receipt");
    controller.abort("cancel-as-final-await-resolves");
    return { status: "rejected", reason: "must not become terminal retryable" };
  };
  const result = await new AtsApplicationEngine(
    new AtsAdapterRegistry([adapter()]),
    configured,
  ).execute(context, { signal: controller.signal });
  assert.deepEqual(result, {
    status: "submission_uncertain",
    reason: "workflow cancelled after final submit began",
  });
  assert.equal(events.at(-1), "close");
});

test("every failure after final submit begins remains uncertain", async (t) => {
  const cases = [
    ["rejected receipt", (ops: ApplicationEngineOperations) => {
      ops.validateReceipt = async () => ({ status: "rejected", reason: "strict receipt rejected" });
    }],
    ["unknown exception", (ops: ApplicationEngineOperations) => {
      ops.persistArtifacts = async () => { throw new Error("post-submit exploded"); };
    }],
    ["close error", (ops: ApplicationEngineOperations) => {
      ops.close = async () => { throw new Error("close failed"); };
    }],
  ] as const;
  for (const [name, configure] of cases) await t.test(name, async () => {
    const ops = operations([]);
    configure(ops);
    const result = await new AtsApplicationEngine(
      new AtsAdapterRegistry([adapter()]),
      ops,
    ).execute(context, { signal: new AbortController().signal });
    assert.equal(result.status, "submission_uncertain");
  });
});
