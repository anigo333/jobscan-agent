import {
  mkdir,
  rename,
  access,
  rm,
  chmod,
  readdir,
  copyFile,
  readFile,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { loadCandidate, loadConfig } from "./config.js";
import { resolveModelApiKey } from "./secret-reference.js";
export async function backupDatabase(source: string, destination: string) {
  await access(source);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temp = `${destination}.backup-${process.pid}`;
  await rm(temp, { force: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(source);
  try {
    db.exec(`VACUUM INTO '${temp.split("'").join("''")}'`);
    const check = new DatabaseSync(temp);
    try {
      const row = check.prepare("PRAGMA integrity_check").get() as any;
      if (row.integrity_check !== "ok")
        throw new Error("backup integrity check failed");
    } finally {
      check.close();
    }
    await chmod(temp, 0o600);
    await rename(temp, destination);
    await chmod(destination, 0o600);
  } finally {
    db.close();
    await rm(temp, { force: true });
  }
}
export async function restoreDatabase(source: string, destination: string) {
  await access(source);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temp = `${destination}.restore-${process.pid}`;
  await rm(temp, { force: true });
  const { DatabaseSync } = await import("node:sqlite");
  const sourceDb = new DatabaseSync(source, { readOnly: true });
  try {
    sourceDb.exec(`VACUUM INTO '${temp.split("'").join("''")}'`);
  } finally {
    sourceDb.close();
  }
  const db = new DatabaseSync(temp);
  const row = db.prepare("PRAGMA integrity_check").get() as any;
  db.close();
  if (row.integrity_check !== "ok")
    throw new Error("backup integrity check failed");
  await chmod(temp, 0o600);
  await rename(temp, destination);
  await chmod(destination, 0o600);
}
type BackupFile = { path: string; sha256: string; bytes: number };
type BackupManifest = {
  format: "jobscan-backup-v1";
  createdAt: string;
  files: BackupFile[];
};
const BACKUP_MANIFEST = "manifest.json";
const ignoredBackupEntries = new Set([
  "backups",
  "jobscan.db-wal",
  "jobscan.db-shm",
]);

async function hashFile(file: string) {
  const data = await readFile(file);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.byteLength,
  };
}

async function privateFiles(root: string, relative = ""): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(path.join(root, relative), {
    withFileTypes: true,
  })) {
    const child = path.join(relative, entry.name);
    if (!relative && ignoredBackupEntries.has(entry.name)) continue;
    if (entry.isSymbolicLink())
      throw new Error(`backup refuses symbolic link: ${child}`);
    if (entry.isDirectory()) result.push(...(await privateFiles(root, child)));
    else if (entry.isFile()) result.push(child);
  }
  return result.sort();
}

export async function backupHome(root: string, destination: string) {
  await access(path.join(root, "jobscan.db"));
  const temp = `${destination}.backup-${process.pid}`;
  await rm(temp, { recursive: true, force: true });
  await mkdir(temp, { recursive: true, mode: 0o700 });
  try {
    await backupDatabase(
      path.join(root, "jobscan.db"),
      path.join(temp, "jobscan.db"),
    );
    for (const relative of await privateFiles(root)) {
      if (relative === "jobscan.db") continue;
      const target = path.join(temp, relative);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(path.join(root, relative), target);
      await chmod(target, 0o600);
    }
    const files: BackupFile[] = [];
    for (const relative of await privateFiles(temp))
      files.push({
        path: relative,
        ...(await hashFile(path.join(temp, relative))),
      });
    const manifest: BackupManifest = {
      format: "jobscan-backup-v1",
      createdAt: new Date().toISOString(),
      files,
    };
    await writeFile(
      path.join(temp, BACKUP_MANIFEST),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rm(destination, { recursive: true, force: true });
    await rename(temp, destination);
    return manifest;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function verifyBackup(root: string) {
  const errors: string[] = [];
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(
      await readFile(path.join(root, BACKUP_MANIFEST), "utf8"),
    ) as BackupManifest;
  } catch (error) {
    return {
      valid: false,
      errors: [`manifest: ${error instanceof Error ? error.message : error}`],
    };
  }
  if (manifest.format !== "jobscan-backup-v1")
    errors.push("unsupported backup format");
  const expected = new Set(manifest.files.map((file) => file.path));
  for (const relative of await privateFiles(root)) {
    if (relative !== BACKUP_MANIFEST && !expected.has(relative))
      errors.push(`unlisted file: ${relative}`);
  }
  for (const file of manifest.files) {
    if (
      path.isAbsolute(file.path) ||
      file.path.split(path.sep).includes("..")
    ) {
      errors.push(`unsafe path: ${file.path}`);
      continue;
    }
    try {
      const actual = await hashFile(path.join(root, file.path));
      if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes)
        errors.push(`hash mismatch: ${file.path}`);
    } catch {
      errors.push(`missing file: ${file.path}`);
    }
  }
  if (!expected.has("jobscan.db"))
    errors.push("database is missing from manifest");
  if (!errors.length) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(root, "jobscan.db"), {
      readOnly: true,
    });
    try {
      const check = db.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      if (check.integrity_check !== "ok")
        errors.push("database integrity check failed");
    } finally {
      db.close();
    }
  }
  return { valid: errors.length === 0, errors, manifest };
}

export async function restoreHome(source: string, destination: string) {
  const verified = await verifyBackup(source);
  if (!verified.valid)
    throw new Error(
      `backup verification failed: ${verified.errors.join(", ")}`,
    );
  try {
    await access(destination);
    throw new Error("restore destination already exists");
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "restore destination already exists"
    )
      throw error;
  }
  const temp = `${destination}.restore-${process.pid}`;
  await rm(temp, { recursive: true, force: true });
  await mkdir(temp, { recursive: true, mode: 0o700 });
  try {
    for (const file of verified.manifest!.files) {
      const target = path.join(temp, file.path);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(path.join(source, file.path), target);
      await chmod(target, 0o600);
    }
    await rename(temp, destination);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

type Diagnostic = { ready: boolean; detail: string };
type DiagnosticProbes = {
  model: (
    config: Awaited<ReturnType<typeof loadConfig>>,
  ) => Promise<Diagnostic>;
  browser: (
    config: Awaited<ReturnType<typeof loadConfig>>,
  ) => Promise<Diagnostic>;
};
function defaultProbes(root: string): DiagnosticProbes {
  return {
    model: async (config) => {
      if (config.ai.provider === "unconfigured")
        return { ready: false, detail: "model provider is not configured" };
      await resolveModelApiKey(root, config.ai.apiKey);
      return {
        ready: true,
        detail: `model provider ${config.ai.provider} credential reference resolved`,
      };
    },
    browser: async (config) => ({
      ready: false,
      detail:
        config.browser.backend === "unconfigured"
          ? "browser backend is not configured"
          : `no diagnostic adapter is available for ${config.browser.backend}`,
    }),
  };
}
export async function doctor(
  root: string,
  probes: DiagnosticProbes = defaultProbes(root),
  options: Readonly<{ evaluation?: boolean }> = {},
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const checks: {
    model?: Diagnostic;
    browser?: Diagnostic;
    hermes: { required: false; enabled?: boolean };
  } = { hermes: { required: false } };
  let config;
  try {
    config = await loadConfig(root);
  } catch (e) {
    errors.push(`config: ${e instanceof Error ? e.message : e}`);
    return { ok: false, errors, warnings, checks };
  }
  checks.hermes.enabled = config.integrations.hermes.enabled;
  if (options.evaluation) {
    if (config.application.enabled)
      errors.push("evaluation doctor requires applications to remain disabled");
    if (config.sources.length)
      errors.push("evaluation doctor requires sources to remain unconfigured");
  }
  let candidate;
  try {
    candidate = await loadCandidate(root, config.application.candidateProfile);
  } catch (e) {
    errors.push(`candidate: ${e instanceof Error ? e.message : e}`);
  }
  if (candidate?.identity.email === "candidate@example.com") {
    const message = "candidate profile still contains the placeholder identity";
    if (options.evaluation) warnings.push(message);
    else errors.push(message);
  }
  try {
    await access(path.resolve(root, config.application.resumeSource));
  } catch {
    errors.push("resume source is missing");
  }
  [checks.model, checks.browser] = await Promise.all([
    probes.model(config),
    probes.browser(config),
  ]);
  if (!checks.model.ready) errors.push(`model: ${checks.model.detail}`);
  if (!checks.browser.ready) errors.push(`browser: ${checks.browser.detail}`);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checks,
    node: process.version,
  };
}
