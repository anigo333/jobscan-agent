import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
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
  await restoreDatabase(archive, path.join(root, "restored.db"));
  const restored = new Store(path.join(root, "restored.db"));
  assert.equal(restored.summary().jobs, 0);
  restored.close();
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
