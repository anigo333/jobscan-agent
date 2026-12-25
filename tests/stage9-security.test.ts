import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

const root = process.cwd();
const scanner = path.join(root, "scripts", "privacy-scan.mjs");

function scan(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [scanner, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("privacy scanner fails closed for every Stage 9 private-data class without echoing values", async () => {
  const classes = [
    [
      "personal-marker",
      ["Private", "Person"].join(" "),
      { JOBSCAN_PERSONAL_MARKERS: ["Private", "Person"].join(" ") },
    ],
    [
      "answer-bank-key",
      ["private", "answer", "key"].join("_"),
      { JOBSCAN_PRIVATE_ANSWER_KEYS: ["private", "answer", "key"].join("_") },
    ],
    ["email", ["person", "private.invalid"].join("@"), {}],
    ["phone", ["+1", "206", "867", "5309"].join("-"), {}],
    [
      "address",
      ["742", "Private", "Street, Seattle, WA", "98101"].join(" "),
      {},
    ],
    ["cookie", `cookie${"="}session_private_value_123456`, {}],
    ["token", `access_${"token"}${"="}private_value_123456`, {}],
    ["captcha", `captcha_${"response"}${"="}private_value_123456`, {}],
    ["home-path", ["/home", "private-user", "resume.pdf"].join("/"), {}],
    [
      "resume-marker",
      ["Unique", "Resume", "Sentence"].join(" "),
      { JOBSCAN_RESUME_MARKERS: ["Unique", "Resume", "Sentence"].join(" ") },
    ],
    ["employer-receipt", `portal_${"status"}${"="}Application submitted`, {}],
  ] as const;
  for (const [name, value, env] of classes) {
    const directory = await mkdtemp(
      path.join(tmpdir(), `jobscan-stage9-${name}-`),
    );
    await writeFile(path.join(directory, "artifact.log"), value);
    const result = scan(["--surface", name, directory], env);
    assert.notEqual(result.status, 0, name);
    assert.match(
      result.stderr,
      new RegExp(`privacy scan failed.*${name}`, "i"),
      name,
    );
    assert.equal(
      result.stderr.includes(value),
      false,
      `${name} diagnostic leaked value`,
    );
  }
});

test("synthetic allowlist is fixture-scoped and cannot mask the same nonfixture leak", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "jobscan-stage9-allowlist-"),
  );
  const fixture = path.join(directory, "fixtures", "synthetic");
  const logs = path.join(directory, "generated-logs");
  await mkdir(fixture, { recursive: true });
  await mkdir(logs, { recursive: true });
  const synthetic = ["candidate", "example.test"].join("@");
  await writeFile(path.join(fixture, "profile.json"), synthetic);
  assert.equal(scan(["--surface", "fixture", fixture]).status, 0);
  await writeFile(path.join(logs, "run.log"), synthetic);
  assert.notEqual(scan(["--surface", "logs", logs]).status, 0);
});

test("privacy scanner fails closed for an over-limit text artifact", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "jobscan-stage9-oversize-text-"),
  );
  const value = ["oversize", "private.invalid"].join("@");
  await writeFile(
    path.join(directory, "oversize.log"),
    `${"x".repeat(20 * 1024 * 1024)}${value}`,
  );
  const result = scan(["--surface", "oversize-text", directory]);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /privacy scan (?:failed|input failure).*oversize/i,
  );
  assert.equal(result.stderr.includes(value), false);
});

test("privacy scanner inspects an auditable OCI or Docker image archive input", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "jobscan-stage9-image-"));
  const layer = path.join(directory, "layer");
  await mkdir(layer);
  const value = ["layer", "private.invalid"].join("@");
  await writeFile(path.join(layer, "generated.log"), value);
  const layerArchive = path.join(directory, "layer.tar");
  const layerPacked = spawnSync(
    "tar",
    ["-cf", layerArchive, "-C", layer, "."],
    {
      encoding: "utf8",
    },
  );
  assert.equal(layerPacked.status, 0, layerPacked.stderr);
  const archive = path.join(directory, "image.tar");
  const packed = spawnSync(
    "tar",
    ["-cf", archive, "-C", directory, "layer.tar"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(packed.status, 0, packed.stderr);
  const result = scan(["--image-archive", archive]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /image-archive/i);
  assert.equal(result.stderr.includes(value), false);
});

test("full-history privacy coverage proves non-zero commits, blobs, and bytes", () => {
  const result = scan(["--git-history"]);
  assert.equal(result.status, 0, result.stderr);
  const coverage = result.stdout.match(
    /privacy history coverage: commits=(\d+) blobs=(\d+) bytes=(\d+)/,
  );
  assert.ok(coverage, result.stdout);
  for (const value of coverage.slice(1))
    assert.ok(Number(value) > 0, result.stdout);
});

test("Stage 9 mutation harness declares all twelve named production mutations", async () => {
  const harness = await readFile(
    path.join(root, "scripts", "stage9-mutation-probes.mjs"),
    "utf8",
  );
  for (let id = 1; id <= 12; id += 1)
    assert.match(harness, new RegExp(`S9-${String(id).padStart(2, "0")}`));
});

const digest = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

test("mutation harness rejects unrelated failures and restores the production file", async () => {
  const production = path.join(
    root,
    "src",
    "application",
    "submission-observer.ts",
  );
  const before = await digest(production);
  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "stage9-mutation-probes.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        JOBSCAN_MUTATION_ONLY: "S9-01",
        JOBSCAN_MUTATION_FORCE_UNRELATED: "S9-01",
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /S9-01: INVALID/);
  assert.match(result.stdout, /restored=true/);
  assert.equal(await digest(production), before);
});

test("mutation harness restores the production file when interrupted", async () => {
  const production = path.join(
    root,
    "src",
    "application",
    "submission-observer.ts",
  );
  const before = await digest(production);
  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "stage9-mutation-probes.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        JOBSCAN_MUTATION_ONLY: "S9-01",
        JOBSCAN_MUTATION_INTERRUPT: "S9-01",
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.equal(await digest(production), before);
});
