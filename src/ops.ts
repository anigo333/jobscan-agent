import { copyFile, mkdir, rename, access } from "node:fs/promises";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { loadCandidate, loadConfig } from "./config.js";
export async function backupDatabase(source: string, destination: string) {
  await access(source);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await copyFile(source, destination);
}
export async function restoreDatabase(source: string, destination: string) {
  await access(source);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temp = `${destination}.restore-${process.pid}`;
  await copyFile(source, temp);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(temp);
  const row = db.prepare("PRAGMA integrity_check").get() as any;
  db.close();
  if (row.integrity_check !== "ok")
    throw new Error("backup integrity check failed");
  await rename(temp, destination);
}
export async function doctor(root: string) {
  const errors: string[] = [];
  const warnings: string[] = [];
  let config;
  try {
    config = await loadConfig(root);
  } catch (e) {
    errors.push(`config: ${e instanceof Error ? e.message : e}`);
    return { ok: false, errors, warnings };
  }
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
  if (config.application.enabled) {
    const r = spawnSync(config.application.hermesCommand, ["--version"], {
      encoding: "utf8",
    });
    if (r.error || r.status !== 0) errors.push("Hermes command is unavailable");
  }
  return { ok: errors.length === 0, errors, warnings, node: process.version };
}
