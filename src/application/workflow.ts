import type { NormalizedJob } from "../sources.js";
import type { ApplicationStatus, Store } from "../store.js";
import type { StrictReceipt } from "./receipts.js";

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
  | Readonly<{ status: "strict_receipt"; receipt: StrictReceipt }>
  | Readonly<{
      status: "external_confirmation";
      receipt: unknown;
      reason?: string;
    }>
  | Readonly<{
      status:
        | "blocked_missing_fact"
        | "automation_blocked"
        | "failed_retryable"
        | "failed_terminal"
        | "submission_uncertain"
        | "needs_human";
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
    | Readonly<{
        status: "submitted";
        receipt: unknown;
        authority?: Readonly<{ attemptId: string; leaseId: string; worker: string }>;
      }>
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
        result = {
          status: "failed_terminal",
          reason: "legacy external confirmation lacks strict receipt authority",
        };
      }
      if (result.status === "strict_receipt") {
        this.#submit(claim, result.receipt);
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


  #submit(
    claim: Readonly<{
      applicationId: number;
      attemptId: string;
      worker: string;
    }>,
    receipt: StrictReceipt,
  ) {
    this.store.recordValidatedReceipt({
      ...claim,
      receipt,
      receiptHash: receipt.receiptHash,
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
    if (result.status === "submitted" && result.receipt) {
      try {
        if (!result.authority)
          throw new Error("validated reconciliation authority is absent");
        this.store.recordReconciledValidatedReceipt({
          applicationId,
          attemptId: attempt.attemptId,
          worker: result.authority.worker,
          leaseId: result.authority.leaseId,
          receipt: result.receipt,
          receiptHash:
            typeof result.receipt === "object" && result.receipt !== null &&
            "receiptHash" in result.receipt
              ? String(result.receipt.receiptHash)
              : "",
        });
        return "submitted";
      } catch (error) {
        this.store.recordUnresolvedReconciliation(
          applicationId,
          error instanceof Error
            ? error.message
            : "adapter lifecycle assertion lacks validated strict receipt authority",
        );
        return "submission_uncertain";
      }
    }
    this.store.recordUnresolvedReconciliation(
      applicationId,
      "reconciliation evidence is unresolved",
    );
    return "submission_uncertain";
  }
}
