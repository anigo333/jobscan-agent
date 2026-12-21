import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  BrowserWorker,
  classifyChallenge,
  type BrowserTransport,
  type PageSnapshot,
} from "../src/browser/runtime.js";
import {
  diagnosticJson,
  type PageObservation,
  type PageControlObservation,
} from "../src/browser/transport-protocol.js";
import {
  CamofoxBackend,
  PlaywrightBackend,
  diagnoseBrowserBackends,
  selectBrowserBackend,
} from "../src/browser/backends.js";
import type { AttemptContext } from "../src/agent/runtime.js";

const attempt = (attemptId: string): AttemptContext =>
  Object.freeze({
    attemptId,
    profileSnapshot: Object.freeze({ profileId: "synthetic-profile" }),
    jobEvaluation: Object.freeze({ jobId: "synthetic-job" }),
    artifactDirectory: `/tmp/${attemptId}`,
    policy: Object.freeze({ applicationsEnabled: false }),
  });

class FixtureTransport implements BrowserTransport {
  readonly values = new Map<string, string>();
  readonly uploads = new Map<string, string>();
  readonly events: string[] = [];
  url = "about:blank";
  closed = false;

  async navigate(url: string) {
    this.url = url;
    this.events.push(`navigate:${url}`);
  }
  async waitFor(selector: string) {
    this.events.push(`wait:${selector}`);
  }
  async fill(selector: string, value: string) {
    this.values.set(selector, value);
    this.events.push(`fill:${selector}`);
    if (selector === "#country") this.values.set("#region", "");
  }
  async read(selector: string) {
    return this.values.get(selector) ?? null;
  }
  async upload(selector: string, filePath: string) {
    this.uploads.set(selector, filePath);
    this.events.push(`upload:${selector}`);
  }
  async snapshot(): Promise<PageSnapshot> {
    return {
      url: this.url,
      title: "Synthetic application",
      text: "Application form",
      controls: [...this.values].map(([selector, value]) => ({
        selector,
        value,
      })),
    };
  }
  async solveChallenge() {
    return false;
  }
  async close() {
    this.closed = true;
    this.events.push("close");
  }
}

class LiveControlFixtureTransport extends FixtureTransport {
  readonly controls: readonly PageControlObservation[] = [
    {
      kind: "text",
      locator: { strategy: "test-id", value: "full-name" },
      label: "Full name",
      required: true,
      visible: true,
      disabled: false,
    },
    {
      kind: "textarea",
      locator: { strategy: "name", value: "leadership" },
      label: "Leadership evidence",
      required: false,
      visible: true,
      disabled: false,
    },
    {
      kind: "select",
      locator: { strategy: "id", value: "region" },
      label: "Region",
      required: true,
      visible: true,
      disabled: false,
      options: [
        { id: "region-wa", label: "Washington", selected: true },
        { id: "region-or", label: "Oregon", selected: false },
      ],
    },
    {
      kind: "radio",
      locator: { strategy: "name", value: "work-mode" },
      label: "Remote",
      required: true,
      visible: true,
      disabled: false,
      checked: true,
    },
    {
      kind: "checkbox-group",
      locator: { strategy: "aria", value: "skills" },
      label: "Skills",
      required: true,
      visible: true,
      disabled: false,
      options: [{ id: "skill-ts", label: "TypeScript", selected: true }],
    },
    {
      kind: "file",
      locator: { strategy: "id", value: "resume" },
      label: "Resume",
      required: true,
      visible: true,
      disabled: false,
      uploadedFile: { name: "synthetic-resume.pdf", size: 17 },
    },
    {
      kind: "hidden",
      locator: { strategy: "name", value: "flow-token" },
      label: null,
      required: false,
      visible: false,
      disabled: false,
    },
    {
      kind: "submit",
      locator: { strategy: "role", value: "button:submit" },
      label: "Submit application",
      required: false,
      visible: true,
      disabled: true,
    },
  ];
  readonly observation: PageObservation = {
    url: "https://jobs.example.test/apply",
    title: "Synthetic application",
    redactedText: "Application for [REDACTED]",
    formPresent: true,
    submitControlPresent: true,
    validationErrors: ["Resume is required"],
    network: [
      {
        method: "POST",
        redactedUrl: "https://jobs.example.test/[REDACTED]",
        status: 422,
      },
    ],
    screenshots: ["before-submit.png"],
    uploadedFiles: [
      { locatorId: "id:resume", name: "synthetic-resume.pdf", size: 17 },
    ],
  };
  async discoverControls() {
    return this.controls;
  }
  async observePage() {
    return this.observation;
  }
  async captureScreenshot() {
    return { name: "before-submit.png", bytes: Buffer.from("synthetic image") };
  }
  async readUploadedFile() {
    return { name: "synthetic-resume.pdf", size: 17 };
  }
}

test("BrowserWorker control discovery represents live controls and redacted observations", async () => {
  const transport = new LiveControlFixtureTransport();
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 1,
  });
  await worker.openAttempt(attempt("attempt-controls"));
  assert.deepEqual(await worker.discoverControls(), transport.controls);
  assert.deepEqual(await worker.observePage(), transport.observation);
  assert.deepEqual(await worker.captureScreenshot("before-submit.png"), {
    name: "before-submit.png",
    bytes: Buffer.from("synthetic image"),
  });
  assert.deepEqual(
    await worker.readUploadedFile({ strategy: "id", value: "resume" }),
    { name: "synthetic-resume.pdf", size: 17 },
  );

  const serialized = diagnosticJson({
    observation: transport.observation,
    controls: transport.controls,
    value: "raw field value",
    credential: "verification-token",
    verificationCode: "123456",
    cookie: "session=private",
    path: "/private/candidate/resume.pdf",
    contents: "private file contents",
    callbackUrl:
      "https://user:pass@jobs.example.test/callback?code=private#fragment",
  });
  for (const secret of [
    "raw field value",
    "verification-token",
    "123456",
    "session=private",
    "/private/candidate/resume.pdf",
    "private file contents",
    "user:pass",
    "code=private",
    "fragment",
  ])
    assert.equal(serialized.includes(secret), false);
  assert.match(serialized, /\[REDACTED\]/);
  await worker.close();
});

test("BrowserWorker rejects malformed transport observations at the trust boundary", async () => {
  const transport = new LiveControlFixtureTransport();
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 1,
  });
  await worker.openAttempt(attempt("attempt-adversarial-observations"));

  transport.discoverControls = async () =>
    [
      {
        kind: "password",
        locator: { strategy: "xpath", value: "" },
        label: "Password",
        required: "yes",
        visible: true,
        disabled: false,
        value: "private field value",
      },
    ] as never;
  await assert.rejects(() => worker.discoverControls());

  const valid = new LiveControlFixtureTransport().observation;
  transport.observePage = async () =>
    ({ ...valid, text: "private page text" }) as never;
  await assert.rejects(() => worker.observePage());
  transport.observePage = async () =>
    ({
      ...valid,
      network: Array.from({ length: 51 }, () => ({
        method: "GET",
        redactedUrl: "https://jobs.example.test/apply?token=private",
      })),
    }) as never;
  await assert.rejects(() => worker.observePage());
  await worker.close();
});

test("BrowserWorker sanitizes URL observations before returning them", async () => {
  const transport = new LiveControlFixtureTransport();
  transport.observePage = async () => ({
    ...transport.observation,
    url: "https://user:pass@jobs.example.test/apply?token=private#fragment",
    network: [
      {
        method: "POST",
        redactedUrl:
          "https://network-user:network-pass@jobs.example.test/api?apiKey=private#fragment",
        status: 422,
      },
    ],
  });
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 1,
  });
  await worker.openAttempt(attempt("attempt-url-redaction"));

  const observation = await worker.observePage();
  const serialized = JSON.stringify(observation);
  for (const secret of [
    "user",
    "pass",
    "token=private",
    "fragment",
    "network-user",
    "network-pass",
    "apiKey=private",
  ])
    assert.equal(serialized.includes(secret), false);
  assert.equal(observation.url, "https://jobs.example.test/apply?[REDACTED]");
  assert.equal(
    observation.network[0]?.redactedUrl,
    "https://jobs.example.test/api?[REDACTED]",
  );
  await worker.close();
});

test("BrowserWorker rejects unsafe screenshot and upload readback metadata", async () => {
  const transport = new LiveControlFixtureTransport();
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 1,
  });
  await worker.openAttempt(attempt("attempt-adversarial-files"));

  transport.captureScreenshot = async () =>
    ({
      name: "../../escape.png",
      bytes: Buffer.from("synthetic image"),
      contents: "private screenshot",
    }) as never;
  await assert.rejects(() => worker.captureScreenshot("before-submit.png"));

  transport.captureScreenshot = async () => ({
    name: "different.png",
    bytes: Buffer.from("synthetic image"),
  });
  await assert.rejects(() => worker.captureScreenshot("before-submit.png"));

  transport.readUploadedFile = async () =>
    ({
      name: "/private/candidate/resume.pdf",
      size: 17,
      contents: "private resume",
    }) as never;
  await assert.rejects(() =>
    worker.readUploadedFile({ strategy: "id", value: "resume" }),
  );
  await worker.close();
});

test("diagnosticJson redacts common secret names and suffixes", () => {
  const serialized = diagnosticJson(
    Object.fromEntries([
      ["accessToken", "private-access-token"],
      ["password", "private-password"],
      ["apiKey", "private-api-key"],
      ["sessionId", "private-session-id"],
      ["nestedRefreshToken", "private-refresh-token"],
      ["clientSecret", "private-client-secret"],
      ["secretAccessKey", "private-secret-access-key"],
      ["privateKey", "private-signing-key"],
      ["secret", "private-exact-secret"],
    ]),
  );
  for (const secret of [
    "private-access-token",
    "private-password",
    "private-api-key",
    "private-session-id",
    "private-refresh-token",
    "private-client-secret",
    "private-secret-access-key",
    "private-signing-key",
    "private-exact-secret",
  ])
    assert.equal(serialized.includes(secret), false);
});

test("BrowserWorker navigates, re-reads identity and reactive fields, uploads, snapshots, and shuts down", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-browser-"));
  const resume = path.join(root, "synthetic-resume.pdf");
  await writeFile(resume, "synthetic fixture");
  const transport = new FixtureTransport();
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 2,
  });

  const session = await worker.openAttempt(attempt("attempt-a"));
  assert.equal(session.backend, "fixture");
  await worker.execute({ type: "navigate", url: "https://example.test/apply" });
  assert.deepEqual(
    await worker.execute({
      type: "fill",
      selector: "#email",
      value: "candidate@example.test",
      identity: true,
    }),
    { ok: true, observed: "candidate@example.test" },
  );
  await worker.execute({ type: "fill", selector: "#country", value: "US" });
  assert.deepEqual(
    await worker.execute({
      type: "fill",
      selector: "#region",
      value: "WA",
      waitFor: "#region",
    }),
    { ok: true, observed: "WA" },
  );
  await worker.execute({ type: "upload", selector: "#resume", path: resume });

  assert.deepEqual(await worker.snapshot(), {
    url: "https://example.test/apply",
    title: "Synthetic application",
    text: "Application form",
    controls: [
      { selector: "#email", value: "candidate@example.test" },
      { selector: "#country", value: "US" },
      { selector: "#region", value: "WA" },
    ],
  });
  assert.equal(transport.uploads.get("#resume"), resume);
  assert.ok(
    transport.events.indexOf("wait:#region") <
      transport.events.indexOf("fill:#region"),
  );

  await worker.close();
  assert.equal(transport.closed, true);
  await assert.rejects(() => worker.snapshot(), /browser attempt is not open/);
});

test("BrowserWorker creates isolated transports for sequential attempts", async () => {
  const transports: FixtureTransport[] = [];
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => {
      const transport = new FixtureTransport();
      transports.push(transport);
      return transport;
    },
    maxChallengeAttempts: 1,
  });

  await worker.openAttempt(attempt("attempt-one"));
  await worker.execute({
    type: "fill",
    selector: "#cookie",
    value: "private-one",
  });
  await worker.close();
  await worker.openAttempt(attempt("attempt-two"));

  assert.equal(
    (await worker.execute({ type: "read", selector: "#cookie" })).observed,
    null,
  );
  assert.equal(transports.length, 2);
  assert.notEqual(transports[0], transports[1]);
  await worker.close();
});

test("supported CAPTCHA retries are bounded and exhaust to automation_blocked", async () => {
  const transport = new FixtureTransport();
  let attempts = 0;
  transport.solveChallenge = async () => {
    attempts += 1;
    return false;
  };
  const worker = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 2,
  });
  await worker.openAttempt(attempt("attempt-captcha"));

  assert.deepEqual(
    classifyChallenge("Please complete the hCaptcha challenge"),
    {
      kind: "captcha",
      supported: true,
    },
  );
  assert.deepEqual(classifyChallenge("Enter the one-time MFA code"), {
    kind: "authentication",
    supported: false,
  });
  assert.deepEqual(classifyChallenge("Sign this legal attestation"), {
    kind: "legal_control",
    supported: false,
  });
  assert.deepEqual(
    await worker.execute({ type: "challenge", text: "Complete reCAPTCHA" }),
    {
      ok: false,
      status: "automation_blocked",
      challenge: "captcha",
      attempts: 2,
    },
  );
  assert.equal(attempts, 2);
  await worker.close();
});

test("Camofox and Playwright capabilities and readiness are independent and honest", async () => {
  const camofox = new CamofoxBackend({
    diagnostic: async () => ({
      ready: false,
      detail: "fixture endpoint unavailable",
    }),
    openTransport: async () => new FixtureTransport(),
  });
  const launches: Array<Record<string, unknown>> = [];
  const playwright = new PlaywrightBackend({
    diagnostic: async () => ({
      ready: true,
      detail: "fixture chromium launched",
    }),
    launch: async (options) => {
      launches.push(options);
      return new FixtureTransport();
    },
    headless: true,
  });

  assert.deepEqual(camofox.capabilities, {
    autonomousChallengeHandling: true,
    reactiveControls: true,
    fileUploads: true,
    snapshots: true,
  });
  assert.deepEqual(playwright.capabilities, {
    autonomousChallengeHandling: false,
    reactiveControls: true,
    fileUploads: true,
    snapshots: true,
  });
  assert.deepEqual(await diagnoseBrowserBackends([camofox, playwright]), {
    camofox: { ready: false, detail: "browser diagnostic unavailable" },
    playwright: { ready: true, detail: "browser diagnostic ready" },
  });

  const first = await playwright.open(attempt("pw-one"));
  const second = await playwright.open(attempt("pw-two"));
  assert.notEqual(first, second);
  assert.deepEqual(launches, [
    { headless: true, sandbox: true, isolatedContext: true },
    { headless: true, sandbox: true, isolatedContext: true },
  ]);
  await first.close();
  await second.close();
});

test("backend diagnostics do not claim readiness without running a real probe", async () => {
  const camofox = new CamofoxBackend({
    openTransport: async () => new FixtureTransport(),
  });
  const playwright = new PlaywrightBackend({
    launch: async () => new FixtureTransport(),
    headless: true,
  });

  assert.deepEqual(await diagnoseBrowserBackends([camofox, playwright]), {
    camofox: {
      ready: false,
      detail: "browser diagnostic unavailable",
    },
    playwright: {
      ready: false,
      detail: "browser diagnostic unavailable",
    },
  });
});

test("backend diagnostics and nested probe failures expose only stable redacted state", async () => {
  const privateValues = [
    "candidate@example.test",
    "https://user:pass@browser.example.test/session?token=private",
    "/private/profile/browser-state.json",
    "private-api-key",
  ];
  const backend = {
    name: "synthetic-private-diagnostic",
    capabilities: {
      autonomousChallengeHandling: false,
      reactiveControls: true,
      fileUploads: true,
      snapshots: true,
    },
    async diagnose() {
      return {
        ready: false,
        detail: privateValues.join(" "),
        error: {
          message: privateValues[0],
          cause: { url: privateValues[1], path: privateValues[2] },
        },
      } as never;
    },
    async open() {
      throw new Error(privateValues[3]);
    },
  };

  const diagnostics = await diagnoseBrowserBackends([backend]);

  assert.deepEqual(diagnostics, {
    "synthetic-private-diagnostic": {
      ready: false,
      detail: "browser diagnostic unavailable",
    },
  });
  const serialized = JSON.stringify(diagnostics);
  for (const privateValue of privateValues)
    assert.equal(serialized.includes(privateValue), false, privateValue);
});

test("Camofox is preferred and Playwright is selected only as a ready fallback", async () => {
  const unavailableCamofox = new CamofoxBackend({
    diagnostic: async () => ({ ready: false, detail: "fixture unavailable" }),
    openTransport: async () => new FixtureTransport(),
  });
  const readyPlaywright = new PlaywrightBackend({
    diagnostic: async () => ({ ready: true, detail: "fixture ready" }),
    launch: async () => new FixtureTransport(),
    headless: true,
  });
  assert.equal(
    (await selectBrowserBackend(unavailableCamofox, readyPlaywright)).name,
    "playwright",
  );

  const readyCamofox = new CamofoxBackend({
    diagnostic: async () => ({ ready: true, detail: "fixture ready" }),
    openTransport: async () => new FixtureTransport(),
  });
  assert.equal(
    (await selectBrowserBackend(readyCamofox, readyPlaywright)).name,
    "camofox",
  );

  const unavailablePlaywright = new PlaywrightBackend({
    diagnostic: async () => ({ ready: false, detail: "fixture unavailable" }),
    launch: async () => new FixtureTransport(),
    headless: true,
  });
  await assert.rejects(
    () => selectBrowserBackend(unavailableCamofox, unavailablePlaywright),
    /no browser backend is ready.*camofox.*playwright/i,
  );
});

test("backends reject a reused transport that could leak attempt state", async () => {
  const shared = new FixtureTransport();
  const camofox = new CamofoxBackend({
    diagnostic: async () => ({ ready: true, detail: "fixture ready" }),
    openTransport: async () => shared,
  });
  await camofox.open(attempt("camofox-one"));
  await assert.rejects(
    () => camofox.open(attempt("camofox-two")),
    /transport was reused across attempts/,
  );

  const playwright = new PlaywrightBackend({
    diagnostic: async () => ({ ready: true, detail: "fixture ready" }),
    launch: async () => shared,
    headless: true,
  });
  await playwright.open(attempt("playwright-one"));
  await assert.rejects(
    () => playwright.open(attempt("playwright-two")),
    /transport was reused across attempts/,
  );
});
