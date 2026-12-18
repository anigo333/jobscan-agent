#!/usr/bin/env node
import * as path from "node:path";
import { homedir } from "node:os";
import { initHome, loadCandidate, loadConfig } from "./config.js";
import { Store, ApplicationStatusSchema } from "./store.js";
import { scan } from "./scanner.js";
import {
  backupDatabase,
  backupHome,
  doctor,
  restoreDatabase,
  restoreHome,
  verifyBackup,
} from "./ops.js";
import {
  ProfileStore,
  type ProfileFact,
  type Readiness,
} from "./onboarding/profiles.js";
import { ResumeStore } from "./resume/artifacts.js";
import { startLocalServer } from "./server/index.js";
import {
  camofoxRuntimeDoctor,
  installCamofoxRuntime,
  removeCamofoxRuntime,
} from "./browser/runtime-manager.js";
import { fileURLToPath } from "node:url";
import {
  diagnosePlaywright,
  installPlaywrightChromium,
} from "./browser/playwright-transport.js";
function option(args: string[], name: string, def?: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
function output(v: unknown) {
  console.log(JSON.stringify(v, null, 2));
}
async function provisionCamofox(home: string, python: string) {
  const sourceWorker = fileURLToPath(
    new URL("../src/browser/workers/camoufox_worker.py", import.meta.url),
  );
  return installCamofoxRuntime(home, {
    version: "0.5.11",
    sourceWorker,
    python,
    provision: true,
  });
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
  if (command === "init" || command === "setup") {
    await initHome(home);
    const db = new Store(path.join(home, "jobscan.db"));
    db.close();
    console.log(
      `Jobscan ${command === "setup" ? "setup complete" : "initialized"} at ${home}`,
    );
    if (command === "setup") {
      output(await installPlaywrightChromium());
      if (rest.includes("--with-camofox"))
        output(
          await provisionCamofox(home, option(rest, "--python", "python3")!),
        );
      else
        console.log(
          "Optional Camoufox runtime was not installed; rerun setup --with-camofox to provision it.",
        );
    }
    return;
  }
  if (command === "doctor") {
    const result = await doctor(home);
    output(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "browser") {
    const [action, backend] = rest;
    if (action === "doctor") {
      const report = {
        playwright: await diagnosePlaywright(),
        camofox: await camofoxRuntimeDoctor(home),
      };
      output(report);
      if (!report.playwright.ready && !report.camofox.available)
        process.exitCode = 1;
      return;
    }
    if (backend !== "camofox" && backend !== "playwright")
      throw new Error("browser install/remove supports camofox or playwright");
    if (action === "remove") {
      if (backend === "playwright")
        throw new Error("Playwright browser removal is managed by Playwright");
      await removeCamofoxRuntime(home);
      output({ removed: true, backend: "camofox" });
      return;
    }
    if (action === "install") {
      if (backend === "playwright") output(await installPlaywrightChromium());
      else
        output(
          await provisionCamofox(home, option(rest, "--python", "python3")!),
        );
      return;
    }
    throw new Error(`Unknown browser command: ${action ?? ""}`);
  }
  if (command === "start" && rest.includes("--check")) {
    await loadConfig(home);
    output({ service: "jobscan", bind: "127.0.0.1", ready: true });
    return;
  }
  if (command === "start") {
    await loadConfig(home);
    const host = option(rest, "--host", "127.0.0.1")!;
    const port = Number(option(rest, "--port", "3210"));
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error("port must be an integer from 0 through 65535");
    const service = await startLocalServer(home, {
      host,
      port,
      authToken: process.env.JOBSCAN_AUTH_TOKEN,
      allowPublicBind: rest.includes("--allow-public-bind"),
      log: (event) => console.error(JSON.stringify(event)),
    });
    console.log(
      `Jobscan local UI: http://${service.host}:${service.port}/?token=${encodeURIComponent(service.authToken)}`,
    );
    await new Promise<void>((resolve) => {
      const shutdown = () => void service.close().then(resolve);
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }
  if (command === "backup") {
    const [action, target] = rest;
    if (action === "create")
      output(await backupHome(home, path.resolve(target!)));
    else if (action === "verify") {
      const result = await verifyBackup(path.resolve(target!));
      output(result);
      if (!result.valid) process.exitCode = 1;
    } else if (action === "restore") {
      await restoreHome(path.resolve(target!), home);
      output({ restored: home });
    } else {
      await backupDatabase(
        path.join(home, "jobscan.db"),
        path.resolve(action!),
      );
    }
    return;
  }
  if (command === "restore") {
    await restoreDatabase(
      path.resolve(rest[0]!),
      path.join(home, "jobscan.db"),
    );
    return;
  }
  if (command === "profile") {
    const profiles = new ProfileStore(home);
    try {
      await profileCommand(profiles, rest, home);
    } finally {
      profiles.close();
    }
    return;
  }
  if (command === "resume") {
    const profiles = new ProfileStore(home);
    try {
      const resumes = new ResumeStore(home, profiles);
      const [action] = rest;
      if (action === "build")
        output(await resumes.buildMaster(option(rest, "--profile")!));
      else if (action === "tailor") {
        const db = new Store(path.join(home, "jobscan.db"), { readOnly: true });
        try {
          const jobId = option(rest, "--job")!;
          const job = db.getJob(jobId);
          if (!job) throw new Error(`job not found: ${jobId}`);
          output(
            await resumes.tailorStoredJob(option(rest, "--profile")!, job),
          );
        } finally {
          db.close();
        }
      } else if (action === "show") {
        const db = new Store(path.join(home, "jobscan.db"), { readOnly: true });
        try {
          const jobId = option(rest, "--job")!;
          const job = db.getJob(jobId);
          if (!job) throw new Error(`job not found: ${jobId}`);
          output(await resumes.showStoredJob(option(rest, "--profile")!, job));
        } finally {
          db.close();
        }
      } else if (action === "verify") {
        const result = await resumes.verify(option(rest, "--artifact")!);
        output(result);
        if (!result.valid) process.exitCode = 1;
      } else throw new Error(`Unknown resume command: ${action ?? ""}`);
    } finally {
      profiles.close();
    }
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
      let scannerIdentity:
        | typeof candidate
        | {
            profileId: string;
            profileVersion: number;
            candidate: typeof candidate;
          } = candidate;
      if (config.activeProfile) {
        const profiles = new ProfileStore(home);
        try {
          const active = profiles.show(config.activeProfile);
          if (active.status !== "active")
            throw new Error("configured scanner profile is not active");
          const readiness = profiles.readiness(config.activeProfile, "scan");
          if (!readiness.ready)
            throw new Error(
              `configured scanner profile is not ready: ${readiness.blockers.join(",")}`,
            );
          scannerIdentity = {
            profileId: active.id,
            profileVersion: active.version,
            candidate,
          };
        } finally {
          profiles.close();
        }
      }
      output(await scan(config, scannerIdentity, db));
      if (command === "scan") return;
      await apply(home, config, db, rest.includes("--dry-run"));
      return;
    }
    if (command === "apply") {
      await apply(home, await loadConfig(home), db, rest.includes("--dry-run"));
      return;
    }
    if (command === "retry") {
      db.retryAttempt(Number(rest[0]));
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
          Number(id),
          option(rest, "--worker")!,
          option(rest, "--attempt")!,
        );
        return;
      }
      if (action === "finish") {
        db.finish(
          Number(id),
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

function factValue(value: string): ProfileFact["value"] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed === "string" ||
      typeof parsed === "number" ||
      typeof parsed === "boolean" ||
      (Array.isArray(parsed) &&
        parsed.every((item) => typeof item === "string"))
    )
      return parsed;
  } catch {
    // Plain CLI strings are valid fact values.
  }
  return value;
}

function stringListOption(args: string[], name: string) {
  const value = option(args, name);
  if (value === undefined) return undefined;
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => typeof item === "string" && item.length > 0)
  )
    throw new Error(`${name} must be a JSON array of non-empty strings`);
  return parsed;
}

async function profileCommand(
  profiles: ProfileStore,
  args: string[],
  home: string,
) {
  const [action, ...rest] = args;
  if (action === "create")
    output(profiles.create(rest[0]!, option(rest, "--target")!));
  else if (action === "list") output(profiles.list());
  else if (action === "show") output(profiles.show(rest[0]!));
  else if (action === "version") {
    const [operation, slug, rawVersion] = rest;
    const version = Number(rawVersion);
    if (!Number.isInteger(version) || version < 1)
      throw new Error("profile version must be a positive integer");
    if (operation === "show") output(profiles.showVersion(slug!, version));
    else if (operation === "verify") {
      const result = profiles.verifyVersion(slug!, version);
      output(result);
      if (!result.valid) process.exitCode = 1;
    } else
      throw new Error(`Unknown profile version command: ${operation ?? ""}`);
  } else if (action === "activate") output(profiles.activate(rest[0]!));
  else if (action === "archive") output(profiles.archive(rest[0]!));
  else if (action === "validate") {
    const purpose = option(rest, "--for") as Readiness;
    const config = await loadConfig(home);
    const result = profiles.readiness(
      rest[0]!,
      purpose,
      config.application.enabled,
    );
    output(result);
    if (!result.ready) process.exitCode = 1;
  } else if (action === "migrate-v0.1") {
    output(
      await profiles.migrateLegacyCandidate(
        rest[0]!,
        option(rest, "--target")!,
        option(rest, "--candidate", path.join(home, "candidate.yaml"))!,
        option(rest, "--resume", path.join(home, "resume.md"))!,
      ),
    );
  } else if (action === "import") {
    const [decision, slug, importId] = rest;
    if (decision === "accept" || decision === "reject") {
      const factIds = option(rest, "--facts")?.split(",").filter(Boolean) ?? [];
      const actor = option(rest, "--actor")!;
      output(
        decision === "accept"
          ? profiles.acceptImport(slug!, importId!, factIds, actor)
          : profiles.rejectImport(slug!, importId!, factIds, actor),
      );
    } else if (decision === "show")
      output(profiles.showImport(slug!, importId!));
    else if (decision === "list") output(profiles.listImports(slug!));
    else output(await profiles.stageImport(decision!, slug!));
  } else if (action === "fact") {
    const [mutation, slug, factId] = rest;
    if (mutation === "add")
      output(
        profiles.addFact(slug!, {
          id: option(rest, "--id")!,
          field: option(rest, "--field")!,
          value: factValue(option(rest, "--value")!),
          authority: "verified",
          provenance: option(rest, "--provenance", "owner")!,
          ownership: { profile: slug! },
          allowedVariants: stringListOption(rest, "--allowed-variants"),
          prohibitedInferences: stringListOption(
            rest,
            "--prohibited-inferences",
          ),
        }),
      );
    else if (mutation === "amend")
      output(
        profiles.amendFact(
          slug!,
          factId!,
          factValue(option(rest, "--value")!),
          option(rest, "--provenance"),
        ),
      );
    else if (mutation === "supersede")
      output(
        profiles.supersedeFact(slug!, factId!, {
          id: option(rest, "--id")!,
          field: option(rest, "--field")!,
          value: factValue(option(rest, "--value")!),
          authority: "verified",
          provenance: option(rest, "--provenance", "owner")!,
        }),
      );
    else throw new Error(`Unknown profile fact command: ${mutation ?? ""}`);
  } else throw new Error(`Unknown profile command: ${action ?? ""}`);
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
  throw new Error(
    "built-in application runtime is not implemented; no external worker was launched",
  );
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
