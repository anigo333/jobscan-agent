import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  symlink,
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
  assert.deepEqual(report.restart.tablesBefore, report.restart.tablesAfter);
  assert.ok(Object.keys(report.restart.tablesBefore).length >= 10);
  assert.equal(
    Object.values(report.restart.tablesBefore).every(
      ({ rows, sha256 }) => rows >= 0 && /^[a-f0-9]{64}$/.test(sha256),
    ),
    true,
  );
  assert.equal(report.permissions.private, true);
});

test("fixture smoke refuses every existing home even with the legacy marker and preserves its bytes", async () => {
  const home = await temporaryHome("jobscan-stage8-existing-home-");
  await writeFile(
    path.join(home, ".standalone-fixture-smoke"),
    "synthetic fixture home only\n",
  );
  await writeFile(
    path.join(home, "valuable-user-state"),
    "must remain unchanged\n",
  );
  await assert.rejects(
    () => runStandaloneFixtureSmoke(home, fixtureRoot),
    /fresh isolated|must not already exist/i,
  );
  assert.equal(
    await readFile(path.join(home, "valuable-user-state"), "utf8"),
    "must remain unchanged\n",
  );
  assert.deepEqual((await readdir(home)).sort(), [
    ".standalone-fixture-smoke",
    "valuable-user-state",
  ]);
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
  assert.match(pack, /fixture_home="\$tmp\/fixture-home"/);
  assert.match(pack, /dist\/release\/standalone-fixture-smoke\.js/);
  assert.match(pack, /env -u HERMES/i);
  assert.match(pack, /node_modules\/jobscan-agent/);
  assert.match(pack, /package-canary\.sh/);
  assert.match(pack, /cli="\$installed\/dist\/cli\.js"/);
  assert.match(pack, /no-hermes-bin/);
  assert.match(pack, /guided-home/);
  assert.match(pack, /profile validate platform-director --for resume/);
  assert.match(pack, /apply --dry-run/);
  assert.match(pack, /\[\[ ! -e "\$tmp\/no-hermes-bin\/hermes" \]\]/);
  assert.match(pack, /unset HERMES_HOME HERMES_PROFILE HERMES_SESSION_ID/);
  assert.doesNotMatch(pack, /\$root\/src\/|\$root\/tests\/|\btests\//);
  assert.match(composeSmoke, /\/tmp\/standalone-fixture-home/);
  assert.doesNotMatch(
    composeSmoke,
    /runStandaloneFixtureSmoke\('\/data'|runStandaloneFixtureSmoke\("\/data"/,
  );
  assert.match(composeSmoke, /restart/);
  assert.match(composeSmoke, /receipts.*Before/s);
  assert.match(composeSmoke, /tablesBefore/);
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
      schemaVersion: 1,
      authorized: true,
      adapterId: "greenhouse",
      active: true,
      eligibility: "eligible",
      employer: "Example Test Company",
      title: "Synthetic Platform Engineer",
      requisition: "SYN-1",
      wrapperCanonicalUrl: "https://canary.example.test/jobs/SYN-1",
      providerUrl: "https://boards.greenhouse.io/example/jobs/SYN-1",
      providerJobId: "SYN-1",
      profileId: "synthetic-profile-id",
      profileSlug: "synthetic",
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

test("canary authorization validates and persists only the manifest bytes whose digest was authorized", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-snapshot-");
  const manifest = path.join(root, "manifest.json");
  const replacement = path.join(root, "replacement.json");
  const tarball = path.join(root, "package.tgz");
  const home = path.join(root, "home");
  const resume = "synthetic resume\n";
  await writeFile(path.join(root, "resume.test.txt"), resume, { mode: 0o600 });
  await writeFile(tarball, "invalid package stops after authorization\n", {
    mode: 0o600,
  });
  const now = Date.now();
  const target = {
    schemaVersion: 1,
    authorized: true,
    adapterId: "greenhouse",
    active: true,
    eligibility: "eligible",
    employer: "Authorized Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "SYN-1",
    wrapperCanonicalUrl: "https://canary.example.test/jobs/SYN-1",
    providerUrl: "https://boards.greenhouse.io/example/jobs/SYN-1",
    providerJobId: "SYN-1",
    profileId: "synthetic-profile-id",
    profileSlug: "synthetic",
    profileVersion: 1,
    resumePath: "resume.test.txt",
    resumeSha256: createHash("sha256").update(resume).digest("hex"),
    backend: "playwright",
    quota: 1,
    issuedAtUtc: new Date(now - 60_000).toISOString(),
    expiresAtUtc: new Date(now + 5 * 60_000).toISOString(),
  };
  const authorizedBytes = JSON.stringify(target);
  await writeFile(manifest, authorizedBytes, { mode: 0o600 });
  await writeFile(
    replacement,
    JSON.stringify({ ...target, employer: "Substituted Test Company" }),
    { mode: 0o600 },
  );

  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(bin, "node"),
    '#!/bin/sh\nmv -- "$CANARY_REPLACEMENT" "$CANARY_MANIFEST"\nunset CANARY_REPLACEMENT CANARY_MANIFEST\nexec "$REAL_NODE" "$@"\n',
    { mode: 0o700 },
  );
  const result = spawnSync(
    "bash",
    [
      "scripts/package-canary.sh",
      "--tarball",
      tarball,
      "--home",
      home,
      "--manifest",
      manifest,
      "--authorize-exact-target",
      createHash("sha256").update(authorizedBytes).digest("hex"),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        REAL_NODE: process.execPath,
        CANARY_REPLACEMENT: replacement,
        CANARY_MANIFEST: manifest,
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /npm|package|tarball|archive/i);
  const persisted = JSON.parse(
    await readFile(path.join(home, "authorized-target.json"), "utf8"),
  );
  assert.equal(persisted.employer, target.employer);
});

test("canary authorization rejects a resume symlink that escapes the manifest directory", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-resume-link-");
  const manifestDirectory = path.join(root, "target");
  const outsideResume = path.join(root, "outside-resume.test.txt");
  const tarball = path.join(root, "package.tgz");
  const manifest = path.join(manifestDirectory, "manifest.json");
  const home = path.join(root, "home");
  const resumeBytes = "synthetic outside resume\n";
  await mkdir(manifestDirectory);
  await writeFile(outsideResume, resumeBytes, { mode: 0o600 });
  await symlink(outsideResume, path.join(manifestDirectory, "resume.test.txt"));
  await writeFile(tarball, "invalid package must never be installed\n", {
    mode: 0o600,
  });
  const now = Date.now();
  const manifestBytes = JSON.stringify({
    schemaVersion: 1,
    authorized: true,
    adapterId: "greenhouse",
    active: true,
    eligibility: "eligible",
    employer: "Example Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "SYN-1",
    wrapperCanonicalUrl: "https://canary.example.test/jobs/SYN-1",
    providerUrl: "https://boards.greenhouse.io/example/jobs/SYN-1",
    providerJobId: "SYN-1",
    profileId: "synthetic-profile-id",
    profileSlug: "synthetic",
    profileVersion: 1,
    resumePath: "resume.test.txt",
    resumeSha256: createHash("sha256").update(resumeBytes).digest("hex"),
    backend: "playwright",
    quota: 1,
    issuedAtUtc: new Date(now - 60_000).toISOString(),
    expiresAtUtc: new Date(now + 5 * 60_000).toISOString(),
  });
  await writeFile(manifest, manifestBytes, { mode: 0o600 });

  const result = spawnSync(
    "bash",
    [
      "scripts/package-canary.sh",
      "--tarball",
      tarball,
      "--home",
      home,
      "--manifest",
      manifest,
      "--authorize-exact-target",
      createHash("sha256").update(manifestBytes).digest("hex"),
    ],
    { encoding: "utf8" },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /resume.*manifest directory/i);
  await assert.rejects(() => stat(home));
});

test("canary installer rejects every exact-target field mutation through the independent authorization digest", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-fields-");
  await writeFile(path.join(root, "resume.test.txt"), "synthetic resume\n", {
    mode: 0o600,
  });
  const base = {
    schemaVersion: 1,
    authorized: true,
    adapterId: "greenhouse",
    active: true,
    eligibility: "eligible",
    employer: "Example Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "SYN-1",
    wrapperCanonicalUrl: "https://canary.example.test/jobs/SYN-1",
    providerUrl: "https://boards.greenhouse.io/example/jobs/SYN-1",
    providerJobId: "SYN-1",
    profileId: "synthetic-profile-id",
    profileSlug: "synthetic",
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
    ["wrapperCanonicalUrl", "https://canary.example.test/jobs/SYN-2"],
    ["providerUrl", "https://boards.greenhouse.io/example/jobs/SYN-2"],
    ["providerJobId", "SYN-2"],
    ["profileId", "other-synthetic-profile-id"],
    ["profileSlug", "other-synthetic"],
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

test("canary authorization rejects missing, malformed, future, expired, and stale time bounds before install", async () => {
  const root = await temporaryHome("jobscan-stage8-canary-time-");
  const tarball = path.join(root, "package.tgz");
  const manifest = path.join(root, "manifest.json");
  await writeFile(path.join(root, "resume.test.txt"), "synthetic resume\n", {
    mode: 0o600,
  });
  await writeFile(
    tarball,
    "invalid package proves only validation reaches install\n",
    { mode: 0o600 },
  );
  const now = Date.now();
  const base = {
    schemaVersion: 1,
    authorized: true,
    adapterId: "greenhouse",
    active: true,
    eligibility: "eligible",
    employer: "Example Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "SYN-1",
    wrapperCanonicalUrl: "https://canary.example.test/jobs/SYN-1",
    providerUrl: "https://boards.greenhouse.io/example/jobs/SYN-1",
    providerJobId: "SYN-1",
    profileId: "synthetic-profile-id",
    profileSlug: "synthetic",
    profileVersion: 1,
    resumePath: "resume.test.txt",
    resumeSha256:
      "a64f7221d13d924fe589fd070e57a8c8df806d5ddb1e788170d5aed275a6a754",
    backend: "playwright",
    quota: 1,
  };
  const cases: ReadonlyArray<readonly [string, unknown, RegExp]> = [
    ["missing", base, /issuedAtUtc.*required|time bound/i],
    [
      "malformed",
      { ...base, issuedAtUtc: "today", expiresAtUtc: "later" },
      /timestamp|time bound/i,
    ],
    [
      "impossible-calendar",
      {
        ...base,
        issuedAtUtc: "2026-02-30T00:00:00.000Z",
        expiresAtUtc: "2026-02-30T00:05:00.000Z",
      },
      /canonical ISO-8601 UTC/i,
    ],
    [
      "space-separated",
      {
        ...base,
        issuedAtUtc: new Date(now - 60_000).toISOString().replace("T", " "),
        expiresAtUtc: new Date(now + 5 * 60_000)
          .toISOString()
          .replace("T", " "),
      },
      /canonical ISO-8601 UTC/i,
    ],
    [
      "missing-milliseconds",
      {
        ...base,
        issuedAtUtc: new Date(now - 60_000)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z"),
        expiresAtUtc: new Date(now + 5 * 60_000)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z"),
      },
      /canonical ISO-8601 UTC/i,
    ],
    [
      "future",
      {
        ...base,
        issuedAtUtc: new Date(now + 60_000).toISOString(),
        expiresAtUtc: new Date(now + 120_000).toISOString(),
      },
      /future/i,
    ],
    [
      "expired",
      {
        ...base,
        issuedAtUtc: new Date(now - 120_000).toISOString(),
        expiresAtUtc: new Date(now - 60_000).toISOString(),
      },
      /expired/i,
    ],
    [
      "stale",
      {
        ...base,
        issuedAtUtc: new Date(now - 16 * 60_000).toISOString(),
        expiresAtUtc: new Date(now + 60_000).toISOString(),
      },
      /stale|lifetime/i,
    ],
  ];
  for (const [name, value, message] of cases) {
    await writeFile(manifest, JSON.stringify(value), { mode: 0o600 });
    const digest = spawnSync("sha256sum", [manifest], {
      encoding: "utf8",
    }).stdout.split(" ")[0]!;
    const home = path.join(root, `home-${name}`);
    const result = spawnSync(
      "bash",
      [
        "scripts/package-canary.sh",
        "--tarball",
        tarball,
        "--home",
        home,
        "--manifest",
        manifest,
        "--authorize-exact-target",
        digest,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, message, name);
    await assert.rejects(() => stat(home), name);
  }

  await writeFile(
    manifest,
    JSON.stringify({
      ...base,
      issuedAtUtc: new Date(now - 60_000).toISOString(),
      expiresAtUtc: new Date(now + 5 * 60_000).toISOString(),
    }),
    { mode: 0o600 },
  );
  const digest = spawnSync("sha256sum", [manifest], {
    encoding: "utf8",
  }).stdout.split(" ")[0]!;
  const validHome = path.join(root, "home-current");
  const valid = spawnSync(
    "bash",
    [
      "scripts/package-canary.sh",
      "--tarball",
      tarball,
      "--home",
      validHome,
      "--manifest",
      manifest,
      "--authorize-exact-target",
      digest,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(valid.status, 0);
  assert.doesNotMatch(
    valid.stderr,
    /authorization|manifest validation|time bound/i,
  );
  assert.match(valid.stderr, /npm|package|tarball|archive/i);
  assert.equal((await stat(validHome)).isDirectory(), true);
});
