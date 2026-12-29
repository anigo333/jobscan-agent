#!/usr/bin/env node
import * as path from "node:path";
import { homedir } from "node:os";
import { initHome, loadCandidate, loadConfig } from "./config.js";
import { Store, ApplicationStatusSchema } from "./store.js";
import { criteriaVersion, scan } from "./scanner.js";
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
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  diagnosePlaywright,
  installPlaywrightChromium,
} from "./browser/playwright-transport.js";
import {
  assembleStandaloneAuthority,
  executeApplicationQueue,
  inspectApplicationQueue,
  parseApplicationLimit,
  type StandaloneRuntimeOverrides,
} from "./application/runtime-factory.js";
import {
  loadExactCanaryAuthorization,
  submitExactCanary,
} from "./application/canary.js";
import { runSetupWizard } from "./setup-wizard.js";
const ROOT_HELP = `Usage: jobscan <command> [options]

Commands:
  init | setup              Guided private setup (or neutral --non-interactive setup)
  scan | run                Scan configured sources
  apply                     Inspect or execute the application queue
  canary submit             Run one private digest-bound exact-target canary
  applications              List, show, retry, or reconcile applications
  profile | resume          Manage candidate authority and resume artifacts
  browser | doctor | start  Diagnose or run local services

Setup options:
  --non-interactive             Preserve the neutral backward-compatible evaluation setup
  --backend camofox|playwright  Provision Camofox (default) or explicitly opt into Playwright

Run jobscan <command> --help for command details.`;
const APPLY_HELP = `Usage: jobscan apply [--profile <slug>] [--dry-run]
       jobscan apply --profile <slug> --mode autonomous [--limit <count>]

Execution is disabled by default and requires an active apply-ready profile.`;
const DOCTOR_HELP = `Usage: jobscan doctor [--evaluation]

--evaluation verifies a first-run installation with sources unconfigured and
applications disabled, without private candidate facts or a model provider.
Strict doctor remains required before configuring sources or applications.`;
const APPLICATIONS_HELP = `Usage: jobscan applications <command>

Commands:
  list
  show <application-id>
  retry <application-id>
  reconcile <application-id>`;
function helpText(args: readonly string[]) {
  const filtered = args.filter(
    (value, index) => value !== "--home" && args[index - 1] !== "--home",
  );
  if (filtered[0] === "--help" || filtered[0] === "-h") return ROOT_HELP;
  if (!filtered.includes("--help") && !filtered.includes("-h"))
    return undefined;
  if (filtered[0] === "apply") return APPLY_HELP;
  if (filtered[0] === "doctor") return DOCTOR_HELP;
  if (filtered[0] === "applications") return APPLICATIONS_HELP;
  return ROOT_HELP;
}
function option(args: string[], name: string, def?: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
}
function output(v: unknown) {
  console.log(JSON.stringify(v, null, 2));
}
function autonomousResultOutput(
  results: readonly Readonly<{ status: string; reason?: string }>[],
) {
  return results.map(({ status, reason }) => ({
    status,
    ...(reason ? { reason } : {}),
  }));
}
async function applicationRuntimeOverrides(
  home: string,
  jobId: string,
): Promise<StandaloneRuntimeOverrides> {
  const modulePath = process.env.JOBSCAN_TEST_RUNTIME_MODULE;
  if (!modulePath) return {};
  const resolved = path.resolve(modulePath);
  const fixtureRoot = `${path.resolve("tests/fixtures")}${path.sep}`;
  if (
    process.env.NODE_ENV !== "test" ||
    !resolved.startsWith(fixtureRoot) ||
    !resolved.endsWith(".ts") ||
    !jobId.startsWith("synthetic:")
  )
    throw new Error(
      "test runtime composition is restricted to synthetic fixtures",
    );
  const module = (await import(pathToFileURL(resolved).href)) as {
    createApplicationRuntimeOverrides?: (input: {
      home: string;
      jobId: string;
    }) => Promise<StandaloneRuntimeOverrides>;
  };
  if (!module.createApplicationRuntimeOverrides)
    throw new Error("test runtime composition module is invalid");
  return module.createApplicationRuntimeOverrides({ home, jobId });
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
  const help = helpText(args);
  if (help) {
    console.log(help);
    return;
  }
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
    if (command === "setup" && !rest.includes("--non-interactive")) {
      await runSetupWizard(home, undefined, () =>
        provisionCamofox(home, option(rest, "--python", "python3")!),
      );
      return;
    }
    const requestedBackend = option(rest, "--backend", "camofox");
    if (requestedBackend !== "camofox" && requestedBackend !== "playwright")
      throw new Error("setup backend must be camofox or playwright");
    await initHome(home, { browserBackend: requestedBackend });
    const db = new Store(path.join(home, "jobscan.db"));
    db.close();
    console.log(
      `Jobscan ${command === "setup" ? "setup complete" : "initialized"} at ${home}`,
    );
    if (command === "setup") {
      if (requestedBackend === "camofox")
        output(
          await provisionCamofox(home, option(rest, "--python", "python3")!),
        );
      else output(await installPlaywrightChromium());
    }
    return;
  }
  if (command === "doctor") {
    const evaluation = rest.includes("--evaluation");
    const result = evaluation
      ? await doctor(
          home,
          {
            model: async () => ({
              ready: true,
              detail: "model provider is not required for application-disabled evaluation",
            }),
            browser: async (config) => {
              if (config.browser.backend === "playwright")
                return diagnosePlaywright();
              const diagnostic = await camofoxRuntimeDoctor(home);
              return {
                ready: diagnostic.available,
                detail: diagnostic.available
                  ? "managed Camoufox runtime launch verified"
                  : diagnostic.detail,
              };
            },
          },
          { evaluation: true },
        )
      : await doctor(home);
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
  if (command === "canary") {
    const [action] = rest;
    if (action !== "submit")
      throw new Error(
        "Usage: jobscan canary submit --authorization-file <path> --authorize-exact-target <sha256>",
      );
    const authorizationFile = option(rest, "--authorization-file");
    const authorizedDigest = option(rest, "--authorize-exact-target");
    if (!authorizationFile || !authorizedDigest)
      throw new Error(
        "exact canary authorization file and digest are required",
      );
    const loaded = await loadExactCanaryAuthorization(
      path.resolve(authorizationFile),
      authorizedDigest,
    );
    const config = await loadConfig(home, { migrate: false });
    const canaryStore = new Store(path.join(home, "jobscan.db"));
    try {
      output(
        await submitExactCanary({
          home,
          config,
          store: canaryStore,
          loaded,
        }),
      );
    } finally {
      canaryStore.close();
    }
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
  const readOnlyRun =
    (command === "run" || command === "apply") && rest.includes("--dry-run");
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
      const config = await loadConfig(home, {
        migrate: !(command === "run" && rest.includes("--dry-run")),
      });
      if (command === "run" && rest.includes("--dry-run")) {
        await apply(home, config, db, [
          "--profile",
          config.activeProfile ?? "",
          "--dry-run",
        ]);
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
      await apply(home, config, db, rest);
      return;
    }
    if (command === "apply") {
      await apply(home, await loadConfig(home, { migrate: false }), db, rest);
      return;
    }
    if (command === "applications") {
      const [action, rawId] = rest;
      if (action === "list") {
        output({ applications: db.listApplications() });
        return;
      }
      const id = Number(rawId);
      if (!Number.isInteger(id) || id < 1)
        throw new Error("application id must be a positive integer");
      const application = db.listApplications().find((row) => row.id === id);
      if (!application) throw new Error("application not found");
      if (action === "show") {
        output({
          application,
          attempts: db.listAttempts().filter((row) => row.applicationId === id),
        });
        return;
      }
      if (action === "retry") {
        db.retryAttempt(id);
        output({ applicationId: id, status: "queued" });
        return;
      }
      if (action === "reconcile") {
        if (
          application.status !== "submission_uncertain" &&
          application.status !== "queued" &&
          application.status !== "submitted"
        )
          throw new Error("application is not awaiting reconciliation");
        if (application.status !== "submission_uncertain") {
          output({ status: application.status });
          return;
        }
        const attempt = db.getApplicationAttempt(id);
        if (!attempt) throw new Error("application attempt not found");
        const profiles = new ProfileStore(home);
        try {
          const profile = profiles
            .list()
            .find((row) => row.id === attempt.profileId);
          if (!profile)
            throw new Error("application profile authority not found");
          const config = await loadConfig(home, { migrate: false });
          const overrides = await applicationRuntimeOverrides(
            home,
            String(application.jobId),
          );
          const authority = await assembleStandaloneAuthority({
            home,
            config,
            store: db,
            profileSlug: String(profile.slug),
            jobId: String(application.jobId),
            allowUncertain: true,
            ...overrides,
          });
          const status = await authority.coordinator.reconcile(id);
          output({ status });
          if (status === "submission_uncertain") process.exitCode = 1;
          return;
        } finally {
          profiles.close();
        }
      }
      throw new Error(`Unknown applications command: ${action ?? ""}`);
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
  args: string[],
) {
  const dry = args.includes("--dry-run");
  const profileSlug = option(args, "--profile") ?? config.activeProfile;
  if (!profileSlug && !dry) throw new Error("--profile is required");
  if (!config.application.enabled && !dry)
    throw new Error("applications are disabled");
  const requestedLimit = dry
    ? config.application.maxApplicationsPerDay
    : parseApplicationLimit(option(args, "--limit"));
  if (!dry && option(args, "--mode") !== "autonomous")
    throw new Error("--mode autonomous is required");
  if (dry) {
    output({
      dryRun: true,
      profile: profileSlug ?? null,
      queued: db.listQueued(requestedLimit),
    });
    return;
  }
  if (!profileSlug) throw new Error("--profile is required");
  const shutdown = new AbortController();
  const terminate = () => shutdown.abort(new Error("SIGTERM"));
  process.once("SIGTERM", terminate);
  const profiles = new ProfileStore(home);
  try {
    const active = profiles.show(profileSlug);
    if (active.status !== "active")
      throw new Error("application profile is not active");
    if (config.activeProfile && config.activeProfile !== profileSlug)
      throw new Error("requested profile is not the configured active profile");
    const readiness = profiles.readiness(profileSlug, "apply", true);
    if (!readiness.ready)
      throw new Error(
        `application profile is not ready: ${readiness.blockers.join(",")}`,
      );
    const adapters = (
      await applicationRuntimeOverrides(home, "synthetic:queue-inspection")
    ).adapters;
    const admission = inspectApplicationQueue(db, {
      profileId: active.id,
      profileVersion: active.version,
      criteriaVersion: criteriaVersion(config.criteria),
      allowedAdapters: config.application.allowedAdapters,
      maxApplicationsPerDay: config.application.maxApplicationsPerDay,
      // Expired attempts still count as applying until authorized recovery runs.
      // Defer only this lifecycle-dependent gate; every other admission gate is checked first.
      maxConcurrent: Number.MAX_SAFE_INTEGER,
      limit: requestedLimit,
      terminationSignal: shutdown.signal,
      adapters,
    });
    if (
      admission.length > 0 &&
      !admission.some(({ status }) => status === "eligible")
    ) {
      output({
        mode: "autonomous",
        limit: requestedLimit,
        results: autonomousResultOutput(admission),
      });
      return;
    }
    db.recoverExpired();
    const results = await executeApplicationQueue(db, {
      profileId: active.id,
      profileVersion: active.version,
      criteriaVersion: criteriaVersion(config.criteria),
      allowedAdapters: config.application.allowedAdapters,
      maxApplicationsPerDay: config.application.maxApplicationsPerDay,
      maxConcurrent: config.application.maxConcurrent,
      limit: requestedLimit,
      terminationSignal: shutdown.signal,
      adapters,
      execute: async (item) => {
        const overrides = await applicationRuntimeOverrides(home, item.jobId);
        const authority = await assembleStandaloneAuthority({
          home,
          config,
          store: db,
          profileSlug,
          jobId: item.jobId,
          shutdownSignal: shutdown.signal,
          ...overrides,
        });
        return authority.coordinator.processNext(`jobscan-cli-${process.pid}`, {
          applicationId: item.applicationId,
          applicantId: authority.profile.profileId,
          resumeHash: authority.resume.resumeHash,
          auditHash: authority.resume.auditHash,
        });
      },
    });
    output({
      mode: "autonomous",
      limit: requestedLimit,
      results: autonomousResultOutput(results),
    });
  } finally {
    process.removeListener("SIGTERM", terminate);
    profiles.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
