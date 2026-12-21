import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { runStandaloneFixtureSmoke } from "../src/release/standalone-fixture-smoke.js";

const fixtureRoot = path.resolve("fixtures/standalone");

async function temporaryHome(prefix: string) {
  return mkdtemp(path.join(tmpdir(), prefix));
}

test("installed-artifact fixture smoke exercises every registered adapter and restart dedupe", async () => {
  const parent = await temporaryHome("jobscan-stage8-fixture-");
  const home = path.join(parent, "isolated-home");
  const report = await runStandaloneFixtureSmoke(home, fixtureRoot);
  assert.deepEqual(
    report.adapters.map(({ id }) => id),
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
  assert.equal(
    report.adapters.every(({ sharedEngine }) => sharedEngine),
    true,
  );
  assert.equal(
    report.adapters.every(
      ({ engineResult }) => engineResult === "strict_receipt",
    ),
    true,
  );
  assert.equal(report.greenhouse.receiptValidated, true);
  assert.match(report.greenhouse.receiptHash, /^[a-f0-9]{64}$/);
  assert.equal(report.restart.jobsBefore, report.restart.jobsAfter);
  assert.equal(
    report.restart.applicationsBefore,
    report.restart.applicationsAfter,
  );
  assert.equal(report.restart.receiptsBefore, report.restart.receiptsAfter);
  assert.equal(report.permissions.private, true);
  const replay = await runStandaloneFixtureSmoke(home, fixtureRoot);
  assert.equal(replay.restart.jobsAfter, 7);
  assert.equal(replay.restart.applicationsAfter, 7);
  assert.equal(replay.restart.receiptsAfter, 7);
});

test("fixture smoke refuses an existing home that it did not initialize", async () => {
  const home = await temporaryHome("jobscan-stage8-existing-home-");
  await writeFile(
    path.join(home, "valuable-user-state"),
    "must remain unchanged\n",
  );
  await assert.rejects(
    () => runStandaloneFixtureSmoke(home, fixtureRoot),
    /fresh isolated|fixture smoke marker/i,
  );
  assert.equal(
    await readFile(path.join(home, "valuable-user-state"), "utf8"),
    "must remain unchanged\n",
  );
});

test("Stage 8 scripts retain standalone, sandboxed, persistent, fail-closed contracts", async () => {
  const [pack, composeSmoke, dockerfile, compose, canary, manifest] =
    await Promise.all([
      readFile("scripts/pack-smoke.sh", "utf8"),
      readFile("scripts/compose-smoke.sh", "utf8"),
      readFile("Dockerfile", "utf8"),
      readFile("compose.yaml", "utf8"),
      readFile("scripts/package-canary.sh", "utf8"),
      readFile("fixtures/standalone/canary-manifest.test.json", "utf8"),
    ]);
  assert.match(pack, /JOBSCAN_HOME/);
  assert.match(pack, /standalone-fixture-smoke/);
  assert.match(pack, /dist\/release\/standalone-fixture-smoke\.js/);
  assert.match(pack, /env -u HERMES/i);
  assert.match(pack, /node_modules\/jobscan-agent/);
  assert.match(pack, /package-canary\.sh/);
  assert.match(pack, /cli="\$installed\/dist\/cli\.js"/);
  assert.match(pack, /no-hermes-bin/);
  assert.match(pack, /\[\[ ! -e "\$tmp\/no-hermes-bin\/hermes" \]\]/);
  assert.match(pack, /unset HERMES_HOME HERMES_PROFILE HERMES_SESSION_ID/);
  assert.doesNotMatch(pack, /\$root\/src\/|\$root\/tests\/|\btests\//);
  assert.match(composeSmoke, /standalone-fixture-smoke/);
  assert.match(composeSmoke, /restart/);
  assert.match(composeSmoke, /receipts.*Before/s);
  assert.match(dockerfile, /USER jobscan/);
  assert.match(dockerfile, /playwright install --with-deps chromium/);
  assert.match(dockerfile, /fonts-/);
  assert.match(dockerfile, /HOME=\/opt\/jobscan-runtime/);
  assert.doesNotMatch(dockerfile + compose, /--no-sandbox/);
  assert.match(compose, /jobscan-data:\/data/);
  assert.match(canary, /--authorize-exact-target/);
  assert.match(canary, /actual_manifest_digest.*authorized_digest/s);
  assert.match(canary, /mktemp -d/);
  assert.match(canary, /cleanup\(\).*prefix.*trap cleanup/s);
  assert.doesNotMatch(canary, /npm install[^\n]*\$root|src\/|tests\//);
  const parsed = JSON.parse(manifest);
  assert.equal(parsed.quota, 1);
  assert.match(parsed.resumeSha256, /^[a-f0-9]{64}$/);
});

test("canary installer refuses default authorization before package installation", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-refuse-");
  const manifest = path.join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({}), { mode: 0o600 });
  const result = spawnSync(
    "bash",
    [
      "scripts/package-canary.sh",
      "--tarball",
      path.join(root, "missing.tgz"),
      "--home",
      path.join(root, "home"),
      "--manifest",
      manifest,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authorization|authorize/i);
  await assert.rejects(() => stat(path.join(root, "home")));
});

test("canary installer rejects independently authorized target mismatch before installing and leaves no temporary prefix", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-mismatch-");
  await writeFile(path.join(root, "resume.test.txt"), "synthetic resume\n", {
    mode: 0o600,
  });
  await writeFile(
    path.join(root, "package.tgz"),
    "not installed because validation fails\n",
    { mode: 0o600 },
  );
  const manifest = path.join(root, "manifest.json");
  await writeFile(
    manifest,
    JSON.stringify({
      employer: "Example Test Company",
      title: "Synthetic Platform Engineer",
      requisition: "SYN-1",
      canonicalUrl: "https://canary.example.test/jobs/SYN-1",
      profileVersion: 1,
      resumePath: "resume.test.txt",
      resumeSha256: "0".repeat(64),
      backend: "playwright",
      quota: 1,
    }),
    { mode: 0o600 },
  );
  const temp = path.join(root, "temp");
  await mkdir(temp);
  const result = spawnSync(
    "bash",
    [
      "scripts/package-canary.sh",
      "--tarball",
      path.join(root, "package.tgz"),
      "--home",
      path.join(root, "home"),
      "--manifest",
      manifest,
      "--authorize-exact-target",
      "0".repeat(64),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: temp },
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authorization|target|digest/i);
  assert.deepEqual(await readdir(temp), []);
  await assert.rejects(() => stat(path.join(root, "home")));
});

test("canary installer rejects every exact-target field mutation through the independent authorization digest", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-fields-");
  await writeFile(path.join(root, "resume.test.txt"), "synthetic resume\n", {
    mode: 0o600,
  });
  const base = {
    employer: "Example Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "SYN-1",
    canonicalUrl: "https://canary.example.test/jobs/SYN-1",
    profileVersion: 1,
    resumePath: "resume.test.txt",
    resumeSha256:
      "9c28a351cb11ef1da5f0c979c4560487948cc47dbd60a90c4de5f081aaa931bd",
    backend: "playwright",
    quota: 1,
  };
  const manifest = path.join(root, "manifest.json");
  const tarball = path.join(root, "package.tgz");
  await writeFile(tarball, "not installed because authorization fails\n", {
    mode: 0o600,
  });
  await writeFile(manifest, JSON.stringify(base), { mode: 0o600 });
  const digest = spawnSync("sha256sum", [manifest], {
    encoding: "utf8",
  }).stdout.split(" ")[0]!;
  for (const [key, value] of [
    ["employer", "Other Test Company"],
    ["title", "Other Synthetic Role"],
    ["requisition", "SYN-2"],
    ["canonicalUrl", "https://canary.example.test/jobs/SYN-2"],
    ["profileVersion", 2],
    ["backend", "camofox"],
    ["quota", 2],
  ] as const) {
    await writeFile(manifest, JSON.stringify({ ...base, [key]: value }), {
      mode: 0o600,
    });
    const result = spawnSync(
      "bash",
      [
        "scripts/package-canary.sh",
        "--tarball",
        tarball,
        "--home",
        path.join(root, `home-${key}`),
        "--manifest",
        manifest,
        "--authorize-exact-target",
        digest,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, String(key));
    assert.match(result.stderr, /authorization digest mismatch/i, String(key));
  }
});
