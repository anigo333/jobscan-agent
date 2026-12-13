import { createHash } from "node:crypto";
import type { NormalizedJob } from "../sources.js";
import type { ApplicationStatus, Store } from "../store.js";
import {
  validateReceipt,
  type ApplicationReceipt,
  type ReceiptIdentity,
} from "./receipts.js";

export type WorkflowContext = Readonly<{
  applicationId: number;
  attemptId: string;
  applicantId: string;
  profileId: string;
  profileVersion: number;
  workflow: string;
  jobContentHash: string;
  resumeHash: string;
  auditHash: string;
  job: NormalizedJob;
}>;

export type WorkflowResult =
  | Readonly<{ status: "external_confirmation"; receipt: unknown }>
  | Readonly<{
      status:
        | "blocked_missing_fact"
        | "automation_blocked"
        | "failed_retryable"
        | "failed_terminal";
      reason: string;
    }>
  | Readonly<{ status: "challenge_retry"; reason: string; retry: true }>;

export interface AtsWorkflow {
  readonly name: string;
  execute(
    context: WorkflowContext,
    options: Readonly<{ signal: AbortSignal }>,
  ): Promise<WorkflowResult>;
  reconcile(
    context: WorkflowContext,
  ): Promise<
    | Readonly<{ status: "submitted"; receipt: unknown }>
    | Readonly<{ status: "not_submitted" }>
    | Readonly<{ status: "unresolved"; reason: string }>
  >;
}

class WorkflowExecutionTimeoutError extends Error {
  constructor() {
    super("workflow execution timed out without terminal evidence");
    this.name = "WorkflowExecutionTimeoutError";
  }
}

export class ApplicationCoordinator {
  constructor(
    readonly store: Store,
    readonly workflow: AtsWorkflow,
    readonly options: Readonly<{ executionTimeoutMs?: number }> = {},
  ) {}

  async #execute(context: WorkflowContext) {
    const timeoutMs = this.options.executionTimeoutMs ?? 300_000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.workflow.execute(context, { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new WorkflowExecutionTimeoutError();
            reject(error);
            controller.abort(error);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async processNext(
    worker: string,
    bindings: Readonly<{
      applicantId: string;
      resumeHash: string;
      auditHash: string;
    }>,
  ): Promise<ApplicationStatus | undefined> {
    const claim = this.store.claimAttempt({
      worker,
      leaseSeconds: 300,
      workflow: this.workflow.name,
      ...bindings,
    });
    if (!claim) return undefined;
    const job = this.store.getJob(claim.jobId) as NormalizedJob;
    const context: WorkflowContext = {
      ...claim,
      ...bindings,
      workflow: this.workflow.name,
      job,
    };
    try {
      let result = await this.#execute(context);
      if (result.status === "challenge_retry") {
        result = await this.#execute(context);
        if (result.status === "challenge_retry")
          result = {
            status: "automation_blocked",
            reason: "challenge retry exhausted",
          };
      }
      if (result.status === "external_confirmation") {
        const expected: ReceiptIdentity = {
          schemaVersion: 1,
          jobId: job.id,
          applicantId: bindings.applicantId,
          profileId: claim.profileId,
          profileVersion: claim.profileVersion,
          attemptId: claim.attemptId,
          workflow: this.workflow.name,
          company: job.company,
          role: job.title,
          requisition: job.requisition ?? "",
          canonicalUrl: job.canonicalUrl,
          jobContentHash: claim.jobContentHash,
          resumeHash: bindings.resumeHash,
          auditHash: bindings.auditHash,
        };
        const receipt = validateReceipt(result.receipt, expected);
        this.#submit(claim, receipt);
        return "submitted";
      }
      this.store.finishAttempt(claim.applicationId, result.status, {
        reason: result.reason,
        worker,
        attemptId: claim.attemptId,
      });
      return result.status;
    } catch (error) {
      const status =
        error instanceof WorkflowExecutionTimeoutError
          ? "submission_uncertain"
          : "failed_terminal";
      this.store.finishAttempt(claim.applicationId, status, {
        reason: error instanceof Error ? error.message : String(error),
        worker,
        attemptId: claim.attemptId,
      });
      return status;
    }
  }

  #receiptHash(receipt: ApplicationReceipt) {
    return createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  }

  #submit(
    claim: Readonly<{
      applicationId: number;
      attemptId: string;
      worker: string;
    }>,
    receipt: ApplicationReceipt,
  ) {
    this.store.recordValidatedReceipt({
      ...claim,
      receipt,
      receiptHash: this.#receiptHash(receipt),
    });
  }

  async drain(
    worker: string,
    bindings: Readonly<{
      applicantId: string;
      resumeHash: string;
      auditHash: string;
    }>,
    limit: number,
  ) {
    const statuses: ApplicationStatus[] = [];
    for (let index = 0; index < limit; index += 1) {
      const status = await this.processNext(worker, bindings);
      if (status === undefined) break;
      statuses.push(status);
    }
    return statuses;
  }

  async retry(applicationId: number): Promise<ApplicationStatus> {
    const application = this.store
      .listApplications()
      .find((row) => row.id === applicationId);
    if (!application) throw new Error("application not found");
    if (application.status === "submitted") return "submitted";
    if (application.status === "queued") return "queued";
    if (application.status === "submission_uncertain")
      return this.reconcile(applicationId);
    this.store.retryAttempt(applicationId);
    return "queued";
  }

  async reconcile(applicationId: number): Promise<ApplicationStatus> {
    const application = this.store
      .listApplications()
      .find((row) => row.id === applicationId);
    const attempt = this.store
      .listAttempts()
      .filter((row) => row.applicationId === applicationId)
      .at(-1);
    if (application?.status === "submitted" && attempt?.status === "submitted")
      return "submitted";
    if (
      application?.status === "queued" &&
      attempt?.status === "failed_retryable"
    )
      return "queued";
    if (
      !application ||
      !attempt ||
      application.status !== "submission_uncertain"
    )
      throw new Error("application is not awaiting reconciliation");
    if (attempt.workflow !== this.workflow.name)
      throw new Error(
        "reconciliation workflow does not match attempt workflow",
      );
    const job = this.store.getJob(application.jobId) as NormalizedJob;
    const context: WorkflowContext = {
      applicationId,
      attemptId: attempt.attemptId,
      applicantId: attempt.applicantId,
      profileId: attempt.profileId,
      profileVersion: attempt.profileVersion,
      workflow: attempt.workflow,
      jobContentHash: attempt.jobContentHash,
      resumeHash: attempt.resumeHash,
      auditHash: attempt.auditHash,
      job,
    };
    const result = await this.workflow.reconcile(context);
    if (result.status === "unresolved") {
      this.store.recordUnresolvedReconciliation(applicationId, result.reason);
      return "submission_uncertain";
    }
    if (result.status === "not_submitted") {
      this.store.reconcileNotSubmitted(applicationId, attempt.attemptId);
      return "queued";
    }
    const receipt = validateReceipt(result.receipt, {
      schemaVersion: 1,
      jobId: job.id,
      applicantId: attempt.applicantId,
      profileId: attempt.profileId,
      profileVersion: attempt.profileVersion,
      attemptId: attempt.attemptId,
      workflow: attempt.workflow,
      company: job.company,
      role: job.title,
      requisition: job.requisition ?? "",
      canonicalUrl: job.canonicalUrl,
      jobContentHash: attempt.jobContentHash,
      resumeHash: attempt.resumeHash,
      auditHash: attempt.auditHash,
    });
    this.store.recordReconciledReceipt({
      applicationId,
      attemptId: attempt.attemptId,
      receipt,
      receiptHash: this.#receiptHash(receipt),
    });
    return "submitted";
  }
}
