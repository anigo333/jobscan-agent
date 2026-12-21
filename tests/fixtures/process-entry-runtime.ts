import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import * as path from "node:path";
import type { AtsAdapter } from "../../src/application/adapters/types.js";
import type { BrowserBackend } from "../../src/browser/backends.js";
import type { BrowserTransport } from "../../src/browser/runtime.js";

const scenario = process.env.JOBSCAN_TEST_RUNTIME_SCENARIO ?? "uncertain";
const eventsPath = process.env.JOBSCAN_TEST_RUNTIME_EVENTS;
const adapterId =
  process.env.JOBSCAN_TEST_RUNTIME_ADAPTER_ID ?? "synthetic-ready";
const reconciliation =
  process.env.JOBSCAN_TEST_RECONCILIATION ?? "not-submitted";

async function event(name: string) {
  if (eventsPath) await appendFile(eventsPath, `${name}\n`, { mode: 0o600 });
}

export async function createApplicationRuntimeOverrides(input: {
  home: string;
  jobId: string;
}) {
  let uploaded: { name: string; size: number; sha256: string } | undefined;
  let submitted = false;
  let openedAttemptId: string | undefined;
  const controls = () => [
    {
      kind: "file" as const,
      locator: { strategy: "id" as const, value: "resume" },
      label: "Resume",
      required: true,
      visible: true,
      disabled: false,
      inputType: "file",
      ...(uploaded ? { uploadedFile: uploaded } : {}),
    },
    {
      kind: "submit" as const,
      locator: { strategy: "id" as const, value: "submit" },
      label: "Submit",
      required: false,
      visible: true,
      disabled: false,
    },
  ];
  const transport: BrowserTransport = {
    async navigate() {},
    async waitFor() {},
    async fill() {},
    async read() {
      return null;
    },
    async upload(_selector, file) {
      const bytes = await readFile(file);
      uploaded = {
        name: path.basename(file),
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    async click() {
      submitted = true;
      await event("submit");
    },
    async snapshot() {
      return {
        url: `https://ats.example.test/jobs/${input.jobId}`,
        title: "Synthetic Engineer",
        text: "",
        controls: [],
      };
    },
    async discoverControls() {
      return controls();
    },
    async observePage() {
      if (submitted && (scenario === "timeout" || scenario === "sigterm"))
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      return {
        url: `https://ats.example.test/jobs/${input.jobId}`,
        title: submitted ? "Application received" : "Synthetic Engineer",
        redactedText: "[REDACTED]",
        formPresent: !submitted,
        submitControlPresent: !submitted,
        validationErrors: [],
        network: [],
        screenshots: [],
        uploadedFiles: uploaded
          ? [{ locatorId: "id:resume", ...uploaded }]
          : [],
        frameUrls: [],
        providerMarkers: ["synthetic-ats"],
        target: {
          company: "Synthetic Corp",
          title: "Synthetic Engineer",
          requisition: "SYN-CLI-1",
          active: true,
          surfaceKind: "direct" as const,
        },
      };
    },
    async captureScreenshot(name) {
      return { name, bytes: Buffer.from("synthetic-image") };
    },
    async readUploadedFile() {
      return uploaded ?? null;
    },
    async solveChallenge() {
      return false;
    },
    async close() {
      await event("close");
    },
  };
  const backend: BrowserBackend = {
    name: "synthetic-test",
    capabilities: {
      autonomousChallengeHandling: false,
      reactiveControls: true,
      fileUploads: true,
      snapshots: true,
    },
    async diagnose() {
      return { ready: true, detail: "synthetic test backend" };
    },
    async open(context) {
      openedAttemptId = context.attemptId;
      return transport;
    },
  };
  const adapter: AtsAdapter = {
    id: adapterId,
    readiness: {
      tier: "production-ready",
      evidence: ["synthetic-authorized-test-double"],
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
    async detect() {
      return {
        matched: true,
        confidence: "url-and-dom",
        evidence: ["synthetic"],
      };
    },
    async locateApplication(detection) {
      return {
        status: "located",
        url: detection.url,
        kind: "direct",
        finalOrigin: new URL(detection.url).origin,
      };
    },
    async verifyTarget(observation) {
      return observation.active
        ? {
            status: "verified",
            identity: {
              company: "Synthetic Corp",
              title: "Synthetic Engineer",
              requisition: "SYN-CLI-1",
              canonicalUrl: `https://ats.example.test/jobs/${input.jobId}`,
            },
            finalUrl: observation.finalUrl,
          }
        : { status: "inactive", reason: "inactive" };
    },
    async normalizeControls(observed) {
      return observed.map((control) =>
        control.kind === "file"
          ? { ...control, semantic: "resume" as const }
          : control.kind === "submit"
            ? { ...control, semantic: "submit" as const }
            : control,
      );
    },
    async classifyChallenge() {
      return { kind: "none" };
    },
    async classifySubmission() {
      return { kind: "uncertain", reason: "synthetic no receipt" };
    },
    async observeReceipt() {
      return undefined;
    },
    async reconcile() {
      if (process.env.JOBSCAN_TEST_RECORD_RECONCILIATION_ATTEMPT === "1")
        await event(`reconcile:${openedAttemptId ?? "absent"}`);
      if (reconciliation === "failure")
        throw new Error("synthetic private reconciliation failure");
      if (reconciliation === "unresolved")
        return { status: "unresolved", reason: "synthetic portal unavailable" };
      return { status: "not-submitted" };
    },
  };
  return {
    adapters: [adapter],
    ...(scenario === "unsupported-backend" ? {} : { backend }),
    ...(scenario === "timeout" ? { executionTimeoutMs: 2_000 } : {}),
  };
}
