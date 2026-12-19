import type { AtsAdapterRegistry } from "./adapters/registry.js";
import type {
  AtsAdapter,
  DetectionInput,
  JobIdentity,
  PageClassificationObservation,
  ReceiptObservation,
  TargetObservation,
} from "./adapters/types.js";
import type { StrictReceipt } from "./receipts.js";
import type { WorkflowContext, WorkflowResult } from "./workflow.js";

export type PrepareApplicationInput = Readonly<{
  detection: DetectionInput;
  expected: JobIdentity;
  observeTarget: () => Promise<TargetObservation>;
  enterCandidateData: () => Promise<unknown>;
}>;

type EngineBlock = Readonly<{
  status:
    | "blocked_missing_fact"
    | "automation_blocked"
    | "failed_retryable"
    | "failed_terminal"
    | "submission_uncertain";
  reason: string;
}>;
type Cancelled = Readonly<{ status: "cancelled" }>;
type EngineStage<T> = T | EngineBlock | Cancelled;

export type ApplicationEngineOperations = {
  applicationsEnabled: boolean;
  heartbeat(context: WorkflowContext): Promise<void>;
  open(context: WorkflowContext): Promise<EngineStage<Readonly<{ sessionHandle: string }>>>;
  navigate(url: string): Promise<void>;
  detection(context: WorkflowContext): Promise<DetectionInput>;
  observeTarget(adapter: AtsAdapter, context: WorkflowContext): Promise<EngineStage<TargetObservation>>;
  discover(adapter: AtsAdapter, context: WorkflowContext): Promise<EngineStage<unknown>>;
  plan(adapter: AtsAdapter, discovered: unknown, context: WorkflowContext): Promise<EngineStage<unknown>>;
  execute(adapter: AtsAdapter, plan: unknown, context: WorkflowContext, signal: AbortSignal): Promise<EngineStage<unknown>>;
  upload(adapter: AtsAdapter, context: WorkflowContext, signal: AbortSignal): Promise<EngineStage<unknown>>;
  validate(adapter: AtsAdapter, context: WorkflowContext, signal: AbortSignal): Promise<EngineStage<unknown>>;
  bindReview(adapter: AtsAdapter, context: WorkflowContext, signal: AbortSignal): Promise<EngineStage<Readonly<{ digest: string }>>>;
  handleChallenge(adapter: AtsAdapter, context: WorkflowContext, signal: AbortSignal): Promise<
    | Readonly<{ status: "continue" }>
    | Readonly<{ status: "needs_human"; reason: string; durable: boolean }>
    | EngineBlock
    | Cancelled
  >;
  submit(adapter: AtsAdapter, review: Readonly<{ digest: string }>, context: WorkflowContext, signal: AbortSignal): Promise<
    | Readonly<{ status: "receipt_candidate"; page: PageClassificationObservation; observation: unknown }>
    | EngineBlock
    | Readonly<{ status: "cancelled" | "not_submitted" | "duplicate_blocked"; reason?: string }>
  >;
  persistArtifacts(adapter: AtsAdapter, submission: unknown, receipt: ReceiptObservation, context: WorkflowContext, signal: AbortSignal): Promise<EngineStage<unknown>>;
  validateReceipt(adapter: AtsAdapter, submission: unknown, receipt: ReceiptObservation, artifacts: unknown, context: WorkflowContext, signal: AbortSignal): Promise<
    | Readonly<{ status: "validated"; receipt: StrictReceipt }>
    | Readonly<{ status: "external_confirmation"; receipt: unknown }>
    | Readonly<{ status: "rejected"; reason: string }>
  >;
  reconcile?(adapter: AtsAdapter, context: WorkflowContext): Promise<
    | Readonly<{ status: "submitted"; receipt: ReceiptObservation; submission: unknown }>
    | Readonly<{ status: "not_submitted" }>
    | Readonly<{ status: "unresolved"; reason: string }>
  >;
  loadReconciliationArtifacts?(context: WorkflowContext): Promise<unknown>;
  close(): Promise<void>;
};

const terminal = (reason: string): WorkflowResult => ({ status: "failed_terminal", reason });
const isBlock = (value: unknown): value is EngineBlock => {
  if (!value || typeof value !== "object" || !("status" in value)) return false;
  return [
    "blocked_missing_fact",
    "automation_blocked",
    "failed_retryable",
    "failed_terminal",
    "submission_uncertain",
  ].includes(String((value as { status: unknown }).status));
};

export class AtsApplicationEngine {
  constructor(
    readonly registry: AtsAdapterRegistry,
    readonly operations?: ApplicationEngineOperations,
  ) {}

  async prepare(input: PrepareApplicationInput) {
    const { adapter } = await this.registry.detect(input.detection);
    const surface = await adapter.locateApplication(input.detection);
    if (surface.status !== "located")
      return { status: "surface-rejected" as const, reason: surface.reason };
    const target = await adapter.verifyTarget(
      await input.observeTarget(),
      input.expected,
    );
    if (target.status !== "verified")
      return { status: "target-rejected" as const, reason: target.reason };
    await input.enterCandidateData();
    return { status: "ready" as const, adapter, surface, target };
  }

  async execute(
    context: WorkflowContext,
    options: Readonly<{ signal: AbortSignal }>,
  ): Promise<WorkflowResult | Readonly<{ status: "needs_human"; reason: string }>> {
    const operations = this.operations;
    if (!operations) return terminal("production application engine is not configured");
    if (!operations.applicationsEnabled)
      return { status: "automation_blocked", reason: "applications are disabled" };
    let opened = false;
    let preserveSession = false;
    const stage = async <T>(operation: () => Promise<T>): Promise<T | undefined> => {
      if (options.signal.aborted) return undefined;
      await operations.heartbeat(context);
      if (options.signal.aborted) return undefined;
      const result = await operation();
      return options.signal.aborted ? undefined : result;
    };
    try {
      if (options.signal.aborted) return terminal("workflow cancelled");
      await operations.heartbeat(context);
      if (options.signal.aborted) return terminal("workflow cancelled");
      const open = await operations.open(context);
      if (isBlock(open)) return open;
      opened = true;
      if (options.signal.aborted) return terminal("workflow cancelled");
      const navigation = await stage(async () => {
        await operations.navigate(context.job.canonicalUrl);
        return true;
      });
      if (!navigation) return terminal("workflow cancelled");
      const detection = await stage(() => operations.detection(context));
      if (!detection) return terminal("workflow cancelled");
      const { adapter } = await this.registry.detect(detection);
      if (options.signal.aborted) return terminal("workflow cancelled");
      const surface = await adapter.locateApplication(detection);
      if (options.signal.aborted) return terminal("workflow cancelled");
      if (surface.status !== "located")
        return { status: "automation_blocked", reason: surface.reason };
      const expected: JobIdentity = {
        company: context.job.company,
        title: context.job.title,
        requisition: context.job.requisition ?? "",
        canonicalUrl: context.job.canonicalUrl,
      };
      const targetObservation = await stage(() => operations.observeTarget(adapter, context));
      if (!targetObservation) return terminal("workflow cancelled");
      if (isBlock(targetObservation)) return targetObservation;
      if ("status" in targetObservation && targetObservation.status === "cancelled")
        return terminal("workflow cancelled");
      const target = await adapter.verifyTarget(
        targetObservation as TargetObservation,
        expected,
      );
      if (options.signal.aborted) return terminal("workflow cancelled");
      if (target.status !== "verified")
        return { status: "automation_blocked", reason: target.reason };

      const preflightChallenge = await stage(() =>
        operations.handleChallenge(adapter, context, options.signal));
      if (!preflightChallenge) return terminal("workflow cancelled");
      if (preflightChallenge.status === "needs_human") {
        preserveSession = preflightChallenge.durable;
        return { status: "needs_human", reason: preflightChallenge.reason };
      }
      if (isBlock(preflightChallenge)) return preflightChallenge;
      if (preflightChallenge.status !== "continue")
        return terminal("workflow cancelled");

      const discovered = await stage(() => operations.discover(adapter, context));
      if (!discovered) return terminal("workflow cancelled");
      if (isBlock(discovered)) return discovered;
      const plan = await stage(() => operations.plan(adapter, discovered, context));
      if (!plan) return terminal("workflow cancelled");
      if (isBlock(plan)) return plan;
      const execution = await stage(() => operations.execute(adapter, plan, context, options.signal));
      if (!execution) return terminal("workflow cancelled");
      if (isBlock(execution)) return execution;
      const upload = await stage(() => operations.upload(adapter, context, options.signal));
      if (!upload) return terminal("workflow cancelled");
      if (isBlock(upload)) return upload;
      const validation = await stage(() => operations.validate(adapter, context, options.signal));
      if (!validation) return terminal("workflow cancelled");
      if (isBlock(validation)) return validation;
      const review = await stage(() => operations.bindReview(adapter, context, options.signal));
      if (!review) return terminal("workflow cancelled");
      if (isBlock(review)) return review;
      if (!("digest" in review)) return terminal("pre-submit review was not bound");
      const submission = await stage(() => operations.submit(adapter, review, context, options.signal));
      if (!submission) return terminal("workflow cancelled");
      if (isBlock(submission)) return submission;
      if (submission.status !== "receipt_candidate")
        return terminal(submission.reason ?? submission.status);
      const receipt = await adapter.observeReceipt(submission.page);
      if (options.signal.aborted) return terminal("workflow cancelled");
      const observedReceipt: ReceiptObservation = receipt ?? {
        surface: "page",
        receiptUrl: submission.page.url,
        confirmationText: submission.page.textSignals.join(" "),
      };
      const artifacts = await stage(() =>
        operations.persistArtifacts(adapter, submission.observation, observedReceipt, context, options.signal));
      if (!artifacts) return terminal("workflow cancelled");
      if (isBlock(artifacts)) return artifacts;
      const strict = await stage(() =>
        operations.validateReceipt(adapter, submission.observation, observedReceipt, artifacts, context, options.signal));
      if (!strict) return terminal("workflow cancelled");
      if (strict.status === "external_confirmation") return strict;
      if (strict.status !== "validated") return terminal(strict.reason);
      return { status: "strict_receipt", receipt: strict.receipt };
    } catch (error) {
      return terminal(error instanceof Error ? error.message : String(error));
    } finally {
      if (opened && !preserveSession) await operations.close();
    }
  }

  async reconcile(
    context: WorkflowContext,
    authority: Readonly<{ attemptId: string; leaseId: string; worker: string }>,
  ): Promise<
    | Readonly<{ status: "validated"; receipt: StrictReceipt }>
    | Readonly<{ status: "not_submitted" }>
    | Readonly<{ status: "unresolved"; reason: string }>
  > {
    const operations = this.operations;
    if (!operations?.reconcile || !operations.loadReconciliationArtifacts)
      return { status: "unresolved", reason: "authoritative reconciliation is not configured" };
    if (authority.attemptId !== context.attemptId)
      return { status: "unresolved", reason: "reconciliation attempt authority is stale" };
    try {
      await operations.heartbeat(context);
      const detection = await operations.detection(context);
      const { adapter } = await this.registry.detect(detection);
      const result = await operations.reconcile(adapter, context);
      if (result.status !== "submitted") return result;
      const artifacts = await operations.loadReconciliationArtifacts(context);
      const validated = await operations.validateReceipt(
        adapter,
        result.submission,
        result.receipt,
        artifacts,
        context,
        new AbortController().signal,
      );
      if (validated.status !== "validated")
        return {
          status: "unresolved",
          reason:
            validated.status === "rejected"
              ? validated.reason
              : "reconciliation requires a validated strict receipt",
        };
      return { status: "validated", receipt: validated.receipt };
    } catch (error) {
      return {
        status: "unresolved",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
