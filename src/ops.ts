import { mkdir, rename, access, rm, chmod } from "node:fs/promises";
import * as path from "node:path";
import { loadCandidate, loadConfig } from "./config.js";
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
type Diagnostic = { ready: boolean; detail: string };
type DiagnosticProbes = {
  model: (
    config: Awaited<ReturnType<typeof loadConfig>>,
  ) => Promise<Diagnostic>;
  browser: (
    config: Awaited<ReturnType<typeof loadConfig>>,
  ) => Promise<Diagnostic>;
};
const defaultProbes: DiagnosticProbes = {
  model: async (config) => ({
    ready: false,
    detail:
      config.ai.provider === "unconfigured"
        ? "model provider is not configured"
        : `no diagnostic adapter is available for ${config.ai.provider}`,
  }),
  browser: async (config) => ({
    ready: false,
    detail:
      config.browser.backend === "unconfigured"
        ? "browser backend is not configured"
        : `no diagnostic adapter is available for ${config.browser.backend}`,
  }),
};
export async function doctor(
  root: string,
  probes: DiagnosticProbes = defaultProbes,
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
  let candidate;
  try {
    candidate = await loadCandidate(root, config.application.candidateProfile);
  } catch (e) {
    errors.push(`candidate: ${e instanceof Error ? e.message : e}`);
  }
  if (candidate?.identity.email === "candidate@example.com")
    errors.push("candidate profile still contains the placeholder identity");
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
