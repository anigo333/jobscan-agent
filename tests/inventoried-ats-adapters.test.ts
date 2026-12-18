import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ashbyAdapter } from "../src/application/adapters/ashby.js";
import { eightfoldAdapter } from "../src/application/adapters/eightfold.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import { leverAdapter } from "../src/application/adapters/lever.js";
import {
  inventoriedAdapters,
  inventoriedAtsRegistry,
} from "../src/application/adapters/inventoried.js";
import { ripplingAdapter } from "../src/application/adapters/rippling.js";
import { smartRecruitersAdapter } from "../src/application/adapters/smartrecruiters.js";
import type {
  DetectionInput,
  JobIdentity,
} from "../src/application/adapters/types.js";
import { workableAdapter } from "../src/application/adapters/workable.js";
import { AtsApplicationEngine } from "../src/application/engine.js";
import { discoverNormalizedControls } from "../src/application/forms/discovery.js";
import type { BrowserTransport } from "../src/browser/runtime.js";
import type { PageControlObservation } from "../src/browser/transport-protocol.js";

const fixtureRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "ats",
);
const providers = [
  "ashby",
  "lever",
  "workable",
  "smartrecruiters",
  "eightfold",
  "rippling",
] as const;
const adapters = {
  ashby: ashbyAdapter,
  lever: leverAdapter,
  workable: workableAdapter,
  smartrecruiters: smartRecruitersAdapter,
  eightfold: eightfoldAdapter,
  rippling: ripplingAdapter,
} as const;

type Fixture = Readonly<{
  detection: DetectionInput;
  applicationUrl: string;
  expected: JobIdentity;
  control: PageControlObservation;
  expectedTier: "fixture-tested";
}>;

async function fixture(provider: (typeof providers)[number]): Promise<Fixture> {
  return JSON.parse(
    await readFile(path.join(fixtureRoot, provider, "mechanics.json"), "utf8"),
  ) as Fixture;
}

function observed(expected: JobIdentity) {
  return {
    finalUrl: expected.canonicalUrl,
    company: expected.company,
    title: expected.title,
    requisition: expected.requisition,
    active: true,
    formPresent: true,
    applyControlPresent: true,
    surfaceKind: "direct" as const,
  };
}

function transportFor(control: PageControlObservation): BrowserTransport {
  return {
    backend: "playwright",
    async navigate() {},
    async waitFor() {},
    async fill() {},
    async select() {},
    async check() {},
    async upload() {},
    async click() {},
    async snapshot() {
      throw new Error("not used");
    },
    async screenshot() {
      throw new Error("not used");
    },
    async close() {},
    async discoverControls() {
      return [control];
    },
  };
}

test("inventoried registry contains only proven ATS adapters at evidence-bounded tiers", () => {
  assert.deepEqual(
    inventoriedAdapters.map(({ id }) => id),
    [
      "greenhouse",
      "ashby",
      "lever",
      "workable",
      "smartrecruiters",
      "eightfold",
      "rippling",
    ],
  );
  assert.equal(inventoriedAdapters.includes(greenhouseAdapter), true);
  assert.equal(greenhouseAdapter.readiness.tier, "browser-exercised");
  for (const adapter of inventoriedAdapters) {
    assert.notEqual(adapter.readiness.tier, "live-canary");
    assert.notEqual(adapter.readiness.tier, "production-ready");
    for (const gate of [
      "stage4-field-execution",
      "stage4-upload-readback",
      "stage4-required-field-validation",
      "live-receipt-canary",
      "authoritative-reconciliation",
    ])
      assert.ok(
        adapter.readiness.missingGates.includes(gate),
        `${adapter.id} missing ${gate}`,
      );
    assert.deepEqual(adapter.readiness.operations, {
      detection: true,
      applicationSurface: true,
      targetVerification: true,
      controlNormalization: true,
      challengeClassification: true,
      submissionClassification: true,
      receiptObservation: false,
      reconciliation: false,
    });
    assert.equal("profile" in adapter, false);
    assert.equal("answers" in adapter, false);
    assert.equal("store" in adapter, false);
    assert.equal("transition" in adapter, false);
    assert.equal("receiptAuthority" in adapter, false);
  }
  assert.equal(
    inventoriedAdapters.some(({ id }) =>
      ["workday", "oracle", "generic", "roblox", "netflix"].includes(id),
    ),
    false,
  );
});

test("every inventoried fixture exercises bounded detection, surface location, target verification, and shared prepare seam", async () => {
  for (const provider of providers) {
    const data = await fixture(provider);
    const adapter = adapters[provider];
    assert.equal(adapter.readiness.tier, data.expectedTier);
    assert.equal((await adapter.detect(data.detection)).matched, true);
    assert.equal(
      (
        await adapter.detect({
          ...data.detection,
          dom: { frameUrls: [], markers: [] },
        })
      ).matched,
      false,
      `${provider} must reject URL-only evidence`,
    );
    const surface = await adapter.locateApplication(data.detection);
    assert.equal(surface.status, "located");
    if (surface.status === "located")
      assert.equal(surface.url, data.applicationUrl);
    assert.equal(
      (await adapter.verifyTarget(observed(data.expected), data.expected))
        .status,
      "verified",
    );
    assert.notEqual(
      (
        await adapter.verifyTarget(
          { ...observed(data.expected), requisition: "WRONG" },
          data.expected,
        )
      ).status,
      "verified",
    );

    let entered = false;
    const result = await new AtsApplicationEngine(
      inventoriedAtsRegistry,
    ).prepare({
      detection: data.detection,
      expected: data.expected,
      observeTarget: async () => observed(data.expected),
      enterCandidateData: async () => {
        entered = true;
      },
    });
    assert.equal(result.status, "ready");
    assert.equal(entered, true);
    if (result.status === "ready") assert.equal(result.adapter.id, provider);
  }
});

test("provider control mechanics run through shared discovery while execution gates remain absent", async () => {
  const normalized = new Map<
    string,
    Awaited<ReturnType<typeof discoverNormalizedControls>>[number]
  >();
  for (const provider of providers) {
    const data = await fixture(provider);
    const controls = await discoverNormalizedControls(
      transportFor(data.control),
      adapters[provider],
    );
    assert.equal(controls.length, 1);
    normalized.set(provider, controls[0]!);
  }
  assert.equal(normalized.get("ashby")?.semantic, "communication");
  assert.equal(normalized.get("ashby")?.visible, false);
  assert.equal(normalized.get("lever")?.semantic, "submit");
  assert.equal(normalized.get("workable")?.widget, "react-select");
  assert.equal(normalized.get("smartrecruiters")?.widget, "react-select");
  assert.equal(normalized.get("eightfold")?.optionScope, "aria-controls");
  assert.equal(normalized.get("rippling")?.semantic, "communication");
  assert.equal(normalized.get("rippling")?.groupId, "sms-updates");
});

test("challenge, submission, receipt, and reconciliation classifications remain typed and fail closed", async () => {
  for (const provider of providers) {
    const adapter = adapters[provider];
    const base = {
      url: (await fixture(provider)).applicationUrl,
      textSignals: [] as string[],
      formPresent: true,
      submitControlPresent: true,
    };
    assert.equal(
      (
        await adapter.classifyChallenge({
          ...base,
          textSignals: ["captcha challenge"],
        })
      ).kind,
      "captcha",
    );
    assert.equal(
      (
        await adapter.classifyChallenge({
          ...base,
          textSignals: ["sign in required"],
        })
      ).kind,
      "authentication",
    );
    assert.equal(
      (
        await adapter.classifyChallenge({
          ...base,
          textSignals: ["legal attestation required"],
        })
      ).kind,
      "consent_legal",
    );
    assert.equal(
      (await adapter.classifySubmission({ ...base, submitClicked: false }))
        .kind,
      "not-submitted",
    );
    assert.equal(
      (
        await adapter.classifySubmission({
          ...base,
          submitClicked: true,
          textSignals: ["anti-spam rejection"],
        })
      ).kind,
      "rejected",
    );
    const candidate = await adapter.classifySubmission({
      ...base,
      submitClicked: true,
      formPresent: false,
      submitControlPresent: false,
      textSignals: ["application received"],
    });
    assert.equal(candidate.kind, "receipt-candidate");
    assert.equal(await adapter.observeReceipt(base), undefined);
    assert.equal(
      (
        await adapter.reconcile({
          expected: (await fixture(provider)).expected,
          observation: base,
        })
      ).status,
      "unsupported",
    );
  }
});

test("unknown and ambiguous inventoried ATS detection fail closed", async () => {
  await assert.rejects(
    () =>
      inventoriedAtsRegistry.detect({
        url: "https://careers.example.test/jobs/UNKNOWN-1",
        dom: { frameUrls: [], markers: ["application"] },
      }),
    /unsupported ATS/,
  );
  const ashby = await fixture("ashby");
  await assert.rejects(
    () =>
      inventoriedAtsRegistry.detect({
        url: ashby.detection.url,
        dom: {
          frameUrls: ["https://jobs.lever.example.test/example/LEV-202"],
          markers: [
            ...ashby.detection.dom.markers,
            "data-ats=lever",
            "lever-posting",
          ],
        },
      }),
    /ambiguous ATS detection/,
  );
});
