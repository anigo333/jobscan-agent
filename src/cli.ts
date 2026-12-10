#!/usr/bin/env node
import * as path from "node:path";
import { homedir } from "node:os";
import { initHome, loadCandidate, loadConfig } from "./config.js";
import { Store, ApplicationStatusSchema } from "./store.js";
import { scan } from "./scanner.js";
import { backupDatabase, doctor, restoreDatabase } from "./ops.js";
import { buildHermesPrompt, runClaim } from "./runner.js";
function option(args: string[], name: string, def?: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
function output(v: unknown) {
  console.log(JSON.stringify(v, null, 2));
}
async function main() {
  const args = process.argv.slice(2);
  const home = path.resolve(
    option(
      args,
      "--home",
      process.env.JOBSCAN_HOME ?? path.join(homedir(), ".jobscan"),
    )!,
  );
  const filtered = args.filter(
    (x, i) => x !== "--home" && args[i - 1] !== "--home",
  );
  const [command, ...rest] = filtered;
  if (command === "init") {
    await initHome(home);
    const db = new Store(path.join(home, "jobscan.db"));
    db.close();
    console.log(`Jobscan initialized at ${home}`);
    return;
  }
  if (command === "doctor") {
    const result = await doctor(home);
    output(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "backup") {
    await backupDatabase(path.join(home, "jobscan.db"), path.resolve(rest[0]!));
    return;
  }
  if (command === "restore") {
    await restoreDatabase(
      path.resolve(rest[0]!),
      path.join(home, "jobscan.db"),
    );
    return;
  }
  const databaseFile = path.join(home, "jobscan.db");
  const readOnlyRun = command === "run" && rest.includes("--dry-run");
  const db = new Store(databaseFile, { readOnly: readOnlyRun });
  try {
    if (command === "status") {
      output(db.summary());
      return;
    }
    if (command === "jobs") {
      const decision = option(rest, "--decision");
      const rows = decision
        ? db
            .raw()
            .prepare(
              "SELECT j.*,e.decision,e.reasons_json FROM jobs j JOIN evaluations e ON e.job_id=j.id WHERE e.decision=? ORDER BY e.id DESC",
            )
            .all(decision)
        : db.raw().prepare("SELECT * FROM jobs").all();
      output(rows);
      return;
    }
    if (command === "scan" || command === "run") {
      const config = await loadConfig(home);
      if (command === "run" && rest.includes("--dry-run")) {
        await apply(home, config, db, true);
        return;
      }
      const candidate = await loadCandidate(
        home,
        config.application.candidateProfile,
      );
      output(await scan(config, candidate, db));
      if (command === "scan") return;
      await apply(home, config, db, rest.includes("--dry-run"));
      return;
    }
    if (command === "apply") {
      await apply(home, await loadConfig(home), db, rest.includes("--dry-run"));
      return;
    }
    if (command === "retry") {
      db.retry(rest[0]!);
      return;
    }
    if (command === "application") {
      const [action, id] = rest;
      if (action === "start") {
        output(
          db.claim(
            option(rest, "--worker", `worker-${process.pid}`)!,
            Number(option(rest, "--lease", "300")),
          ),
        );
        return;
      }
      if (action === "heartbeat") {
        db.heartbeat(
          id!,
          option(rest, "--worker")!,
          option(rest, "--attempt")!,
        );
        return;
      }
      if (action === "finish") {
        db.finish(
          id!,
          ApplicationStatusSchema.parse(option(rest, "--status")),
          {
            evidencePath: option(rest, "--evidence"),
            reason: option(rest, "--reason"),
            worker: option(rest, "--worker"),
            attemptId: option(rest, "--attempt"),
          },
        );
        return;
      }
    }
    throw new Error(`Unknown command: ${command ?? ""}`);
  } finally {
    db.close();
  }
}
async function apply(
  home: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
  db: Store,
  dry: boolean,
) {
  if (!config.application.enabled && !dry)
    throw new Error("applications are disabled");
  if (dry) {
    output({
      dryRun: true,
      queued: db.listQueued(config.maxApplicationsPerDay),
    });
    return;
  }
  db.recoverExpired();
  const today = new Date().toISOString().slice(0, 10);
  let launched = 0;
  while (db.countSubmittedOn(today) + launched < config.maxApplicationsPerDay) {
    const claim = db.claim(`worker-${process.pid}`, 35 * 60);
    if (!claim) break;
    const job = db.getJob(claim.jobId);
    if (!job) throw new Error("claimed job missing");
    const outputDir = path.join(
      home,
      "applications",
      claim.jobId.replace(/[^a-zA-Z0-9._-]/g, "_"),
    );
    const prompt = buildHermesPrompt({
      job,
      resumePath: path.resolve(home, config.application.resumeSource),
      candidatePath: path.resolve(home, config.application.candidateProfile),
      outputDir,
      callbackCommand: [
        "jobscan",
        "--home",
        home,
        "application",
        "finish",
        claim.jobId,
        "--worker",
        claim.worker,
        "--attempt",
        claim.attemptId,
      ],
      autoSubmit: config.application.autoSubmit,
    });
    await runClaim(db, claim, {
      command: config.application.hermesCommand,
      args: [
        "chat",
        "--skills",
        "resume-tailoring,job-applications",
        "--query",
        prompt,
        "--quiet",
        "--source",
        "tool",
      ],
      timeoutMs: 30 * 60_000,
    });
    launched++;
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
