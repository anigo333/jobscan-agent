import type { AgentRuntime } from "../agent/runtime.js";
import type { BrowserWorker, PageSnapshot } from "../browser/runtime.js";
import { AtsAdapterRegistry } from "./adapters/registry.js";
import { greenhouseAdapter } from "./adapters/greenhouse.js";
import type {
  DetectionInput,
  PageClassificationObservation,
} from "./adapters/types.js";
import { AuthoritativeAnswers } from "./answers.js";
import {
  type ApplicationEngineOperations,
  ProductionApplicationWorkflow,
} from "./engine.js";

import type {
  AtsWorkflow,
  WorkflowContext,
  WorkflowResult,
} from "./workflow.js";

type Options = Readonly<{
  runtime: AgentRuntime;
  browser: BrowserWorker;
  answers: AuthoritativeAnswers;
  resumePath: string;
  heartbeat: () => Promise<void>;
  applicationsEnabled?: boolean;
  resumeHash: string;
  auditHash: string;
  screenshotPath: string;
  artifactDirectory?: string;
  applicationSurface?: "direct" | "embedded";
  now?: () => Date;
}>;

type FixtureState = {
  snapshot?: PageSnapshot;
  identity?: Readonly<{ fullName: string; email: string }>;
  narrative?: string;
  confirmation?: PageSnapshot;
};

const detectFixture = (
  snapshot: PageSnapshot,
  surface: "direct" | "embedded",
): DetectionInput => ({
  url: snapshot.url,
  dom: {
    frameUrls:
      surface === "embedded"
        ? ["https://boards.greenhouse.io/embed/job_app"]
        : [],
    markers: ["greenhouse", "form#application"],
  },
});

export class GreenhouseFixtureWorkflow implements AtsWorkflow {
  readonly name = "greenhouse";
  readonly productionWorkflow: ProductionApplicationWorkflow;

  constructor(readonly options: Options) {
    this.productionWorkflow = new ProductionApplicationWorkflow(
      this.name,
      new AtsAdapterRegistry([greenhouseAdapter]),
      this.#operations(),
      (context) => ({
        attemptId: context.attemptId,
        leaseId: context.leaseId ?? "reconciliation-unavailable",
        worker: context.worker ?? "reconciliation-unavailable",
      }),
    );
  }

  #operations(): ApplicationEngineOperations {
    const state: FixtureState = {};
    const step = async (
      action: Parameters<BrowserWorker["execute"]>[0],
      signal: AbortSignal,
    ) => {
      if (signal.aborted) throw signal.reason ?? new Error("workflow cancelled");
      const result = await this.options.browser.execute(action);
      if (signal.aborted) throw signal.reason ?? new Error("workflow cancelled");
      return result;
    };
    const observation = (snapshot: PageSnapshot): PageClassificationObservation => ({
      url: snapshot.url,
      textSignals: [snapshot.text],
      formPresent: !snapshot.url.endsWith("/confirmation"),
      submitControlPresent: !snapshot.url.endsWith("/confirmation"),
      validationErrors: [],
      network: [],
      diagnostics: [],
    });
    return {
      applicationsEnabled: this.options.applicationsEnabled === true,
      heartbeat: async () => this.options.heartbeat(),
      open: async (context) => {
        try {
          state.identity = {
            fullName: String(this.options.answers.fact("full_name")),
            email: String(this.options.answers.fact("email")),
          };
        } catch (error) {
          return {
            status: "blocked_missing_fact",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
        await this.options.browser.openAttempt({
          attemptId: context.attemptId,
          profileSnapshot: {
            profileId: context.profileId,
            profileVersion: context.profileVersion,
          },
          jobEvaluation: {
            jobId: context.job.id,
            company: context.job.company,
            role: context.job.title,
            requisition: context.job.requisition,
            canonicalUrl: context.job.canonicalUrl,
          },
          artifactDirectory: this.options.artifactDirectory ?? "",
          policy: { applicationsEnabled: this.options.applicationsEnabled },
        });
        return { sessionHandle: context.attemptId };
      },
      openReconciliation: async (context) => {
        await this.options.browser.openAttempt({
          attemptId: context.attemptId,
          profileSnapshot: {
            profileId: context.profileId,
            profileVersion: context.profileVersion,
          },
          jobEvaluation: {
            jobId: context.job.id,
            company: context.job.company,
            role: context.job.title,
            requisition: context.job.requisition,
            canonicalUrl: context.job.canonicalUrl,
          },
          artifactDirectory: this.options.artifactDirectory ?? "",
          policy: { applicationsEnabled: this.options.applicationsEnabled },
        });
        return { sessionHandle: context.attemptId };
      },
      navigate: async (url) => {
        await this.options.browser.execute({ type: "navigate", url });
      },
      detection: async (context) => {
        try {
          state.snapshot = await this.options.browser.snapshot();
          return detectFixture(
            state.snapshot,
            this.options.applicationSurface ?? "embedded",
          );
        } catch {
          return {
            url: context.job.canonicalUrl,
            dom: {
              frameUrls:
                this.options.applicationSurface !== "direct"
                  ? ["https://boards.greenhouse.io/embed/job_app"]
                  : [],
              markers: ["greenhouse", "form#application"],
            },
          };
        }
      },
      observeTarget: async (_adapter, context) => {
        const snapshot = state.snapshot ?? (await this.options.browser.snapshot());
        const exactIdentity =
          snapshot.url === context.job.canonicalUrl &&
          snapshot.title.includes(context.job.title) &&
          snapshot.text.includes(context.job.company) &&
          snapshot.text.includes(context.job.title) &&
          Boolean(context.job.requisition) &&
          snapshot.text.includes(context.job.requisition ?? "");
        if (!exactIdentity)
          return {
            status: "automation_blocked",
            reason: "Greenhouse target identity mismatch",
          };
        const canonical = new URL(context.job.canonicalUrl);
        return {
          finalUrl: `https://boards.greenhouse.io${canonical.pathname}`,
          company: exactIdentity ? context.job.company : null,
          title: exactIdentity ? context.job.title : null,
          requisition: exactIdentity ? (context.job.requisition ?? null) : null,
          active: true,
          formPresent: true,
          applyControlPresent: true,
          surfaceKind: this.options.applicationSurface ?? "embedded",
        };
      },
      discover: async () => ({ status: "discovered" }),
      plan: async () => ({ status: "planned" }),
      execute: async (_adapter, _plan, context, signal) => {
        const generated = await this.options.runtime.run(
          {
            objective: "Select only authoritative evidence IDs for the leadership answer",
            untrustedContent: {
              job: context.job.description,
              webpage: state.snapshot?.text ?? "",
            },
            context: {
              attemptId: context.attemptId,
              profileSnapshot: {
                profileId: context.profileId,
                profileVersion: context.profileVersion,
              },
              jobEvaluation: {
                jobId: context.job.id,
                company: context.job.company,
                role: context.job.title,
                requisition: context.job.requisition,
                canonicalUrl: context.job.canonicalUrl,
              },
              artifactDirectory: this.options.artifactDirectory ?? "",
              policy: { applicationsEnabled: this.options.applicationsEnabled },
            },
          },
          { signal },
        );
        const evidenceIds = (generated.output as { evidenceIds?: unknown }).evidenceIds;
        if (!Array.isArray(evidenceIds) || !evidenceIds.every((id) => typeof id === "string"))
          return {
            status: "blocked_missing_fact",
            reason: "missing authoritative fact: leadership_evidence",
          };
        try {
          state.narrative = this.options.answers.narrative(evidenceIds).text;
        } catch (error) {
          return {
            status: "blocked_missing_fact",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
        for (const [selector, value] of [
          ["#name", state.identity!.fullName],
          ["#email", state.identity!.email],
          ["#leadership", state.narrative],
        ] as const)
          await step({ type: "fill", selector, value }, signal);
        return { status: "executed" };
      },
      upload: async (_adapter, _context, signal) => {
        await step({ type: "upload", selector: "#resume", path: this.options.resumePath }, signal);
        return { status: "uploaded" };
      },
      validate: async (_adapter, _context, signal) => {
        const expected = [
          ["#name", state.identity!.fullName],
          ["#email", state.identity!.email],
          ["#leadership", state.narrative!],
          ["#resume", this.options.resumePath],
        ] as const;
        for (const [selector, value] of expected) {
          const readback = await step({ type: "read", selector }, signal);
          if (readback.observed !== value)
            return {
              status: "automation_blocked",
              reason:
                selector === "#resume"
                  ? "uploaded resume identity mismatch"
                  : `populated field identity mismatch for ${selector}`,
            };
        }
        return { status: "valid" };
      },
      bindReview: async () => ({ status: "reviewed", digest: "fixture-review" }),
      handleChallenge: async (adapter, _context, signal) => {
        const snapshot = await this.options.browser.snapshot();
        const challenge = await adapter.classifyChallenge(observation(snapshot));
        if (challenge.kind === "none") return { status: "continue" };
        const result = await step({ type: "challenge", text: snapshot.text }, signal);
        return result.ok
          ? { status: "continue" }
          : {
              status: "automation_blocked",
              reason: `${result.challenge ?? "unknown"} challenge exhausted after ${result.attempts ?? 0} attempts`,
            };
      },
      submit: async (_adapter, _review, _context, signal) => {
        await step({ type: "click", selector: "#submit" }, signal);
        state.confirmation = await this.options.browser.snapshot();
        if (!/application received/i.test(state.confirmation.text))
          return { status: "automation_blocked", reason: "external confirmation not observed" };
        return {
          status: "receipt_candidate",
          page: observation(state.confirmation),
          observation: state.confirmation,
        };
      },
      persistArtifacts: async () => ({ status: "persisted" }),
      validateReceipt: async () => ({
        status: "rejected",
        reason: "authoritative receipt not observed",
      }),
      reconcile: async (adapter, context) => {
        const result = await adapter.reconcile({
          expected: {
            company: context.job.company,
            title: context.job.title,
            requisition: context.job.requisition ?? "",
            canonicalUrl: context.job.canonicalUrl,
          },
        });
        if (result.status === "submitted")
          return {
            status: "submitted",
            receipt: result.receipt,
            submission: { reconciled: true },
          };
        if (result.status === "not-submitted") return { status: "not_submitted" };
        return { status: "unresolved", reason: result.reason };
      },
      loadReconciliationArtifacts: async () => ({}),
      close: async () => this.options.browser.close(),
    };
  }

  async execute(
    context: WorkflowContext,
    options: Readonly<{ signal: AbortSignal }> = {
      signal: new AbortController().signal,
    },
  ): Promise<WorkflowResult> {
    return this.productionWorkflow.execute(context, options);
  }

  async reconcile(context: WorkflowContext) {
    return this.productionWorkflow.reconcile(context);
  }
}
