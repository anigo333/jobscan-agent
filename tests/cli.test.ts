import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import { backupDatabase, restoreDatabase, doctor } from "../src/ops.js";

const run = (root: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--home", root, ...args],
    { cwd: process.cwd(), encoding: "utf8" },
  );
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

test("doctor fails closed on placeholder candidate and missing hermes for enabled applications", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-doctor-"));
  run(root, "init");
  const config = path.join(root, "config.yaml");
  const text = await (
    await import("node:fs/promises")
  ).readFile(config, "utf8");
  await writeFile(
    config,
    text
      .replace("enabled: false", "enabled: true")
      .replace(
        "hermesCommand: hermes",
        "hermesCommand: definitely-missing-command",
      ),
  );
  const result = await doctor(root);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((x) => /candidate|hermes/i.test(x)));
});
