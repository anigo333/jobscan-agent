import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import * as YAML from "yaml";
import { inventoriedAdapters } from "../src/application/adapters/inventoried.js";
import { initHome, loadConfig, writeConfig } from "../src/config.js";
import { createConfiguredProvider } from "../src/model-provider-factory.js";
import { doctor } from "../src/ops.js";
import { sourceRegistry } from "../src/sources.js";

const runWizard = (home: string, input: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", home, "setup", ...args],
    { cwd: process.cwd(), encoding: "utf8", input, timeout: 30_000 },
  );

const modelCredentialReference = ["file:secrets", "model-api-key"].join("/");

const profileAnswers = (resume: string, activate = "yes") =>
  [
    "platform-director",
    "Platform Director",
    "Synthetic Candidate",
    "candidate@example.test",
    "Seattle, WA",
    "yes",
    "no",
    "Seattle, Remote",
    "yes",
    "no",
    resume,
    "yes",
    activate,
    "openai-compatible",
    "synthetic-model",
    "https://models.example.test/v1",
    "synthetic-api-key-setup-only",
    "yes",
  ].join("\n") + "\n";

function withoutActiveProfile(value: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "activeProfile"),
  );
}

async function fakeCamofoxPython(root: string) {
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const python = path.join(bin, "python3");
  await writeFile(
    python,
    `#!/bin/sh
if [ "$1" = "--version" ]; then exit 0; fi
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  mkdir -p "$3/bin"
  cp "$0" "$3/bin/python"
  exit 0
fi
if [ "$1" = "-m" ]; then exit 0; fi
if [ "$1" = "-c" ]; then printf '0.5.11\\n'; exit 0; fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
  case "$line" in
    *'"op":"open"'*) printf '{"id":"%s","ok":true,"result":{"available":true}}\\n' "$id" ;;
    *'"op":"close"'*) printf '{"id":"%s","ok":true,"result":{}}\\n' "$id"; exit 0 ;;
  esac
done
`,
    { mode: 0o700 },
  );
  return python;
}

test("setup adds supported model credentials without exposing or embedding the API key", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-fresh-"));
  const home = path.join(parent, "home");
  const baseline = path.join(parent, "baseline");
  await initHome(baseline);
  const defaultConfig = YAML.parse(
    await readFile(path.join(baseline, "config.yaml"), "utf8"),
  );

  const result = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt")),
    "--python",
    await fakeCamofoxPython(parent),
  );

  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout + result.stderr;
  assert.match(output, /profile onboarding/i);
  assert.match(output, /profile validate platform-director --for resume/i);
  assert.match(output, /profile fact amend platform-director/i);
  assert.match(output, /Model provider.*openai-compatible.*anthropic.*gemini/i);
  assert.match(output, /Model name/i);
  assert.match(output, /HTTPS base URL/i);
  assert.match(output, /API key/i);
  assert.doesNotMatch(output, /synthetic-api-key-setup-only/);
  assert.doesNotMatch(
    output,
    /Source URL:|Browser backend:|Notifications:|Enable autonomous|Application policy:/i,
  );

  const actualConfig = YAML.parse(
    await readFile(path.join(home, "config.yaml"), "utf8"),
  );
  assert.equal(actualConfig.activeProfile, "platform-director");
  assert.deepEqual(actualConfig.ai, {
    provider: "openai-compatible",
    model: "synthetic-model",
    baseUrl: "https://models.example.test/v1",
    apiKey: modelCredentialReference,
  });
  assert.deepEqual(
    withoutActiveProfile({ ...actualConfig, ai: defaultConfig.ai }),
    defaultConfig,
  );
  assert.equal(actualConfig.browser.backend, "camofox");
  assert.equal(actualConfig.application.enabled, false);
  assert.deepEqual(actualConfig.sources, []);
  assert.equal(actualConfig.integrations.hermes.enabled, false);

  const listed = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      home,
      "profile",
      "show",
      "platform-director",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(listed.status, 0, listed.stderr);
  const profile = JSON.parse(listed.stdout);
  assert.equal(profile.status, "active");
  assert.equal(profile.targetRole, "Platform Director");
  assert.deepEqual(
    Object.fromEntries(
      profile.facts.map((fact: { field: string; value: unknown }) => [
        fact.field,
        fact.value,
      ]),
    ),
    {
      "application.remote": true,
      "application.relocation": false,
      "application.target_locations": ["Seattle", "Remote"],
      "contact.location": "Seattle, WA",
      "identity.email": "candidate@example.test",
      "identity.name": "Synthetic Candidate",
      "legal.requires_sponsorship": false,
      "legal.work_authorized": true,
    },
  );
  assert.equal(
    await readFile(
      path.join(home, "profiles", profile.id, "source-documents", "resume.md"),
      "utf8",
    ),
    await readFile("fixtures/standalone/resume.test.txt", "utf8"),
  );
  assert.equal((await stat(home)).mode & 0o777, 0o700);
  assert.equal(
    (await stat(path.join(home, "config.yaml"))).mode & 0o777,
    0o600,
  );
  const secretFile = path.join(home, "secrets", "model-api-key");
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.equal(
    await readFile(secretFile, "utf8"),
    "synthetic-api-key-setup-only\n",
  );
  assert.doesNotMatch(
    await readFile(path.join(home, "config.yaml"), "utf8"),
    /synthetic-api-key-setup-only/,
  );
});

test("fresh guided setup reuses the default managed Camoufox provisioning path", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-camofox-"));
  const home = path.join(parent, "home");
  const python = await fakeCamofoxPython(parent);
  const result = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt")),
    "--python",
    python,
  );

  assert.equal(result.status, 0, result.stderr);
  const runtime = JSON.parse(
    await readFile(
      path.join(home, "runtime", "camofox", "manifest.json"),
      "utf8",
    ),
  );
  assert.equal(runtime.version, "0.5.11");
  assert.equal(runtime.runtime, "camofox");
});

test("fresh guided setup publishes no partial home when default provisioning fails", async () => {
  const parent = await mkdtemp(
    path.join(tmpdir(), "jobscan-wizard-provision-fail-"),
  );
  const home = path.join(parent, "home");
  const result = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt")),
    "--python",
    path.join(parent, "missing-python"),
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /python runtime is unavailable/i);
  await assert.rejects(() => stat(home));
});

test("runtime provider factory resolves the private file reference", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-provider-"));
  await initHome(home);
  await mkdir(path.join(home, "secrets"), { mode: 0o700 });
  await writeFile(
    path.join(home, "secrets", "model-api-key"),
    "runtime-only-key\n",
    {
      mode: 0o600,
    },
  );
  await writeConfig(home, {
    ...(await loadConfig(home)),
    ai: {
      provider: "openai-compatible",
      model: "synthetic-model",
      baseUrl: "https://models.example.test/v1",
      apiKey: modelCredentialReference,
    },
  });
  let authorization = "";
  const provider = await createConfiguredProvider(
    home,
    await loadConfig(home),
    async (_url, init) => {
      authorization = String(
        (init?.headers as Record<string, string>).authorization,
      );
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "{}" } }],
          usage: {},
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  );
  await provider.complete({ system: "synthetic", messages: [], tools: [] });
  assert.equal(authorization, "Bearer runtime-only-key");
  const diagnostic = await doctor(home);
  assert.equal(diagnostic.checks.model?.ready, true);
  assert.match(
    diagnostic.checks.model?.detail ?? "",
    /credential reference resolved/,
  );
  assert.doesNotMatch(JSON.stringify(diagnostic), /runtime-only-key/);
});

test("setup preserves an existing credential unless replacement is explicit", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-preserve-"));
  await initHome(home);
  await mkdir(path.join(home, "secrets"), { mode: 0o700 });
  const secret = path.join(home, "secrets", "model-api-key");
  await writeFile(secret, "existing-private-key\n", { mode: 0o600 });
  await writeConfig(home, {
    ...(await loadConfig(home)),
    ai: {
      provider: "anthropic",
      model: "claude-existing",
      apiKey: modelCredentialReference,
    },
  });
  const input = profileAnswers(
    path.resolve("fixtures/standalone/resume.test.txt"),
  ).replace(
    "openai-compatible\nsynthetic-model\nhttps://models.example.test/v1\nsynthetic-api-key-setup-only\nyes\n",
    "no\nyes\n",
  );
  const result = runWizard(home, input);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Replace existing model credential.*no/i);
  assert.equal(await readFile(secret, "utf8"), "existing-private-key\n");
  assert.deepEqual((await loadConfig(home)).ai, {
    provider: "anthropic",
    model: "claude-existing",
    apiKey: modelCredentialReference,
  });
});

test("selecting an existing profile still previews and preserves model configuration", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-select-"));
  const home = path.join(parent, "home");
  const first = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt")),
    "--python",
    await fakeCamofoxPython(parent),
  );
  assert.equal(first.status, 0, first.stderr);
  const result = runWizard(home, "platform-director\nyes\nyes\nno\nyes\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Configuration preview/);
  assert.match(result.stdout, /API key <configured, hidden>/);
  assert.equal(
    await readFile(path.join(home, "secrets", "model-api-key"), "utf8"),
    "synthetic-api-key-setup-only\n",
  );
});

test("preview cancellation rolls back profile and credential writes", async () => {
  const home = path.join(
    await mkdtemp(path.join(tmpdir(), "jobscan-wizard-rollback-")),
    "home",
  );
  const input = profileAnswers(
    path.resolve("fixtures/standalone/resume.test.txt"),
  ).replace(/yes\n$/, "no\n");
  const result = runWizard(home, input);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cancelled/i);
  await assert.rejects(() => stat(home));
});

test("setup retains the exact source and application adapter registries", () => {
  assert.deepEqual(
    [...sourceRegistry.keys()],
    [
      "greenhouse",
      "ashby",
      "lever",
      "workday",
      "oracle-hcm",
      "google-careers",
      "amazon-jobs",
      "apple-jobs",
      "netflix-careers",
      "shopify-careers",
      "yc-jobs",
      "hacker-news-who-is-hiring",
      "builtin",
    ],
  );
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
});

test("setup onboards another profile in an existing home without changing existing setup defaults", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-existing-"));
  await initHome(home, { browserBackend: "playwright" });
  const before = YAML.parse(
    await readFile(path.join(home, "config.yaml"), "utf8"),
  );
  const marker = path.join(home, "private-marker");
  await writeFile(marker, "preserve-me", { mode: 0o600 });

  const result = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt"), "no"),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /existing Jobscan home/i);
  const after = YAML.parse(
    await readFile(path.join(home, "config.yaml"), "utf8"),
  );
  assert.deepEqual(withoutActiveProfile({ ...after, ai: before.ai }), before);
  assert.deepEqual(after.ai, {
    provider: "openai-compatible",
    model: "synthetic-model",
    baseUrl: "https://models.example.test/v1",
    apiKey: modelCredentialReference,
  });
  assert.equal(after.activeProfile, "platform-director");
  assert.equal(after.browser.backend, "playwright");
  assert.equal(after.application.enabled, false);
  assert.equal(await readFile(marker, "utf8"), "preserve-me");
});

test("setup retries invalid profile input and cancellation leaves a new home unpublished", async () => {
  const home = path.join(
    await mkdtemp(path.join(tmpdir(), "jobscan-wizard-cancel-")),
    "home",
  );
  const result = runWizard(home, "INVALID SLUG\nplatform-director\ncancel\n");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /not valid.*try again/is);
  assert.match(result.stderr, /cancelled/i);
  await assert.rejects(() => stat(home));
});

test("profile correction preserves immutable version lineage after onboarding", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-lineage-"));
  const home = path.join(parent, "home");
  const setup = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt")),
    "--python",
    await fakeCamofoxPython(parent),
  );
  assert.equal(setup.status, 0, setup.stderr);
  const before = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      home,
      "profile",
      "show",
      "platform-director",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  const original = JSON.parse(before.stdout);
  const corrected = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      home,
      "profile",
      "fact",
      "amend",
      "platform-director",
      "current-location",
      "--value",
      '"Bellevue, WA"',
      "--provenance",
      "owner:correction",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(corrected.status, 0, corrected.stderr);
  const oldVersion = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/cli.ts",
      "--home",
      home,
      "profile",
      "version",
      "show",
      "platform-director",
      String(original.version),
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(oldVersion.status, 0, oldVersion.stderr);
  assert.equal(
    JSON.parse(oldVersion.stdout).facts.find(
      (fact: { id: string }) => fact.id === "current-location",
    ).value,
    "Seattle, WA",
  );
});
