import assert from "node:assert/strict";
import test from "node:test";
import type { Config } from "../src/config.js";
import type {
  BrowserBackend,
  BrowserCapabilities,
} from "../src/browser/backends.js";
import { selectConfiguredBrowserBackend } from "../src/application/runtime-factory.js";

const capabilities: BrowserCapabilities = Object.freeze({
  autonomousChallengeHandling: false,
  reactiveControls: true,
  fileUploads: true,
  snapshots: true,
});

function config(backend: string): Config {
  return {
    browser: { backend, headless: true },
  } as Config;
}

function backend(name: string, ready: boolean): BrowserBackend {
  return {
    name,
    capabilities,
    async diagnose() {
      return {
        ready,
        detail: ready ? "synthetic ready" : "synthetic unavailable",
      };
    },
    async open() {
      throw new Error("not used by factory selection tests");
    },
  };
}

test("configured browser factory constructs and selects only the explicitly allowed ready backend", async () => {
  const constructed: string[] = [];
  const selected = await selectConfiguredBrowserBackend(
    "/private/jobscan-home",
    config("camofox"),
    {
      camofox: () => {
        constructed.push("camofox");
        return backend("camofox", true);
      },
      playwright: () => {
        constructed.push("playwright");
        return backend("playwright", true);
      },
    },
  );

  assert.equal(selected.name, "camofox");
  assert.deepEqual(constructed, ["camofox"]);
});

test("configured browser factory rejects unavailable, unsupported, ambiguous, and unready configurations", async () => {
  let playwrightFactoryCalls = 0;
  let playwrightLaunches = 0;
  const factories = {
    camofox: () => backend("camofox", false),
    playwright: () => {
      playwrightFactoryCalls += 1;
      return {
        ...backend("playwright", true),
        async open() {
          playwrightLaunches += 1;
          throw new Error("synthetic Playwright launch must not be reached");
        },
      };
    },
  };

  await assert.rejects(
    () =>
      selectConfiguredBrowserBackend(
        "/private/jobscan-home",
        config("camofox"),
        factories,
      ),
    /camofox backend is not ready.*diagnostic_redacted/i,
  );
  assert.equal(playwrightFactoryCalls, 0);
  assert.equal(playwrightLaunches, 0);
  for (const configured of ["unconfigured", "remote", "camofox,playwright"])
    await assert.rejects(
      () =>
        selectConfiguredBrowserBackend(
          "/private/jobscan-home",
          config(configured),
          factories,
        ),
      /unsupported browser backend/i,
    );
  await assert.rejects(
    () =>
      selectConfiguredBrowserBackend(
        "/private/jobscan-home",
        config("camofox"),
        { ...factories, camofox: () => backend("playwright", true) },
      ),
    /ambiguous backend/i,
  );
});

test("configured browser factory redacts private values from refusal diagnostics", async () => {
  const privateHome = "/private/jobscan-home-for-synthetic-user";
  const privateValue = ["synthetic", "private", "value"].join("-");

  await assert.rejects(
    () =>
      selectConfiguredBrowserBackend(privateHome, config("camofox"), {
        camofox: () => ({
          ...backend("camofox", false),
          async diagnose() {
            return {
              ready: false,
              detail: `launch failed at ${privateHome}?private=${privateValue}`,
            };
          },
        }),
        playwright: () => backend("playwright", true),
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /camofox backend is not ready/i);
      assert.match(error.message, /\[diagnostic_redacted\]/);
      assert.doesNotMatch(error.message, new RegExp(privateHome));
      assert.doesNotMatch(error.message, new RegExp(privateValue));
      return true;
    },
  );
});

test("configured browser factory never reflects private safe-character diagnostics", async () => {
  const privateDiagnostics = [
    "Candidate Secret 4821",
    "candidate_secret_4821",
    "candidate:secret:4821",
    "candidate-secret-4821",
    "candidate.secret.4821",
  ];

  for (const privateDiagnostic of privateDiagnostics)
    await assert.rejects(
      () =>
        selectConfiguredBrowserBackend("/synthetic/home", config("camofox"), {
          camofox: () => ({
            ...backend("camofox", false),
            async diagnose() {
              return { ready: false, detail: privateDiagnostic };
            },
          }),
          playwright: () => backend("playwright", true),
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /backend is not ready/i);
        assert.doesNotMatch(error.message, new RegExp(privateDiagnostic));
        return true;
      },
    );
});

test("configured browser factory never reflects arbitrary unsupported backend values", async () => {
  const privateBackend = "private_backend:Candidate-Secret 4821";

  await assert.rejects(
    () =>
      selectConfiguredBrowserBackend(
        "/synthetic/home",
        config(privateBackend),
        {
          camofox: () => backend("camofox", true),
          playwright: () => backend("playwright", true),
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /unsupported browser backend/i);
      assert.doesNotMatch(error.message, new RegExp(privateBackend));
      return true;
    },
  );
});
