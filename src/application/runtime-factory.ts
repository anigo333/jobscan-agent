import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import * as path from "node:path";
import type { Config } from "../config.js";
import {
  CamofoxBackend,
  PlaywrightBackend,
  type BrowserBackend,
} from "../browser/backends.js";
import { CamofoxBridgeTransport } from "../browser/camoufox-bridge.js";
import {
  managedCamofoxRuntimeDoctor,
  managedCamofoxRuntimePaths,
} from "../browser/runtime-manager.js";
import {
  createPlaywrightTransport,
  diagnosePlaywright,
} from "../browser/playwright-transport.js";
import { BrowserWorker, type BrowserTransport } from "../browser/runtime.js";
import type { PageObservation } from "../browser/transport-protocol.js";
import { ProfileStore } from "../onboarding/profiles.js";
import { ResumeStore } from "../resume/artifacts.js";
import {
  criteriaVersion as configuredCriteriaVersion,
  frozenEvaluationIdentityMatches,
  jobContentHash,
} from "../scanner.js";
import type { Store } from "../store.js";
import { AuthoritativeAnswers } from "./answers.js";
import { AttemptArtifactStore } from "./artifacts.js";
import { inventoriedAdapters } from "./adapters/inventoried.js";
import { AtsAdapterRegistry } from "./adapters/registry.js";
import type { AtsAdapter } from "./adapters/types.js";
import { discoverNormalizedControls } from "./forms/discovery.js";
import {
  executeGroundedFields,
  type FormExecutionResult,
} from "./forms/form-executor.js";
import { mapNormalizedControl } from "./forms/field-mapping.js";
import {
  uploadApplicationArtifacts,
  type UploadResult,
} from "./forms/uploads.js";
import {
  validateApplicationForm,
  type ValidationResult,
} from "./forms/validation.js";
import {
  authorizeAndActPreSubmitReview,
  createPreSubmitReview,
  type ReviewFileHandle,
} from "./pre-submit-review.js";
import {
  strictReceiptHash,
  validateAuthoritativeReceipt,
  type ReceiptArtifact,
  type StrictReceipt,
} from "./receipts.js";
import {
  observeFinalSubmission,
  type FinalSubmissionObservation,
} from "./submission-observer.js";
import {
  type ApplicationEngineOperations,
  AtsApplicationEngine,
  ProductionApplicationWorkflow,
} from "./engine.js";
import { ApplicationCoordinator } from "./workflow.js";
import {
  exactCanaryAdmission,
  type ExactCanaryAuthorization,
  type LoadedExactCanaryAuthorization,
} from "./canary.js";

export type QueueInspectionResult = Readonly<{
  applicationId: number;
  jobId: string;
  profileId: string;
  profileVersion: number;
  provider: string;
  status:
    | "eligible"
    | "blocked_profile_mismatch"
    | "blocked_unsupported_adapter"
    | "blocked_adapter_not_allowed"
    | "blocked_adapter_not_ready"
    | "blocked_inactive_job"
    | "blocked_ineligible_evaluation"
    | "blocked_criteria_drift"
    | "blocked_job_content_drift"
    | "blocked_daily_quota"
    | "blocked_max_concurrency";
  reason?: string;
}>;

type QueueInspectionOptions = Readonly<{
  profileId: string;
  profileVersion: number;
  criteriaVersion?: string;
  allowedAdapters: readonly string[];
  adapters?: readonly AtsAdapter[];
  maxApplicationsPerDay: number;
  maxConcurrent: number;
  limit: number;
  now?: Date;
  terminationSignal?: AbortSignal;
  after?: Readonly<{ updatedAt: string; applicationId: number }>;
  applicationId?: number;
}>;

export type StandaloneRuntimeOverrides = Readonly<{
  adapters?: readonly AtsAdapter[];
  backend?: BrowserBackend;
  executionTimeoutMs?: number;
}>;

export type ExactCanaryRuntimeCapability = Readonly<{
  loaded: LoadedExactCanaryAuthorization;
}>;

export function parseApplicationLimit(raw: string | undefined): number {
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error("--limit must be a positive integer");
  return limit;
}

export function detectionFromPage(page: PageObservation) {
  if (!page.frameUrls || !page.providerMarkers)
    throw new Error("browser did not provide observed ATS detection authority");
  return {
    url: page.url,
    dom: { frameUrls: page.frameUrls, markers: page.providerMarkers },
  };
}

export function targetFromPage(page: PageObservation) {
  if (!page.target)
    throw new Error("browser did not provide observed job target authority");
  return {
    finalUrl: page.url,
    ...page.target,
    formPresent: page.formPresent,
    applyControlPresent: page.submitControlPresent,
  };
}

function productionReadinessVerified(
  store: Store,
  adapter: AtsAdapter,
  job: NonNullable<ReturnType<Store["getJob"]>>,
  identity: Readonly<{
    jobId: string;
    profileId: string;
    profileVersion: number;
  }>,
): boolean {
  if (adapter.readiness.tier !== "production-ready") return false;
  if (adapter.id !== "greenhouse") return true;
  const canary = adapter.readiness.exactTargetCanary;
  if (
    !canary ||
    canary.authorized !== true ||
    canary.adapterId !== adapter.id ||
    canary.restartDedupeVerified !== true ||
    canary.reconciliationVerified !== true
  )
    return false;
  if (adapter.readiness.missingGates.length > 0) return false;
  if (Object.values(adapter.readiness.operations).some((ready) => !ready))
    return false;
  let canaryUrl: URL;
  try {
    canaryUrl = new URL(canary.canonicalUrl);
  } catch {
    return false;
  }
  if (
    canaryUrl.hostname.endsWith(".test") ||
    !(
      canaryUrl.hostname === "boards.greenhouse.io" ||
      canaryUrl.hostname === "job-boards.greenhouse.io" ||
      canaryUrl.hostname.endsWith(".greenhouse.io")
    )
  )
    return false;
  const persisted = store
    .raw()
    .prepare(
      `SELECT r.receipt_hash AS receiptHash,r.receipt_json AS receiptJson,
              t.job_id AS attemptJobId,t.profile_id AS attemptProfileId,
              t.profile_version AS attemptProfileVersion,
              a.job_id AS applicationJobId,a.profile_id AS applicationProfileId,
              a.profile_version AS applicationProfileVersion,
              e.job_id AS evaluationJobId,e.profile_id AS evaluationProfileId,
              e.profile_version AS evaluationProfileVersion
         FROM application_receipts r
         JOIN application_attempts t
           ON t.attempt_id=r.attempt_id AND t.application_id=r.application_id
         JOIN applications a ON a.id=r.application_id
         JOIN evaluations e
           ON e.id=a.evaluation_id AND e.id=t.evaluation_id
        WHERE r.receipt_hash=?`,
    )
    .get(canary.receiptHash) as
    | {
        receiptHash: string;
        receiptJson: string;
        attemptJobId: string;
        attemptProfileId: string;
        attemptProfileVersion: number;
        applicationJobId: string;
        applicationProfileId: string;
        applicationProfileVersion: number;
        evaluationJobId: string;
        evaluationProfileId: string;
        evaluationProfileVersion: number;
      }
    | undefined;
  if (!persisted) return false;
  let receipt: StrictReceipt;
  try {
    receipt = JSON.parse(persisted.receiptJson) as StrictReceipt;
    const { receiptHash, ...content } = receipt;
    if (
      receiptHash !== canary.receiptHash ||
      persisted.receiptHash !== canary.receiptHash ||
      strictReceiptHash(content) !== canary.receiptHash
    )
      return false;
  } catch {
    return false;
  }
  return (
    receipt.jobId === identity.jobId &&
    persisted.attemptJobId === identity.jobId &&
    persisted.applicationJobId === identity.jobId &&
    persisted.evaluationJobId === identity.jobId &&
    persisted.attemptProfileId === identity.profileId &&
    persisted.applicationProfileId === identity.profileId &&
    persisted.evaluationProfileId === identity.profileId &&
    persisted.attemptProfileVersion === identity.profileVersion &&
    persisted.applicationProfileVersion === identity.profileVersion &&
    persisted.evaluationProfileVersion === identity.profileVersion &&
    canary.company === job.company &&
    canary.title === job.title &&
    canary.requisition === job.requisition &&
    canary.canonicalUrl === job.canonicalUrl &&
    receipt.company === canary.company &&
    receipt.role === canary.title &&
    receipt.requisition === canary.requisition &&
    receipt.canonicalUrl === canary.canonicalUrl
  );
}

export function inspectApplicationQueue(
  store: Store,
  options: QueueInspectionOptions,
): QueueInspectionResult[] {
  const adapters = new Map(
    (options.adapters ?? inventoriedAdapters).map((adapter) => [
      adapter.id,
      adapter,
    ]),
  );
  const day = (options.now ?? new Date()).toISOString().slice(0, 10);
  const quotaReached =
    store.countSubmittedOn(day) >= options.maxApplicationsPerDay;
  const applying = Number(
    (
      store
        .raw()
        .prepare(
          "SELECT count(*) AS count FROM applications WHERE status='applying'",
        )
        .get() as { count: number }
    ).count,
  );
  const concurrencyReached = applying >= options.maxConcurrent;
  const queueFilter = options.applicationId
    ? "AND a.id=?"
    : options.after
      ? "AND (a.updated_at>? OR (a.updated_at=? AND a.id>?))"
      : "";
  const parameters = options.applicationId
    ? [options.applicationId, options.limit]
    : options.after
      ? [
          options.after.updatedAt,
          options.after.updatedAt,
          options.after.applicationId,
          options.limit,
        ]
      : [options.limit];
  const rows = store
    .raw()
    .prepare(
      `SELECT a.id AS applicationId,a.job_id AS jobId,
              a.profile_id AS profileId,a.profile_version AS profileVersion,
              j.provider,j.active,e.decision,
              e.criteria_version AS criteriaVersion,
              e.job_content_hash AS jobContentHash
         FROM applications a JOIN jobs j ON j.id=a.job_id
         JOIN evaluations e ON e.id=a.evaluation_id
        WHERE a.status='queued'
          ${queueFilter}
        ORDER BY a.updated_at,a.id
        LIMIT ?`,
    )
    .all(...parameters) as Array<{
    applicationId: number;
    jobId: string;
    profileId: string;
    profileVersion: number;
    provider: string;
    active: number;
    decision: string;
    criteriaVersion: string;
    jobContentHash: string;
  }>;

  return rows.map((row): QueueInspectionResult => {
    const identity = {
      applicationId: Number(row.applicationId),
      jobId: String(row.jobId),
      profileId: String(row.profileId),
      profileVersion: Number(row.profileVersion),
      provider: String(row.provider),
    };
    if (
      identity.profileId !== options.profileId ||
      identity.profileVersion !== options.profileVersion
    )
      return {
        ...identity,
        status: "blocked_profile_mismatch",
        reason:
          "queued evaluation is bound to a different immutable profile version",
      };
    if (!row.active)
      return {
        ...identity,
        status: "blocked_inactive_job",
        reason: "job is no longer active",
      };
    if (row.decision !== "eligible")
      return {
        ...identity,
        status: "blocked_ineligible_evaluation",
        reason: "frozen evaluation is not eligible",
      };
    if (
      options.criteriaVersion !== undefined &&
      row.criteriaVersion !== options.criteriaVersion
    )
      return {
        ...identity,
        status: "blocked_criteria_drift",
        reason: "queued evaluation criteria authority is stale",
      };
    const job = store.getJob(identity.jobId);
    if (!job || row.jobContentHash !== jobContentHash(job))
      return {
        ...identity,
        status: "blocked_job_content_drift",
        reason: "queued evaluation job content authority is stale",
      };
    const adapter = adapters.get(identity.provider);
    if (!adapter)
      return {
        ...identity,
        status: "blocked_unsupported_adapter",
        reason: "unsupported_adapter",
      };
    if (!options.allowedAdapters.includes(adapter.id))
      return {
        ...identity,
        status: "blocked_adapter_not_allowed",
        reason: "adapter_not_allowed",
      };
    if (!productionReadinessVerified(store, adapter, job, identity))
      return {
        ...identity,
        status: "blocked_adapter_not_ready",
        reason:
          "adapter is not production-ready without valid authorized exact-target canary evidence",
      };
    if (quotaReached)
      return {
        ...identity,
        status: "blocked_daily_quota",
        reason: "daily application quota is exhausted",
      };
    if (concurrencyReached)
      return {
        ...identity,
        status: "blocked_max_concurrency",
        reason: "maximum application concurrency is active",
      };
    return { ...identity, status: "eligible" };
  });
}

export type QueueExecutionResult = Omit<QueueInspectionResult, "status"> &
  Readonly<{ status: QueueInspectionResult["status"] | string }>;

export async function executeApplicationQueue(
  store: Store,
  options: QueueInspectionOptions &
    Readonly<{
      execute(item: QueueInspectionResult): Promise<string | undefined>;
    }>,
): Promise<QueueExecutionResult[]> {
  const pageSize = 32;
  const results: QueueExecutionResult[] = [];
  let executed = 0;
  let after: QueueInspectionOptions["after"];
  while (executed < options.limit && !options.terminationSignal?.aborted) {
    const pending = inspectApplicationQueue(store, {
      ...options,
      limit: pageSize,
      after,
      applicationId: undefined,
    });
    if (pending.length === 0) break;
    const last = pending.at(-1)!;
    const cursor = store
      .raw()
      .prepare("SELECT updated_at AS updatedAt FROM applications WHERE id=?")
      .get(last.applicationId) as { updatedAt: string } | undefined;
    if (!cursor) break;
    after = { updatedAt: cursor.updatedAt, applicationId: last.applicationId };

    for (const item of pending) {
      if (options.terminationSignal?.aborted || executed >= options.limit)
        break;
      const current = inspectApplicationQueue(store, {
        ...options,
        limit: 1,
        after: undefined,
        applicationId: item.applicationId,
      })[0];
      if (!current) {
        results.push({ ...item, status: "skipped" });
        continue;
      }
      if (current.status !== "eligible") {
        results.push(current);
        continue;
      }
      try {
        const status = await options.execute(current);
        if (status === undefined) {
          results.push({ ...current, status: "skipped" });
          continue;
        }
        results.push({ ...current, status });
      } catch {
        results.push({ ...current, status: "failed_terminal" });
      }
      executed += 1;
    }
  }
  return results;
}

type ResumeManifest = Readonly<{
  artifactHash: string;
  profile: Readonly<{ id: string; slug: string; version: number }>;
  files: Readonly<Record<string, string>>;
}>;

export async function selectConfiguredBrowserBackend(
  home: string,
  config: Config,
  factories: Readonly<{
    camofox: () => BrowserBackend;
    playwright: () => BrowserBackend;
  }> = {
    camofox: () =>
      new CamofoxBackend({
        diagnostic: () => managedCamofoxRuntimeDoctor(home),
        openTransport: async (context) => {
          const runtime = managedCamofoxRuntimePaths(home);
          return CamofoxBridgeTransport.open({
            ...runtime,
            attemptId: context.attemptId,
            timeoutMs: 30_000,
          });
        },
      }),
    playwright: () =>
      new PlaywrightBackend({
        diagnostic: () =>
          diagnosePlaywright({ headless: config.browser.headless }),
        launch: (options) =>
          createPlaywrightTransport({ headless: options.headless }),
        headless: config.browser.headless,
      }),
  },
): Promise<BrowserBackend> {
  if (
    config.browser.backend !== "camofox" &&
    config.browser.backend !== "playwright"
  )
    throw new Error("unsupported browser backend");
  const selected = factories[config.browser.backend]();
  if (selected.name !== config.browser.backend)
    throw new Error("browser backend factory returned an ambiguous backend");
  const report = await selected.diagnose();
  if (!report.ready)
    throw new Error(
      `${selected.name} backend is not ready [diagnostic_redacted]`,
    );
  return selected;
}

export async function createStandaloneApplicationOperations(
  input: Readonly<{
    home: string;
    config: Config;
    store: Store;
    profileSlug: string;
    profile: ReturnType<ProfileStore["showVersion"]>;
    answers: AuthoritativeAnswers;
    resumes: ResumeStore;
    resumePath: string;
    auditPath: string;
    backend: BrowserBackend;
    exactTarget?: Readonly<{
      wrapperCanonicalUrl: string;
      providerUrl: string;
      providerJobId: string;
    }>;
    closeAuthority?: () => void;
  }>,
): Promise<ApplicationEngineOperations> {
  const browser = new BrowserWorker({
    backend: input.backend.name,
    openTransport: (context) => input.backend.open(context),
    maxChallengeAttempts: input.config.application.captcha.maxAttempts,
  });
  let controls = [] as Awaited<ReturnType<typeof discoverNormalizedControls>>;
  let fields: Parameters<typeof executeGroundedFields>[0]["fields"] = [];
  let committedFields:
    Extract<FormExecutionResult, { status: "executed" }> | undefined;
  let committedUploads:
    Extract<UploadResult, { status: "uploaded" }> | undefined;
  let validation: ValidationResult | undefined;
  let artifacts: AttemptArtifactStore | undefined;
  let reviewArtifact: ReviewFileHandle | undefined;
  let submissionObservation: FinalSubmissionObservation | undefined;
  let persistedReceiptArtifacts:
    | Readonly<{
        screenshot: ReceiptArtifact;
        review: ReceiptArtifact;
        audit: ReceiptArtifact;
        resume: ReceiptArtifact;
      }>
    | undefined;
  let auditEvents: readonly unknown[] = [];

  const requireTransport = (): BrowserTransport => browser.activeTransport();
  const authority = (
    context: Parameters<ApplicationEngineOperations["heartbeat"]>[0],
  ) => {
    if (!context.leaseId || !context.worker)
      throw new Error("application attempt authority is incomplete");
    return {
      applicationId: context.applicationId,
      attemptId: context.attemptId,
      leaseId: context.leaseId,
      worker: context.worker,
    };
  };
  const liveAuthority = (
    context: Parameters<ApplicationEngineOperations["heartbeat"]>[0],
  ) => {
    const expected = authority(context);
    const attempt = input.store
      .listAttempts()
      .find(
        (row) =>
          row.applicationId === expected.applicationId &&
          row.attemptId === expected.attemptId &&
          row.worker === expected.worker &&
          row.leaseId === expected.leaseId &&
          row.status === "applying" &&
          new Date(row.leaseUntil).getTime() > Date.now(),
      );
    return attempt
      ? { attemptId: attempt.attemptId, leaseId: attempt.leaseId }
      : undefined;
  };
  const reviewIdentity = (
    context: Parameters<ApplicationEngineOperations["heartbeat"]>[0],
  ) => {
    const current = authority(context);
    const application = input.store
      .listApplications()
      .find((row) => row.id === context.applicationId);
    if (!application) throw new Error("application authority is absent");
    return {
      profileId: context.profileId,
      profileSlug: input.profileSlug,
      profileVersion: context.profileVersion,
      evaluationId: Number(application.evaluationId),
      jobId: context.job.id,
      jobContentHash: context.jobContentHash,
      attemptId: current.attemptId,
      leaseId: current.leaseId,
    };
  };
  const expectedTarget = (
    context: Parameters<ApplicationEngineOperations["heartbeat"]>[0],
  ) => ({
    company: context.job.company,
    title: context.job.title,
    requisition: context.job.requisition ?? "",
    canonicalUrl: context.job.canonicalUrl,
    ...(input.exactTarget ?? {}),
  });
  const observeTarget = async () => {
    const page = await browser.observePage();
    return targetFromPage(page);
  };
  const reviewDependencies = (
    adapter: AtsAdapter,
    context: Parameters<ApplicationEngineOperations["heartbeat"]>[0],
  ) => ({
    adapter,
    expectedTarget: expectedTarget(context),
    artifactPaths: { resume: input.resumePath },
    observeActiveAttempt: async () => reviewIdentity(context),
    observeTarget,
    discoverControls: () =>
      discoverNormalizedControls(requireTransport(), adapter),
    revalidateFields: (signal?: AbortSignal) =>
      committedFields?.revalidate(signal) ??
      Promise.resolve({ status: "cancelled" as const, audit: [] }),
    revalidateUploads: (signal?: AbortSignal) =>
      committedUploads?.revalidate(signal) ??
      Promise.resolve({ status: "cancelled" as const, audit: [] }),
    validate: (signal?: AbortSignal) =>
      validateApplicationForm({
        transport: requireTransport(),
        adapter,
        fields,
        committedFields: committedFields!,
        committedUploads,
        signal,
      }),
    captureScreenshot: () => browser.captureScreenshot("pre-submit.png"),
  });
  const receiptArtifact = async (
    artifactPath: string,
  ): Promise<ReceiptArtifact> => {
    const info = await lstat(artifactPath, { bigint: true });
    const bytes = await readFile(artifactPath);
    return {
      path: artifactPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      device: info.dev,
      inode: info.ino,
      createdNanoseconds: info.birthtimeNs,
      modifiedNanoseconds: info.mtimeNs,
      changedNanoseconds: info.ctimeNs,
    };
  };
  const pageObservation = async () => {
    const page = await browser.observePage();
    return {
      url: page.url,
      textSignals: [page.title, ...(page.confirmationSignals ?? [])],
      formPresent: page.formPresent,
      submitControlPresent: page.submitControlPresent,
      validationErrors: page.validationErrors,
      network: page.network,
      diagnostics: [],
    };
  };

  return {
    applicationsEnabled: input.config.application.enabled,
    heartbeat: async (context) => {
      input.store.heartbeatAttempt({
        ...authority(context),
        leaseSeconds: 300,
      });
    },
    open: async (context) => {
      const attemptAuthority = authority(context);
      const reconciliation = input.store
        .listAttempts()
        .some(
          (row) =>
            row.attemptId === context.attemptId &&
            row.status === "submission_uncertain",
        );
      artifacts = await AttemptArtifactStore.open(input.home, {
        profileId: context.profileId,
        profileSlug: input.profileSlug,
        profileVersion: context.profileVersion,
        jobId: context.job.id,
        jobContentHash: context.jobContentHash,
        evaluationId: input.store
          .listApplications()
          .find((row) => row.id === context.applicationId)!.evaluationId,
        attemptId: context.attemptId,
        leaseId: attemptAuthority.leaseId,
      });
      if (!reconciliation) {
        await artifacts.writeResume(await readFile(input.resumePath));
        await artifacts.writeAuditBytes(await readFile(input.auditPath));
      }
      await browser.openAttempt({
        attemptId: context.attemptId,
        profileSnapshot: {
          profileId: context.profileId,
          profileVersion: context.profileVersion,
        },
        jobEvaluation: { jobId: context.job.id },
        artifactDirectory: artifacts.directory,
        policy: { applicationsEnabled: true },
      });
      return { sessionHandle: context.attemptId };
    },
    openReconciliation: async (context) => {
      artifacts = await AttemptArtifactStore.open(input.home, {
        profileId: context.profileId,
        profileSlug: input.profileSlug,
        profileVersion: context.profileVersion,
        jobId: context.job.id,
        jobContentHash: context.jobContentHash,
        evaluationId: input.store
          .listApplications()
          .find((row) => row.id === context.applicationId)!.evaluationId,
        attemptId: context.attemptId,
        leaseId: authority(context).leaseId,
      });
      await browser.openAttempt({
        attemptId: context.attemptId,
        profileSnapshot: {
          profileId: context.profileId,
          profileVersion: context.profileVersion,
        },
        jobEvaluation: { jobId: context.job.id },
        artifactDirectory: artifacts.directory,
        policy: { applicationsEnabled: true },
      });
      return { sessionHandle: context.attemptId };
    },
    navigate: async (url) => requireTransport().navigate(url),
    detection: async () => detectionFromPage(await browser.observePage()),
    observeTarget: async () => observeTarget(),
    handleChallenge: async (adapter) => {
      const challenge = await adapter.classifyChallenge(
        await pageObservation(),
      );
      if (challenge.kind === "none") return { status: "continue" };
      return {
        status: "automation_blocked",
        reason: `unresolved application challenge: ${challenge.kind}`,
      };
    },
    discover: async (adapter) => {
      controls = await discoverNormalizedControls(requireTransport(), adapter);
      return controls;
    },
    plan: async (_adapter, discovered) => {
      const decisions = (discovered as typeof controls)
        .filter(
          (control) =>
            control.kind !== "file" &&
            control.kind !== "submit" &&
            control.semantic !== "resume" &&
            control.semantic !== "cover-letter" &&
            control.semantic !== "submit",
        )
        .map((control) => ({
          control,
          decision: mapNormalizedControl(control, input.answers),
        }));
      const blocked = decisions.find(
        ({ decision }) =>
          decision.status === "blocked_unknown_required" ||
          decision.status === "blocked_policy_conflict",
      );
      if (blocked)
        return {
          status: "blocked_missing_fact",
          reason: blocked.decision.status,
        };
      fields = decisions.flatMap(({ control, decision }) =>
        decision.status === "mapped"
          ? [
              {
                control,
                authorityKey: decision.authorityKey,
                ruleId: decision.ruleId,
                resolution: decision.resolution,
              },
            ]
          : [],
      );
      return fields;
    },
    execute: async (adapter, plan, _context, signal) => {
      const result = await executeGroundedFields({
        transport: requireTransport(),
        adapter,
        fields: plan as typeof fields,
        signal,
      });
      if (result.status === "cancelled") return { status: "cancelled" };
      if (result.status === "blocked")
        return { status: "blocked_missing_fact", reason: result.code };
      committedFields = result;
      auditEvents = result.audit;
      return result;
    },
    upload: async (adapter, context, signal) => {
      const result = await uploadApplicationArtifacts({
        transport: requireTransport(),
        adapter,
        resumeStore: input.resumes,
        resumePath: input.resumePath,
        expected: {
          jobId: context.job.id,
          attemptId: path.basename(path.dirname(input.resumePath)),
          profileId: context.profileId,
          profileSlug: input.profileSlug,
          profileVersion: context.profileVersion,
        },
        signal,
      });
      if (result.status === "cancelled") return { status: "cancelled" };
      if (result.status === "blocked")
        return { status: "automation_blocked", reason: result.code };
      committedUploads = result;
      auditEvents = [...auditEvents, ...result.audit];
      return result;
    },
    validate: async (adapter, _context, signal) => {
      if (!committedFields)
        return {
          status: "failed_terminal",
          reason: "field execution authority is absent",
        };
      validation = await validateApplicationForm({
        transport: requireTransport(),
        adapter,
        fields,
        committedFields,
        committedUploads,
        signal,
      });
      if (validation.status === "cancelled") return { status: "cancelled" };
      if (validation.status === "blocked")
        return { status: "automation_blocked", reason: validation.code };
      return validation;
    },
    bindReview: async (adapter, context, signal) => {
      if (signal.aborted) return { status: "cancelled" };
      if (
        !artifacts ||
        validation?.status !== "validated" ||
        !committedFields ||
        !committedUploads
      )
        return {
          status: "automation_blocked",
          reason: "pre-submit review prerequisites are absent",
        };
      await artifacts.writeJson("answers.json", auditEvents);
      const created = await createPreSubmitReview({
        store: artifacts,
        dependencies: reviewDependencies(adapter, context),
        unresolvedOptionalFields: [],
        signal,
      });
      if (created.status !== "created") return created;
      reviewArtifact = created.artifact;
      return { digest: created.digest };
    },
    submit: async (adapter, review, context, signal) => {
      if (!artifacts || !reviewArtifact)
        return {
          status: "automation_blocked",
          reason: "pre-submit review is absent",
        };
      const authorized = await authorizeAndActPreSubmitReview({
        store: artifacts,
        artifact: reviewArtifact,
        dependencies: reviewDependencies(adapter, context),
        signal,
        action: () =>
          observeFinalSubmission({
            authority: authority(context),
            reviewDigest: review.digest,
            verifyImmutableReview: async () => true,
            reserveFinalSubmit: async (_submissionAuthority, reviewDigest) =>
              input.store.reserveFinalSubmitAction({
                ...authority(context),
                reviewDigest,
              }),
            observeAuthority: async () => liveAuthority(context),
            observePage: pageObservation,
            clickFinalSubmit: async () => {
              const submitControls = controls.filter(
                (control) =>
                  control.kind === "submit" || control.semantic === "submit",
              );
              if (submitControls.length !== 1)
                throw new Error("final submit control is missing or ambiguous");
              await requireTransport().click?.(
                submitControls[0]!.locator.strategy === "css"
                  ? submitControls[0]!.locator.value
                  : `[${
                      submitControls[0]!.locator.strategy === "test-id"
                        ? "data-testid"
                        : submitControls[0]!.locator.strategy === "aria"
                          ? "aria-label"
                          : submitControls[0]!.locator.strategy
                    }=${JSON.stringify(submitControls[0]!.locator.value)}]`,
              );
            },
            adapter,
            signal,
          }),
      });
      if (authorized.status === "cancelled") return { status: "cancelled" };
      if (authorized.status === "automation_blocked")
        return { status: "automation_blocked", reason: authorized.reason };
      const result = authorized.result;
      switch (result.status) {
        case "cancelled":
          return { status: "cancelled" };
        case "not_submitted":
          return { status: "not_submitted", reason: result.reason };
        case "duplicate_blocked":
          return { status: "duplicate_blocked", reason: result.reason };
        case "submission_uncertain":
          return { status: "submission_uncertain", reason: result.reason };
        case "automation_blocked":
        case "rejected":
          return { status: "automation_blocked", reason: result.reason };
        case "receipt_candidate":
          break;
      }
      submissionObservation = result.observation;
      return {
        status: "receipt_candidate",
        page: await pageObservation(),
        observation: result.observation,
      };
    },
    persistArtifacts: async (
      _adapter,
      submission,
      _receipt,
      context,
      signal,
    ) => {
      if (signal.aborted) return { status: "cancelled" };
      if (!artifacts || !reviewArtifact || !submissionObservation)
        return {
          status: "submission_uncertain",
          reason: "submission artifacts are unavailable",
        };
      const postSubmit = await browser.captureScreenshot("post-submit.png");
      const screenshotPath = await artifacts.writeScreenshot(
        postSubmit.name,
        postSubmit.bytes,
      );
      persistedReceiptArtifacts = {
        screenshot: await receiptArtifact(screenshotPath),
        review: await receiptArtifact(reviewArtifact.path),
        audit: await receiptArtifact(
          path.join(artifacts.directory, "audit.json"),
        ),
        resume: await receiptArtifact(
          path.join(artifacts.directory, "resume.pdf"),
        ),
      };
      return { submission, context };
    },
    validateReceipt: async (
      _adapter,
      submission,
      receipt,
      _persisted,
      context,
    ) => {
      if (!artifacts || !persistedReceiptArtifacts)
        return {
          status: "rejected",
          reason: "receipt artifacts are unavailable",
        };
      return validateAuthoritativeReceipt({
        expected: expectedTarget(context),
        authority: authority(context),
        observeAuthority: async () => liveAuthority(context),
        submission: submission as FinalSubmissionObservation,
        receipt,
        artifacts: persistedReceiptArtifacts,
        artifactBinding: {
          privateRoot: input.home,
          jobId: context.job.id,
          attemptId: context.attemptId,
          reviewDigest: submissionObservation!.reviewDigest,
          auditHash: context.auditHash,
          resumeHash: context.resumeHash,
        },
      });
    },
    reconcile: async (adapter, context) => {
      const result = await adapter.reconcile({
        expected: {
          company: context.job.company,
          title: context.job.title,
          requisition: context.job.requisition ?? "",
          canonicalUrl: context.job.canonicalUrl,
        },
      });
      if (result.status === "not-submitted") return { status: "not_submitted" };
      if (result.status === "submitted")
        return {
          status: "unresolved",
          reason:
            "reconciliation submitted evidence requires persisted artifact validation",
        };
      return { status: "unresolved", reason: result.reason };
    },
    loadReconciliationArtifacts: async () => ({}),
    close: async () => {
      try {
        await browser.close();
      } finally {
        input.closeAuthority?.();
      }
    },
  };
}

export type StandaloneApplicationAuthority = Readonly<{
  profile: ReturnType<ProfileStore["showVersion"]>;
  answers: AuthoritativeAnswers;
  resume: Readonly<{
    resumeHash: string;
    auditHash: string;
    artifactHash: string;
  }>;
  adapter: AtsAdapter;
  registry: AtsAdapterRegistry;
  engine: AtsApplicationEngine;
  coordinator: ApplicationCoordinator;
  backend: BrowserBackend;
}>;

/**
 * Loads immutable public Jobscan authority for one exact queued job. This is
 * the sole standalone composition boundary; it deliberately has no optional
 * integration or legacy-runner dependency. Execution remains unavailable until an adapter has
 * independently reached production-ready and a coordinator is supplied by the
 * built-in browser/application composition.
 */
export async function assembleStandaloneAuthority(
  input: Readonly<{
    home: string;
    config: Config;
    store: Store;
    profileSlug: string;
    jobId: string;
    adapters?: readonly AtsAdapter[];
    backend?: BrowserBackend;
    allowUncertain?: boolean;
    executionTimeoutMs?: number;
    shutdownSignal?: AbortSignal;
    exactCanary?: ExactCanaryRuntimeCapability;
  }>,
): Promise<StandaloneApplicationAuthority> {
  if (!input.config.application.enabled)
    throw new Error("applications are disabled");
  const profiles = new ProfileStore(input.home);
  try {
    const active = profiles.show(input.profileSlug);
    if (active.status !== "active")
      throw new Error("application profile is not active");
    if (
      input.config.activeProfile &&
      input.config.activeProfile !== input.profileSlug
    )
      throw new Error("requested profile is not the configured active profile");
    const readiness = profiles.readiness(input.profileSlug, "apply", true);
    if (!readiness.ready)
      throw new Error(
        `application profile is not ready: ${readiness.blockers.join(",")}`,
      );
    const profile = profiles.showVersion(input.profileSlug, active.version);
    const application = input.store
      .listApplications()
      .find(
        (row) =>
          row.jobId === input.jobId &&
          (row.status === "queued" ||
            (input.allowUncertain && row.status === "submission_uncertain")),
      );
    if (!application)
      throw new Error(
        input.allowUncertain
          ? "queued or uncertain application was not found"
          : "queued application was not found",
      );
    const job = input.store.getJob(input.jobId);
    if (!job || job.active === false)
      throw new Error("job is no longer active");
    const evaluation = input.store
      .listEvaluations()
      .find((row) => row.id === application.evaluationId);
    if (!evaluation)
      throw new Error("queued evaluation authority was not found");
    const currentCriteriaVersion = configuredCriteriaVersion(
      input.config.criteria,
    );
    const currentJobContentHash = jobContentHash(job);
    if (
      !frozenEvaluationIdentityMatches(
        {
          profileId: application.profileId,
          profileVersion: application.profileVersion,
          criteriaVersion: evaluation.criteriaVersion,
          jobContentHash: evaluation.jobContentHash,
        },
        {
          profileId: profile.profileId,
          profileVersion: profile.version,
          criteriaVersion: currentCriteriaVersion,
          jobContentHash: currentJobContentHash,
        },
      )
    )
      throw new Error("queued evaluation frozen identity is stale");
    const adapters = input.adapters ?? inventoriedAdapters;
    const adapter = adapters.find((candidate) => candidate.id === job.provider);
    if (!adapter) throw new Error(`unsupported ATS adapter: ${job.provider}`);
    if (!input.config.application.allowedAdapters.includes(adapter.id))
      throw new Error(`ATS adapter is not allowlisted: ${adapter.id}`);
    if (adapter.readiness.tier !== "production-ready" && !input.exactCanary)
      throw new Error(
        `${adapter.id} is not production-ready: ${adapter.readiness.missingGates.join(",")}`,
      );

    const resumes = new ResumeStore(input.home, profiles);
    const paths = await resumes.showStoredJob(input.profileSlug, job);
    const verified = await resumes.verify(paths.directory);
    if (!verified.valid)
      throw new Error("exact-job resume artifact failed verification");
    const manifest = JSON.parse(
      await readFile(paths.manifestPath, "utf8"),
    ) as ResumeManifest;
    if (
      manifest.profile.id !== profile.profileId ||
      manifest.profile.slug !== input.profileSlug ||
      manifest.profile.version !== profile.version
    )
      throw new Error("exact-job resume profile binding does not match");

    const answers = new AuthoritativeAnswers({
      facts: profile.answers,
      evidence: Object.fromEntries(
        profile.facts
          .filter((fact) => fact.authority === "verified")
          .map((fact) => [fact.id, { id: fact.id, text: String(fact.value) }]),
      ),
    });
    const backend =
      input.backend ??
      (await selectConfiguredBrowserBackend(input.home, input.config));
    if (input.exactCanary) {
      const authorization: ExactCanaryAuthorization =
        input.exactCanary.loaded.authorization;
      const capability = exactCanaryAdmission(input.exactCanary.loaded);
      if (
        profile.profileId !== authorization.profileId ||
        input.profileSlug !== authorization.profileSlug ||
        profile.version !== authorization.profileVersion ||
        path.resolve(paths.pdfPath) !==
          path.resolve(authorization.resumePath) ||
        manifest.files["resume.pdf"] !== authorization.resumeSha256 ||
        backend.name !== authorization.backend ||
        !capability.permits({
          manifestDigest: input.exactCanary.loaded.manifestDigest,
          adapterId: adapter.id,
          company: job.company,
          title: job.title,
          requisition: job.requisition ?? "",
          wrapperCanonicalUrl: job.canonicalUrl,
          providerUrl: authorization.providerUrl,
          providerJobId: authorization.providerJobId,
          profileId: profile.profileId,
          profileVersion: profile.version,
          resumeSha256: manifest.files["resume.pdf"] ?? "",
          backend: backend.name,
        })
      )
        throw new Error(
          "exact canary capability does not match runtime authority",
        );
    }
    const runtimeProfiles = new ProfileStore(input.home);
    const operations = await createStandaloneApplicationOperations({
      home: input.home,
      config: input.config,
      store: input.store,
      profileSlug: input.profileSlug,
      profile,
      answers,
      resumes: new ResumeStore(input.home, runtimeProfiles),
      resumePath: paths.pdfPath,
      auditPath: paths.claimAuditPath,
      backend,
      exactTarget: input.exactCanary
        ? {
            wrapperCanonicalUrl:
              input.exactCanary.loaded.authorization.wrapperCanonicalUrl,
            providerUrl: input.exactCanary.loaded.authorization.providerUrl,
            providerJobId: input.exactCanary.loaded.authorization.providerJobId,
          }
        : undefined,
      closeAuthority: () => runtimeProfiles.close(),
    });
    const registry = new AtsAdapterRegistry([adapter]);
    const workflow = new ProductionApplicationWorkflow(
      adapter.id,
      registry,
      operations,
      (context) => {
        if (!context.leaseId || !context.worker)
          throw new Error("reconciliation authority is incomplete");
        return {
          attemptId: context.attemptId,
          leaseId: context.leaseId,
          worker: context.worker,
        };
      },
    );
    return {
      profile,
      answers,
      resume: {
        resumeHash: manifest.files["resume.pdf"]!,
        auditHash: manifest.files["claim-audit.json"]!,
        artifactHash: manifest.artifactHash,
      },
      adapter,
      registry,
      engine: workflow.engine,
      coordinator: new ApplicationCoordinator(input.store, workflow, {
        executionTimeoutMs: input.executionTimeoutMs,
        shutdownSignal: input.shutdownSignal,
        maxApplicationsPerDay: input.config.application.maxApplicationsPerDay,
        maxConcurrent: input.config.application.maxConcurrent,
        frozenIdentity: {
          profileId: profile.profileId,
          profileVersion: profile.version,
          criteriaVersion: currentCriteriaVersion,
          jobContentHash: currentJobContentHash,
        },
      }),
      backend,
    };
  } finally {
    profiles.close();
  }
}
