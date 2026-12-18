import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  adapterReadinessSchema,
  detectionInputSchema,
  type AtsAdapter,
} from "../src/application/adapters/types.js";
import {
  AdapterDetectionError,
  AtsAdapterRegistry,
} from "../src/application/adapters/registry.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import { AtsApplicationEngine } from "../src/application/engine.js";

function adapter(id: string, match: boolean): AtsAdapter {
  return {
    id,
    readiness: {
      tier: "declared",
      evidence: ["contract-defined"],
      missingGates: ["fixture", "browser", "live-canary", "reconciliation"],
      operations: {
        detection: true,
        applicationSurface: false,
        targetVerification: false,
        controlNormalization: false,
        challengeClassification: false,
        submissionClassification: false,
        receiptObservation: false,
        reconciliation: false,
      },
    },
    async detect() {
      return { matched: match, confidence: match ? "url-and-dom" : "none", evidence: [] };
    },
    async locateApplication() {
      return { status: "unsupported", reason: "fixture" };
    },
    async verifyTarget() {
      return { status: "unsupported", reason: "fixture" };
    },
    async normalizeControls(controls) {
      return controls;
    },
    async classifyChallenge() {
      return { kind: "none" };
    },
    async classifySubmission() {
      return { kind: "not-submitted" };
    },
    async observeReceipt() {
      return undefined;
    },
    async reconcile() {
      return { status: "unsupported", reason: "fixture" };
    },
  };
}

const direct = {
  url: "https://boards.greenhouse.io/example/jobs/12345",
  dom: {
    frameUrls: [],
    markers: ["form#application", "meta:greenhouse"],
  },
};

test("adapter schemas are strict and Greenhouse exposes every observation-only operation", async () => {
  assert.throws(() => detectionInputSchema.parse({ ...direct, privateValue: "no" }), z.ZodError);
  assert.throws(
    () => adapterReadinessSchema.parse({ ...greenhouseAdapter.readiness, privateMetadata: {} }),
    z.ZodError,
  );
  assert.equal(greenhouseAdapter.id, "greenhouse");
  for (const operation of [
    "detect",
    "locateApplication",
    "verifyTarget",
    "normalizeControls",
    "classifyChallenge",
    "classifySubmission",
    "observeReceipt",
    "reconcile",
  ] as const) assert.equal(typeof greenhouseAdapter[operation], "function");
  assert.equal("transition" in greenhouseAdapter, false);
  assert.equal("store" in greenhouseAdapter, false);
  assert.equal(greenhouseAdapter.readiness.tier, "browser-exercised");
  assert.ok(greenhouseAdapter.readiness.missingGates.includes("live-receipt-canary"));
  assert.ok(greenhouseAdapter.readiness.missingGates.includes("authoritative-reconciliation"));
});

test("registry selects one bounded URL plus DOM match and fails closed otherwise", async () => {
  const registry = new AtsAdapterRegistry([greenhouseAdapter]);
  assert.equal((await registry.detect(direct)).adapter.id, "greenhouse");

  await assert.rejects(
    () => registry.detect({ url: "https://careers.example.test/jobs/123", dom: { frameUrls: [], markers: [] } }),
    (error: unknown) => error instanceof AdapterDetectionError && error.code === "unsupported",
  );

  const ambiguous = new AtsAdapterRegistry([adapter("one", true), adapter("two", true)]);
  await assert.rejects(
    () => ambiguous.detect(direct),
    (error: unknown) => error instanceof AdapterDetectionError && error.code === "ambiguous",
  );
});

test("Greenhouse detection supports canonical direct and embedded surfaces but rejects weak URL-only evidence", async () => {
  assert.equal((await greenhouseAdapter.detect(direct)).matched, true);
  assert.equal(
    (
      await greenhouseAdapter.detect({
        url: "https://careers.example.test/role",
        dom: {
          frameUrls: ["https://job-boards.greenhouse.io/embed/job_app?for=example&job_id=12345"],
          markers: ["iframe:greenhouse"],
        },
      })
    ).matched,
    true,
  );
  assert.equal(
    (
      await greenhouseAdapter.detect({
        url: "https://boards.greenhouse.io/example/jobs/12345",
        dom: { frameUrls: [], markers: [] },
      })
    ).matched,
    false,
  );
});

const expected = {
  company: "Example Robotics",
  title: "Director of Synthetic Systems",
  requisition: "EX-12345",
  canonicalUrl: "https://boards.greenhouse.io/example/jobs/12345",
};

const observed = {
  finalUrl: expected.canonicalUrl,
  company: expected.company,
  title: expected.title,
  requisition: expected.requisition,
  active: true,
  formPresent: true,
  applyControlPresent: true,
  surfaceKind: "direct" as const,
};

test("Greenhouse exact target verification accepts direct, embedded, and verified branded-wrapper targets", async () => {
  assert.equal((await greenhouseAdapter.verifyTarget(observed, expected)).status, "verified");
  for (const surfaceKind of ["embedded", "branded-wrapper"] as const)
    assert.equal(
      (
        await greenhouseAdapter.verifyTarget(
          {
            ...observed,
            finalUrl: "https://job-boards.greenhouse.io/example/jobs/12345",
            surfaceKind,
          },
          expected,
        )
      ).status,
      "verified",
    );
});

test("Greenhouse exact target verification fails closed on identity, activity, Apply control, and final-origin drift", async () => {
  const cases = [
    [{ ...observed, title: "Different role" }, "title"],
    [{ ...observed, company: "Different company" }, "company"],
    [{ ...observed, requisition: "EX-99999" }, "requisition"],
    [{ ...observed, active: false }, "archived"],
    [{ ...observed, applyControlPresent: false }, "Apply"],
    [{ ...observed, formPresent: false }, "form"],
    [{ ...observed, finalUrl: "https://careers.example.test/jobs/12345" }, "origin"],
    [{ ...observed, finalUrl: "https://job-boards.greenhouse.io/example/jobs/99999" }, "canonical"],
  ] as const;
  for (const [observation, message] of cases) {
    const result = await greenhouseAdapter.verifyTarget(observation, expected);
    assert.notEqual(result.status, "verified");
    assert.match("reason" in result ? result.reason : "", new RegExp(message, "i"));
  }
});

test("shared engine verifies target before allowing candidate-data entry", async () => {
  const events: string[] = [];
  const engine = new AtsApplicationEngine(new AtsAdapterRegistry([greenhouseAdapter]));
  const failed = await engine.prepare({
    detection: direct,
    expected,
    observeTarget: async () => ({ ...observed, title: "Drifted role" }),
    enterCandidateData: async () => events.push("entered"),
  });
  assert.equal(failed.status, "target-rejected");
  assert.deepEqual(events, []);

  const passed = await engine.prepare({
    detection: direct,
    expected,
    observeTarget: async () => observed,
    enterCandidateData: async () => events.push("entered"),
  });
  assert.equal(passed.status, "ready");
  assert.deepEqual(events, ["entered"]);
});
