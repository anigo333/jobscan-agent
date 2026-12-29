import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import * as YAML from "yaml";
import { initHome } from "../src/config.js";

const runWizard = (home: string, input: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", home, "setup", ...args],
    { cwd: process.cwd(), encoding: "utf8", input, timeout: 30_000 },
  );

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

test("setup asks only profile questions and preserves every setup default except active profile", async () => {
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
  assert.doesNotMatch(
    output,
    /source URL|model provider|model name|API key|browser backend|notifications|enable autonomous|application policy|quota|captcha/i,
  );

  const actualConfig = YAML.parse(
    await readFile(path.join(home, "config.yaml"), "utf8"),
  );
  assert.equal(actualConfig.activeProfile, "platform-director");
  assert.deepEqual(withoutActiveProfile(actualConfig), defaultConfig);
  assert.equal(actualConfig.browser.backend, "camofox");
  assert.equal(actualConfig.application.enabled, false);
  assert.deepEqual(actualConfig.sources, []);
  assert.equal(actualConfig.integrations.hermes.enabled, false);

  const listed = spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", home, "profile", "show", "platform-director"],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(listed.status, 0, listed.stderr);
  const profile = JSON.parse(listed.stdout);
  assert.equal(profile.status, "active");
  assert.equal(profile.targetRole, "Platform Director");
  assert.deepEqual(
    Object.fromEntries(profile.facts.map((fact: { field: string; value: unknown }) => [fact.field, fact.value])),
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
  assert.equal((await stat(path.join(home, "config.yaml"))).mode & 0o777, 0o600);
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
    await readFile(path.join(home, "runtime", "camofox", "manifest.json"), "utf8"),
  );
  assert.equal(runtime.version, "0.5.11");
  assert.equal(runtime.runtime, "camofox");
});

test("fresh guided setup publishes no partial home when default provisioning fails", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-provision-fail-"));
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

test("setup onboards another profile in an existing home without changing existing setup defaults", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "jobscan-wizard-existing-"));
  await initHome(home, { browserBackend: "playwright" });
  const before = YAML.parse(await readFile(path.join(home, "config.yaml"), "utf8"));
  const marker = path.join(home, "private-marker");
  await writeFile(marker, "preserve-me", { mode: 0o600 });

  const result = runWizard(
    home,
    profileAnswers(path.resolve("fixtures/standalone/resume.test.txt"), "no"),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /existing Jobscan home/i);
  const after = YAML.parse(await readFile(path.join(home, "config.yaml"), "utf8"));
  assert.deepEqual(withoutActiveProfile(after), before);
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
    ["--import", "tsx", "src/cli.ts", "--home", home, "profile", "show", "platform-director"],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  const original = JSON.parse(before.stdout);
  const corrected = spawnSync(
    process.execPath,
    [
      "--import", "tsx", "src/cli.ts", "--home", home,
      "profile", "fact", "amend", "platform-director", "current-location",
      "--value", '"Bellevue, WA"', "--provenance", "owner:correction",
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  assert.equal(corrected.status, 0, corrected.stderr);
  const oldVersion = spawnSync(
    process.execPath,
    [
      "--import", "tsx", "src/cli.ts", "--home", home,
      "profile", "version", "show", "platform-director", String(original.version),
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
