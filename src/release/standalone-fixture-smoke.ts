import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import {
  inventoriedAdapters,
  inventoriedAtsRegistry,
} from "../application/adapters/inventoried.js";
import type {
  DetectionInput,
  JobIdentity,
} from "../application/adapters/types.js";
import {
  AtsApplicationEngine,
  type ApplicationEngineOperations,
} from "../application/engine.js";
import {
  validateAuthoritativeReceipt,
  type ReceiptArtifact,
} from "../application/receipts.js";
import type { WorkflowContext } from "../application/workflow.js";
import { initHome } from "../config.js";
import { jobContentHash } from "../scanner.js";
import { Store } from "../store.js";

type DurableTableSnapshot = Readonly<
  Record<string, Readonly<{ rows: number; sha256: string }>>
>;

export type StandaloneFixtureReport = Readonly<{
  adapters: readonly Readonly<{
    id: string;
    tier: string;
    sharedEngine: boolean;
    engineResult: string;
    missingGates: readonly string[];
  }>[];
  greenhouse: Readonly<{ receiptValidated: boolean; receiptHash: string }>;
  restart: Readonly<{
    jobsBefore: number;
    jobsAfter: number;
    applicationsBefore: number;
    applicationsAfter: number;
    receiptsBefore: number;
    receiptsAfter: number;
    tablesBefore: DurableTableSnapshot;
    tablesAfter: DurableTableSnapshot;
  }>;
  permissions: Readonly<{ private: boolean }>;
}>;

type Fixture = Readonly<{ detection: DetectionInput; expected: JobIdentity }>;
const greenhouseFixture: Fixture = {
  detection: {
    url: "https://boards.greenhouse.io/example/jobs/EX-12345",
    dom: {
      frameUrls: [],
      markers: ["data-ats=greenhouse", "form#application"],
    },
  },
  expected: {
    company: "Example Test Company",
    title: "Synthetic Platform Engineer",
    requisition: "EX-12345",
    canonicalUrl: "https://boards.greenhouse.io/example/jobs/EX-12345",
  },
};

async function initializeIsolatedHome(home: string) {
  try {
    await mkdir(home, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error("fixture smoke home must not already exist");
    throw error;
  }
  await initHome(home);
}

async function fixtures(root: string) {
  const result = new Map<string, Fixture>([["greenhouse", greenhouseFixture]]);
  for (const id of inventoriedAdapters
    .map(({ id }) => id)
    .filter((id) => id !== "greenhouse")) {
    result.set(
      id,
      JSON.parse(
        await readFile(path.join(root, "ats", id, "mechanics.json"), "utf8"),
      ) as Fixture,
    );
  }
  return result;
}

function observed(expected: JobIdentity) {
  return {
    finalUrl: expected.canonicalUrl,
    company: expected.company,
    title: expected.title,
    requisition: expected.requisition,
    active: true,
    formPresent: true,
    applyControlPresent: true,
    surfaceKind: "direct" as const,
  };
}

async function artifact(file: string, value: string): Promise<ReceiptArtifact> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, value, { mode: 0o600 });
  await chmod(file, 0o600);
  const info = await lstat(file, { bigint: true });
  return {
    path: file,
    sha256: createHash("sha256").update(value).digest("hex"),
    device: info.dev,
    inode: info.ino,
    createdNanoseconds: info.birthtimeNs,
    modifiedNanoseconds: info.mtimeNs,
    changedNanoseconds: info.ctimeNs,
  };
}

async function privateTree(root: string): Promise<boolean> {
  const visit = async (directory: string): Promise<boolean> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const info = await stat(file);
      const expected = entry.isDirectory() ? 0o700 : 0o600;
      if ((info.mode & 0o077) !== 0 || (info.mode & 0o700) !== expected)
        return false;
      if (entry.isDirectory() && !(await visit(file))) return false;
    }
    return true;
  };
  return ((await stat(root)).mode & 0o077) === 0 && visit(root);
}

function counts(store: Store) {
  const jobs = Number(
    (store.raw().prepare("SELECT count(*) n FROM jobs").get() as { n: number })
      .n,
  );
  const applications = store.listApplications().length;
  const receipts = Number(
    (
      store
        .raw()
        .prepare("SELECT count(*) n FROM application_receipts")
        .get() as { n: number }
    ).n,
  );
  return { jobs, applications, receipts };
}

function durableTables(store: Store): DurableTableSnapshot {
  const database = store.raw();
  const tables = (
    database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map(({ name }) => name);
  return Object.fromEntries(
    tables.map((name) => {
      const escaped = name.replaceAll('"', '""');
      const rows = database.prepare(`SELECT * FROM "${escaped}"`).all();
      const canonical = rows
        .map((row) => JSON.stringify(row))
        .sort()
        .join("\n");
      return [
        name,
        {
          rows: rows.length,
          sha256: createHash("sha256").update(canonical).digest("hex"),
        },
      ];
    }),
  );
}

export async function runStandaloneFixtureSmoke(
  home: string,
  fixtureRoot: string,
): Promise<StandaloneFixtureReport> {
  await initializeIsolatedHome(home);
  const sourceFixtures = await fixtures(fixtureRoot);
  const adapters: Array<{
    id: string;
    tier: string;
    sharedEngine: boolean;
    engineResult: string;
    missingGates: readonly string[];
  }> = [];
  const store = new Store(path.join(home, "jobscan.db"));
  let receiptHash = "";
  try {
    for (const adapter of inventoriedAdapters) {
      const fixture = sourceFixtures.get(adapter.id);
      if (!fixture)
        throw new Error(`standalone fixture missing for ${adapter.id}`);
      const job = {
        id: `standalone:${adapter.id}:1`,
        provider: adapter.id,
        sourceKey: "standalone-fixture",
        title: fixture.expected.title,
        company: fixture.expected.company,
        canonicalUrl: fixture.expected.canonicalUrl,
        requisition: fixture.expected.requisition,
        description: "Synthetic standalone fixture.",
        locations: [] as never[],
      };
      store.upsertJob(job);
      const evaluation = store.recordEvaluation({
        job,
        profileId: "standalone-synthetic",
        profileVersion: 1,
        criteriaVersion: "standalone-v1",
        jobContentHash: jobContentHash(job),
        decision: "eligible",
        reasons: [],
      });
      store.queueEvaluation(evaluation.id);
      const application = store
        .listApplications()
        .find(({ jobId }) => jobId === job.id)!;
      let engineResult =
        application.status === "submitted" ? "strict_receipt" : "";
      if (application.status !== "submitted") {
        const claim = store.claimAttempt({
          worker: "standalone-fixture-worker",
          leaseSeconds: 300,
          applicantId: "standalone-synthetic",
          workflow: adapter.id,
          resumeHash: "a".repeat(64),
          auditHash: "b".repeat(64),
          applicationId: application.id,
        });
        if (!claim) throw new Error(`standalone ${adapter.id} claim failed`);
        const directory = path.join(
          home,
          "applications",
          job.id,
          claim.attemptId,
        );
        const reviewDigest = "c".repeat(64);
        const artifacts = {
          screenshot: await artifact(
            path.join(directory, "screenshots", "post-submit.png"),
            "synthetic screenshot",
          ),
          review: await artifact(
            path.join(directory, "pre-submit-review.json"),
            `${JSON.stringify({ reviewDigest })}\n`,
          ),
          audit: await artifact(
            path.join(directory, "audit.json"),
            "synthetic audit",
          ),
          resume: await artifact(
            path.join(directory, "resume.pdf"),
            "synthetic resume",
          ),
        };
        store
          .raw()
          .prepare(
            "UPDATE application_attempts SET resume_hash=?,audit_hash=? WHERE attempt_id=?",
          )
          .run(
            artifacts.resume.sha256,
            artifacts.audit.sha256,
            claim.attemptId,
          );
        const authority = {
          attemptId: claim.attemptId,
          leaseId: claim.leaseId!,
        };
        const context: WorkflowContext = {
          ...claim,
          applicantId: "standalone-synthetic",
          profileId: "standalone-synthetic",
          profileVersion: 1,
          workflow: adapter.id,
          jobContentHash: jobContentHash(job),
          resumeHash: artifacts.resume.sha256,
          auditHash: artifacts.audit.sha256,
          job,
        };
        const operations: ApplicationEngineOperations = {
          applicationsEnabled: true,
          heartbeat: async () => undefined,
          open: async () => ({ sessionHandle: claim.attemptId }),
          navigate: async () => undefined,
          detection: async () => fixture.detection,
          observeTarget: async () => observed(fixture.expected),
          discover: async () => ({ controls: [] }),
          plan: async () => ({ fields: [] }),
          execute: async () => ({ status: "executed" }),
          upload: async () => ({ status: "uploaded" }),
          validate: async () => ({ status: "validated" }),
          bindReview: async () => ({ digest: reviewDigest }),
          handleChallenge: async () => ({ status: "continue" }),
          submit: async (_selected, review) => ({
            status: "receipt_candidate",
            page: {
              url: `${job.canonicalUrl}/confirmation`,
              textSignals: ["Synthetic application received"],
              formPresent: false,
              submitControlPresent: false,
            },
            observation: {
              authority,
              reviewDigest: review.digest,
              submitActionId: `standalone-synthetic-submit-${adapter.id}`,
              submittedAt: "2026-01-01T00:00:00.000Z",
              initialUrl: job.canonicalUrl,
              finalUrl: `${job.canonicalUrl}/confirmation`,
              formPresent: false,
              submitControlPresent: false,
              validationErrors: [],
              challengeKind: "none",
              diagnostics: [],
            },
          }),
          persistArtifacts: async () => artifacts,
          validateReceipt: async (_selected, submission) =>
            validateAuthoritativeReceipt({
              expected: fixture.expected,
              authority,
              observeAuthority: async () => authority,
              submission: submission as Parameters<
                typeof validateAuthoritativeReceipt
              >[0]["submission"],
              receipt: {
                surface: "dedicated",
                confirmationText: "Synthetic application received",
                receiptUrl: `${job.canonicalUrl}/confirmation`,
                company: job.company,
                role: job.title,
                requisition: job.requisition,
                canonicalUrl: job.canonicalUrl,
              },
              artifacts,
              artifactBinding: {
                privateRoot: home,
                jobId: job.id,
                attemptId: claim.attemptId,
                reviewDigest,
                auditHash: artifacts.audit.sha256,
                resumeHash: artifacts.resume.sha256,
              },
            }),
          close: async () => undefined,
        };
        const result = await new AtsApplicationEngine(
          inventoriedAtsRegistry,
          operations,
        ).execute(context, { signal: new AbortController().signal });
        engineResult = result.status;
        if (result.status !== "strict_receipt")
          throw new Error(
            `shared engine fixture failed for ${adapter.id}: ${result.status}`,
          );
        store.recordValidatedReceipt({
          ...claim,
          receipt: result.receipt,
          receiptHash: result.receipt.receiptHash,
        });
        if (adapter.id === "greenhouse")
          receiptHash = result.receipt.receiptHash;
      }
      if (adapter.id === "greenhouse" && !receiptHash) {
        receiptHash = String(
          (
            store
              .raw()
              .prepare(
                "SELECT receipt_hash receiptHash FROM application_receipts WHERE application_id=?",
              )
              .get(application.id) as { receiptHash: string }
          ).receiptHash,
        );
      }
      adapters.push({
        id: adapter.id,
        tier: adapter.readiness.tier,
        sharedEngine: true,
        engineResult,
        missingGates: adapter.readiness.missingGates,
      });
    }
  } finally {
    store.close();
  }

  const restarted = new Store(path.join(home, "jobscan.db"));
  const before = counts(restarted);
  const tablesBefore = durableTables(restarted);
  restarted.close();
  const duplicate = new Store(path.join(home, "jobscan.db"));
  for (const adapter of inventoriedAdapters) {
    const fixture = sourceFixtures.get(adapter.id)!;
    const job = {
      id: `standalone:${adapter.id}:1`,
      provider: adapter.id,
      sourceKey: "standalone-fixture",
      title: fixture.expected.title,
      company: fixture.expected.company,
      canonicalUrl: fixture.expected.canonicalUrl,
      requisition: fixture.expected.requisition,
      description: "Synthetic standalone fixture.",
      locations: [] as never[],
    };
    duplicate.upsertJob(job);
    const evaluation = duplicate.recordEvaluation({
      job,
      profileId: "standalone-synthetic",
      profileVersion: 1,
      criteriaVersion: "standalone-v1",
      jobContentHash: jobContentHash(job),
      decision: "eligible",
      reasons: [],
    });
    duplicate.queueEvaluation(evaluation.id);
  }
  const after = counts(duplicate);
  const tablesAfter = durableTables(duplicate);
  duplicate.close();
  return {
    adapters,
    greenhouse: { receiptValidated: true, receiptHash },
    restart: {
      jobsBefore: before.jobs,
      jobsAfter: after.jobs,
      applicationsBefore: before.applications,
      applicationsAfter: after.applications,
      receiptsBefore: before.receipts,
      receiptsAfter: after.receipts,
      tablesBefore,
      tablesAfter,
    },
    permissions: { private: await privateTree(home) },
  };
}
