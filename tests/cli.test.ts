import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import {
  backupDatabase,
  restoreDatabase,
  backupHome,
  verifyBackup,
  restoreHome,
  doctor,
} from "../src/ops.js";
import { loadConfig } from "../src/config.js";
import * as YAML from "yaml";

const run = (root: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );

async function syntheticCamofoxPython(root: string) {
  const python = path.join(root, "synthetic-camofox-python");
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

test("public root and application help is useful and does not initialize a home", async () => {
  for (const invocation of [
    { args: ["--help"], expected: /usage:.*jobscan/is },
    { args: ["apply", "--help"], expected: /apply.*--mode.*autonomous/is },
    {
      args: ["applications", "--help"],
      expected: /applications.*(?:list|show).*retry.*reconcile/is,
    },
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), "jobscan-help-"));
    const result = run(root, ...invocation.args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, invocation.expected);
    assert.deepEqual(await readdir(root), []);
  }
});

test("setup provisions the configured Camofox default with applications and Hermes disabled", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-setup-"));
  const python = await syntheticCamofoxPython(root);
  const result = run(
    root,
    "setup",
    "--non-interactive",
    "--python",
    python,
  );
  assert.equal(result.status, 0, result.stderr);
  const config = YAML.parse(
    await readFile(path.join(root, "config.yaml"), "utf8"),
  );
  assert.equal(config.version, 2);
  assert.equal(config.application.enabled, false);
  assert.equal(config.integrations.hermes.enabled, false);
  assert.ok(config.ai);
  assert.equal(config.browser.backend, "camofox");
  assert.equal((await stat(path.join(root, "runtime", "camofox"))).isDirectory(), true);
  assert.match(result.stdout, /"available": true/);
  assert.doesNotMatch(result.stdout, /"backend": "playwright"/);
});

test("setup provisions Playwright only when explicitly selected", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-setup-playwright-"));
  const result = run(
    root,
    "setup",
    "--non-interactive",
    "--backend",
    "playwright",
  );
  assert.equal(result.status, 0, result.stderr);
  const config = YAML.parse(
    await readFile(path.join(root, "config.yaml"), "utf8"),
  );
  assert.equal(config.browser.backend, "playwright");
  await assert.rejects(() => stat(path.join(root, "runtime", "camofox")));
  assert.match(result.stdout, /"backend": "playwright"/);
  assert.match(result.stdout, /"installed": true/);
});

test("browser doctor independently reports Playwright and Camoufox", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-browser-doctor-"));
  const result = run(root, "browser", "doctor");
  const report = JSON.parse(result.stdout);
  assert.equal(typeof report.playwright.ready, "boolean");
  assert.equal(report.camofox.available, false);
  assert.match(report.camofox.detail, /not installed/i);
});

test("loading a valid v1 config migrates it transactionally and deterministically", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-migrate-"));
  assert.equal(run(root, "init").status, 0);
  const configPath = path.join(root, "config.yaml");
  const v1 = {
    version: 1,
    maxApplicationsPerDay: 3,
    sources: [],
    criteria: {
      includeTitles: ["Engineering"],
      excludeTitles: [],
      countries: ["US"],
      remote: true,
      relocation: false,
      currency: "USD",
      postedWithinDays: 30,
      excludedCompanies: [],
      requiredKeywords: [],
      excludedKeywords: [],
      requireWorkAuthorizationMatch: true,
    },
    application: {
      enabled: false,
      autoSubmit: false,
      resumeSource: "./resume.md",
      candidateProfile: "./candidate.yaml",
      hermesCommand: "legacy-only",
    },
  };
  await writeFile(configPath, YAML.stringify(v1));
  const first = await loadConfig(root);
  const firstText = await readFile(configPath, "utf8");
  const second = await loadConfig(root);
  assert.deepEqual(second, first);
  assert.equal(await readFile(configPath, "utf8"), firstText);
  assert.equal(first.version, 2);
  assert.equal(first.application.maxApplicationsPerDay, 3);
  assert.equal(first.integrations.hermes.enabled, false);
  assert.doesNotMatch(firstText, /hermesCommand|legacy-only/);
});

test("invalid v1 config is left byte-for-byte unchanged", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-migrate-invalid-"));
  const configPath = path.join(root, "config.yaml");
  const invalid = "version: 1\ncriteria: invalid\n";
  await writeFile(configPath, invalid);
  await assert.rejects(loadConfig(root));
  assert.equal(await readFile(configPath, "utf8"), invalid);
  assert.deepEqual(await readdir(root), ["config.yaml"]);
});

test("CLI init, doctor and status work on a fresh home", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-cli-"));
  const initialized = run(root, "init");
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.match(initialized.stdout, /initialized/i);
  const checked = run(root, "doctor");
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /"ok": false/);
  assert.match(checked.stdout, /placeholder identity/);
  const status = run(root, "status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /"jobs": 0/);
  assert.equal((await stat(path.join(root, "jobscan.db"))).mode & 0o777, 0o600);
});

test("start exposes a non-interactive runtime seam without spawning Hermes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-start-"));
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  const result = run(root, "start", "--check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"service": "jobscan"/);
  assert.match(result.stdout, /"bind": "127\.0\.0\.1"/);
  assert.doesNotMatch(result.stdout + result.stderr, /spawn|hermes/i);
});

test("backup and restore preserve persisted state", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-backup-"));
  const dbPath = path.join(root, "jobscan.db");
  const db = new Store(dbPath);
  db.close();
  const archive = path.join(root, "backup.db");
  await backupDatabase(dbPath, archive);
  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  await restoreDatabase(archive, path.join(root, "restored.db"));
  assert.equal(
    (await stat(path.join(root, "restored.db"))).mode & 0o777,
    0o600,
  );
  const restored = new Store(path.join(root, "restored.db"));
  assert.equal(restored.summary().jobs, 0);
  restored.close();
});
test("backup captures committed rows while WAL connection remains open", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-backup-live-"));
  const dbPath = path.join(root, "jobscan.db");
  const db = new Store(dbPath);
  db.raw().exec("CREATE TABLE live_backup_probe(value TEXT)");
  db.raw().prepare("INSERT INTO live_backup_probe VALUES(?)").run("present");
  const archive = path.join(root, "backup.db");
  await backupDatabase(dbPath, archive);
  const copied = new Store(archive);
  const row = copied
    .raw()
    .prepare("SELECT value FROM live_backup_probe")
    .get() as { value: string };
  assert.equal(row.value, "present");
  copied.close();
  db.close();
});

test("full backup verifies hashes and restores durable identity into a fresh home", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-full-backup-"));
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  const db = new Store(path.join(root, "jobscan.db"));
  db.upsertJob({
    id: "fixture:release:1",
    provider: "fixture",
    sourceKey: "release",
    title: "Synthetic Director",
    company: "Example Corp",
    canonicalUrl: "https://example.test/jobs/1",
    description: "Synthetic release fixture",
    locations: [],
  });
  db.recordEvaluation("fixture:release:1", "criteria-v1", "eligible", []);
  db.queue("fixture:release:1");
  const before = db.durableSnapshot();
  db.close();
  const archive = path.join(
    await mkdtemp(path.join(tmpdir(), "jobscan-archive-")),
    "backup",
  );
  const created = await backupHome(root, archive);
  assert.equal((await verifyBackup(archive)).valid, true);
  assert.ok(created.files.some((file) => file.path === "jobscan.db"));
  const fresh = path.join(
    await mkdtemp(path.join(tmpdir(), "jobscan-restore-")),
    "home",
  );
  await restoreHome(archive, fresh);
  const restored = new Store(path.join(fresh, "jobscan.db"));
  assert.deepEqual(restored.durableSnapshot(), before);
  restored.close();
  await writeFile(path.join(archive, "config.yaml"), "tampered\n");
  assert.equal((await verifyBackup(archive)).valid, false);
});

test("backup create verify restore commands operate on a full home", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-backup-cli-"));
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  const archive = path.join(root, "backups", "release");
  const created = run(root, "backup", "create", archive);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /jobscan-backup-v1/);
  const verified = run(root, "backup", "verify", archive);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /"valid": true/);
  const fresh = path.join(
    await mkdtemp(path.join(tmpdir(), "jobscan-fresh-")),
    "home",
  );
  const restored = run(fresh, "backup", "restore", archive);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal((await loadConfig(fresh)).application.enabled, false);
});

test("apply dry-run leaves queue state, attempts, and events unchanged", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-dry-"));
  assert.equal(run(root, "init").status, 0);
  const db = new Store(path.join(root, "jobscan.db"));
  db.upsertJob({
    id: "fixture:board:1",
    provider: "fixture",
    sourceKey: "board",
    title: "Engineering Manager",
    company: "Example Corp",
    canonicalUrl: "https://example.com/jobs/1",
    description: "Lead systems",
    locations: [],
  });
  db.queue("fixture:board:1");
  const before = db.listApplications();
  const eventCount = db.events("fixture:board:1").length;
  db.close();
  const result = run(root, "apply", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  const after = new Store(path.join(root, "jobscan.db"));
  assert.deepEqual(after.listApplications(), before);
  assert.equal(after.events("fixture:board:1").length, eventCount);
  after.close();
});
test("run dry-run does not modify the database", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-run-dry-"));
  assert.equal(run(root, "init").status, 0);
  const before = await stat(path.join(root, "jobscan.db"));
  const result = run(root, "run", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  const after = await stat(path.join(root, "jobscan.db"));
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
});

test("run dry-run leaves a valid legacy config exactly unchanged", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-run-dry-legacy-config-"),
  );
  assert.equal(run(root, "init").status, 0);
  const configPath = path.join(root, "config.yaml");
  const legacyConfig = YAML.stringify({
    version: 1,
    maxApplicationsPerDay: 3,
    sources: [],
    criteria: {
      includeTitles: ["Engineering"],
      excludeTitles: [],
      countries: ["US"],
      remote: true,
      relocation: false,
      currency: "USD",
      postedWithinDays: 30,
      excludedCompanies: [],
      requiredKeywords: [],
      excludedKeywords: [],
      requireWorkAuthorizationMatch: true,
    },
    application: {
      enabled: false,
      autoSubmit: false,
      resumeSource: "./resume.md",
      candidateProfile: "./candidate.yaml",
      hermesCommand: "legacy-only",
    },
  });
  await writeFile(configPath, legacyConfig, { mode: 0o600 });
  const beforeBytes = await readFile(configPath);
  const beforeHash = createHash("sha256").update(beforeBytes).digest("hex");
  const beforeStat = await stat(configPath);
  const beforeEntries = await readdir(root);

  const result = run(root, "run", "--dry-run");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).dryRun, true);
  const afterBytes = await readFile(configPath);
  const afterStat = await stat(configPath);
  assert.deepEqual(afterBytes, beforeBytes);
  assert.equal(createHash("sha256").update(afterBytes).digest("hex"), beforeHash);
  assert.equal(afterStat.mode, beforeStat.mode);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.deepEqual(await readdir(root), beforeEntries);
});

test("run dry-run does not migrate a legacy database", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-run-dry-legacy-"));
  const dbPath = path.join(root, "jobscan.db");
  assert.equal(run(root, "init").status, 0);
  const db = new DatabaseSync(dbPath);
  db.exec("ALTER TABLE applications DROP COLUMN attempt_id");
  db.close();
  const before = await stat(dbPath);
  const filesBefore = await readdir(root);
  const result = run(root, "run", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  const after = await stat(dbPath);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.deepEqual(await readdir(root), filesBefore);
  const inspected = new DatabaseSync(dbPath, { readOnly: true });
  const columns = inspected
    .prepare("PRAGMA table_info(applications)")
    .all() as Array<{ name: string }>;
  inspected.close();
  assert.equal(
    columns.some((column) => column.name === "attempt_id"),
    false,
  );
});

test("doctor reports model and browser readiness independently without requiring Hermes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-doctor-"));
  run(root, "init");
  const config = path.join(root, "config.yaml");
  const parsed = YAML.parse(await readFile(config, "utf8"));
  parsed.ai = { provider: "synthetic", model: "fixture-model" };
  parsed.browser = { backend: "synthetic", headless: true };
  await writeFile(config, YAML.stringify(parsed));
  await writeFile(
    path.join(root, "candidate.yaml"),
    YAML.stringify({
      version: 1,
      identity: { name: "Synthetic Person", email: "synthetic@example.test" },
      workAuthorization: { countries: ["US"], requiresSponsorship: false },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );
  const result = await doctor(root, {
    model: async () => ({ ready: true, detail: "synthetic model probe" }),
    browser: async () => ({
      ready: false,
      detail: "synthetic browser unavailable",
    }),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.model, {
    ready: true,
    detail: "synthetic model probe",
  });
  assert.deepEqual(result.checks.browser, {
    ready: false,
    detail: "synthetic browser unavailable",
  });
  assert.equal(result.checks.hermes.required, false);
  assert.ok(result.errors.every((x) => !/hermes/i.test(x)));
});

test("profile migrate-v0.1 uses setup paths and requires a non-placeholder resume", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-profile-migrate-cli-"),
  );
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  await writeFile(
    path.join(root, "candidate.yaml"),
    YAML.stringify({
      version: 1,
      identity: {
        name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      workAuthorization: {
        countries: ["US"],
        requiresSponsorship: false,
      },
      locations: { countries: ["US"], remote: true, relocation: false },
      approvedAnswers: {},
    }),
  );

  const rejected = run(
    root,
    "profile",
    "migrate-v0.1",
    "legacy",
    "--target",
    "Engineering",
  );
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /resume.*placeholder/);

  await writeFile(
    path.join(root, "resume.md"),
    "# Synthetic Candidate\n\nSynthetic experience.\n",
  );
  const migrated = run(
    root,
    "profile",
    "migrate-v0.1",
    "legacy",
    "--target",
    "Engineering",
  );
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /"version": 2/);
});

test("profile CLI exposes lifecycle, staging decisions, mutation, and readiness", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-profile-cli-"));
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  const created = run(
    root,
    "profile",
    "create",
    "platform",
    "--target",
    "Platform Director",
  );
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /"slug": "platform"/);
  assert.match(run(root, "profile", "list").stdout, /Platform Director/);
  assert.equal(run(root, "profile", "activate", "platform").status, 0);
  assert.equal(
    run(
      root,
      "profile",
      "fact",
      "add",
      "platform",
      "--id",
      "name",
      "--field",
      "identity.name",
      "--value",
      "Synthetic Candidate",
    ).status,
    0,
  );
  assert.equal(
    run(
      root,
      "profile",
      "fact",
      "amend",
      "platform",
      "name",
      "--value",
      "Synthetic Candidate Updated",
      "--provenance",
      "owner:correction",
    ).status,
    0,
  );
  assert.equal(
    run(
      root,
      "profile",
      "fact",
      "supersede",
      "platform",
      "name",
      "--id",
      "preferred-name",
      "--field",
      "identity.name",
      "--value",
      "Synthetic Candidate",
      "--provenance",
      "owner:supersession",
    ).status,
    0,
  );
  const historical = run(root, "profile", "version", "show", "platform", "4");
  assert.equal(historical.status, 0, historical.stderr);
  assert.match(historical.stdout, /Synthetic Candidate Updated/);
  const verified = run(root, "profile", "version", "verify", "platform", "5");
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /"valid": true/);
  const imported = path.join(root, "import.yaml");
  await writeFile(
    imported,
    YAML.stringify({
      synthetic: true,
      facts: [
        {
          id: "email",
          field: "identity.email",
          value: "candidate@example.test",
        },
      ],
    }),
  );
  const staged = run(root, "profile", "import", "platform", imported);
  assert.equal(staged.status, 0, staged.stderr);
  const importId = JSON.parse(staged.stdout).id as string;
  const inspected = run(
    root,
    "profile",
    "import",
    "show",
    "platform",
    importId,
  );
  assert.equal(inspected.status, 0, inspected.stderr);
  assert.match(inspected.stdout, /"status": "staged"/);
  assert.match(inspected.stdout, /candidate@example\.test/);
  const missingActor = run(
    root,
    "profile",
    "import",
    "accept",
    "platform",
    importId,
    "--facts",
    "email",
  );
  assert.equal(missingActor.status, 1);
  assert.match(missingActor.stderr, /actor identity is required/);
  assert.equal(
    run(
      root,
      "profile",
      "import",
      "accept",
      "platform",
      importId,
      "--facts",
      "email",
      "--actor",
      "owner:platform",
    ).status,
    0,
  );
  const readiness = run(
    root,
    "profile",
    "validate",
    "platform",
    "--for",
    "apply",
  );
  assert.equal(readiness.status, 1);
  assert.match(readiness.stdout, /legal\.work_authorized/);
  assert.equal(run(root, "profile", "archive", "platform").status, 0);
  assert.match(
    run(root, "profile", "show", "platform").stdout,
    /"status": "archived"/,
  );
});

test("profile readiness reports current authority, staged evidence, isolation, lifecycle, and application enablement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-readiness-cli-"));
  assert.equal(run(root, "setup", "--non-interactive", "--backend", "playwright").status, 0);
  assert.equal(
    run(root, "profile", "create", "platform", "--target", "Platform Director")
      .status,
    0,
  );
  assert.equal(
    run(root, "profile", "create", "security", "--target", "Security Director")
      .status,
    0,
  );
  assert.equal(run(root, "profile", "activate", "platform").status, 0);
  const source = path.join(root, "readiness-import.yaml");
  await writeFile(
    source,
    YAML.stringify({
      synthetic: true,
      facts: [
        { id: "name", field: "identity.name", value: "Synthetic Candidate" },
        {
          id: "email",
          field: "identity.email",
          value: "candidate@example.test",
        },
        { id: "authorized", field: "legal.work_authorized", value: true },
        {
          id: "sponsorship",
          field: "legal.requires_sponsorship",
          value: false,
        },
      ],
    }),
  );
  const staged = run(root, "profile", "import", "platform", source);
  assert.equal(staged.status, 0, staged.stderr);
  const importId = JSON.parse(staged.stdout).id as string;
  assert.equal(
    run(
      root,
      "profile",
      "import",
      "accept",
      "platform",
      importId,
      "--facts",
      "name",
      "--actor",
      "owner:platform",
    ).status,
    0,
  );

  const resume = run(
    root,
    "profile",
    "validate",
    "platform",
    "--for",
    "resume",
  );
  assert.equal(resume.status, 0, resume.stderr);
  const resumeReport = JSON.parse(resume.stdout);
  assert.equal(resumeReport.ready, true);
  assert.equal(resumeReport.profile.slug, "platform");
  assert.equal(resumeReport.profile.status, "active");
  assert.equal(resumeReport.profile.version, 3);
  assert.equal(resumeReport.authority.valid, true);
  assert.deepEqual(resumeReport.acceptedAuthority, ["identity.name"]);
  assert.deepEqual(
    resumeReport.stagedUnverified.map((item: { field: string }) => item.field),
    ["identity.email", "legal.requires_sponsorship", "legal.work_authorized"],
  );

  const applyBlocked = run(
    root,
    "profile",
    "validate",
    "platform",
    "--for",
    "apply",
  );
  assert.equal(applyBlocked.status, 1);
  const blockedReport = JSON.parse(applyBlocked.stdout);
  assert.deepEqual(blockedReport.missingAuthoritativeFacts, ["identity.email"]);
  assert.deepEqual(blockedReport.missingConfirmedAnswers, [
    "legal.requires_sponsorship",
    "legal.work_authorized",
  ]);
  assert.equal(blockedReport.application.enabled, false);
  assert.ok(blockedReport.blockers.includes("applications_disabled"));
  assert.ok(blockedReport.blockers.includes("missing_authoritative_facts"));
  assert.ok(blockedReport.blockers.includes("missing_confirmed_answers"));

  const isolated = run(
    root,
    "profile",
    "validate",
    "security",
    "--for",
    "resume",
  );
  assert.equal(isolated.status, 1);
  assert.deepEqual(JSON.parse(isolated.stdout).acceptedAuthority, []);

  assert.equal(
    run(
      root,
      "profile",
      "import",
      "accept",
      "platform",
      importId,
      "--facts",
      "email,authorized,sponsorship",
      "--actor",
      "owner:platform",
    ).status,
    0,
  );
  const configPath = path.join(root, "config.yaml");
  const config = YAML.parse(await readFile(configPath, "utf8"));
  config.application.enabled = true;
  await writeFile(configPath, YAML.stringify(config));
  const applyReady = run(
    root,
    "profile",
    "validate",
    "platform",
    "--for",
    "apply",
  );
  assert.equal(applyReady.status, 0, applyReady.stderr);
  const readyReport = JSON.parse(applyReady.stdout);
  assert.equal(readyReport.ready, true);
  assert.equal(readyReport.profile.version, 4);
  assert.notEqual(
    readyReport.profile.manifestHash,
    resumeReport.profile.manifestHash,
  );
  assert.deepEqual(readyReport.stagedUnverified, []);

  assert.equal(run(root, "profile", "archive", "platform").status, 0);
  const archived = run(
    root,
    "profile",
    "validate",
    "platform",
    "--for",
    "scan",
  );
  assert.equal(archived.status, 1);
  assert.ok(JSON.parse(archived.stdout).blockers.includes("profile_archived"));
  const unknown = run(
    root,
    "profile",
    "validate",
    "unknown",
    "--for",
    "resume",
  );
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /profile not found: unknown/);
});

test("resume CLI builds and verifies an immutable master artifact", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-resume-cli-"));
  assert.equal(
    run(root, "profile", "create", "platform", "--target", "Platform Director")
      .status,
    0,
  );
  assert.equal(
    run(
      root,
      "profile",
      "fact",
      "add",
      "platform",
      "--id",
      "name",
      "--field",
      "identity.name",
      "--value",
      "Synthetic Candidate",
    ).status,
    0,
  );
  const built = run(root, "resume", "build", "--profile", "platform");
  assert.equal(built.status, 0, built.stderr);
  const artifact = JSON.parse(built.stdout) as { directory: string };
  const verified = run(
    root,
    "resume",
    "verify",
    "--artifact",
    artifact.directory,
  );
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).valid, true);
});

test("resume CLI tailors a persisted job and shows its exact artifact", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-tailor-cli-"));
  assert.equal(
    run(root, "profile", "create", "platform", "--target", "Platform Director")
      .status,
    0,
  );
  assert.equal(
    run(
      root,
      "profile",
      "fact",
      "add",
      "platform",
      "--id",
      "name",
      "--field",
      "identity.name",
      "--value",
      "Synthetic Candidate",
    ).status,
    0,
  );
  const db = new Store(path.join(root, "jobscan.db"));
  db.upsertJob({
    id: "fixture:platform:1",
    provider: "fixture",
    sourceKey: "platform",
    title: "Platform Director",
    company: "Synthetic Systems",
    canonicalUrl: "https://example.test/jobs/platform-1",
    description: "Lead synthetic distributed systems.\nKubernetes required.",
    locations: [],
  });
  db.close();

  const tailored = run(
    root,
    "resume",
    "tailor",
    "--profile",
    "platform",
    "--job",
    "fixture:platform:1",
  );
  assert.equal(tailored.status, 0, tailored.stderr);
  const artifact = JSON.parse(tailored.stdout) as {
    directory: string;
    manifestPath: string;
  };
  const manifest = JSON.parse(await readFile(artifact.manifestPath, "utf8"));
  assert.equal(manifest.kind, "exact-job");
  assert.equal(manifest.job.id, "fixture:platform:1");
  assert.match(manifest.job.contentHash, /^[a-f0-9]{64}$/);

  const repeated = run(
    root,
    "resume",
    "tailor",
    "--profile",
    "platform",
    "--job",
    "fixture:platform:1",
  );
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout), artifact);

  const shown = run(
    root,
    "resume",
    "show",
    "--profile",
    "platform",
    "--job",
    "fixture:platform:1",
  );
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(JSON.parse(shown.stdout), artifact);

  const changedDb = new Store(path.join(root, "jobscan.db"));
  changedDb.upsertJob({
    id: "fixture:platform:1",
    provider: "fixture",
    sourceKey: "platform",
    title: "Platform Director",
    company: "Synthetic Systems",
    canonicalUrl: "https://example.test/jobs/platform-1",
    description: "Changed synthetic job content.",
    locations: [],
  });
  changedDb.close();
  const stale = run(
    root,
    "resume",
    "show",
    "--profile",
    "platform",
    "--job",
    "fixture:platform:1",
  );
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /artifact not found/);
});
