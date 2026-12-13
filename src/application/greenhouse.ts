import type { AgentRuntime } from "../agent/runtime.js";
import type { BrowserAction, BrowserWorker } from "../browser/runtime.js";
import {
  AuthoritativeAnswers,
  MissingAuthoritativeFactError,
} from "./answers.js";
import { createReceipt } from "./receipts.js";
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
  now?: () => Date;
}>;

export class GreenhouseFixtureWorkflow implements AtsWorkflow {
  readonly name = "greenhouse";
  constructor(readonly options: Options) {}

  #checkCancelled(signal: AbortSignal) {
    if (signal.aborted) throw signal.reason ?? new Error("workflow cancelled");
  }

  async #step(action: BrowserAction, signal: AbortSignal) {
    this.#checkCancelled(signal);
    await this.options.heartbeat();
    this.#checkCancelled(signal);
    const result = await this.options.browser.execute(action);
    this.#checkCancelled(signal);
    return result;
  }

  async execute(
    context: WorkflowContext,
    options: Readonly<{ signal: AbortSignal }> = {
      signal: new AbortController().signal,
    },
  ): Promise<WorkflowResult> {
    const { signal } = options;
    if (this.options.applicationsEnabled !== true)
      return {
        status: "automation_blocked",
        reason: "applications are disabled",
      };
    let url: URL;
    try {
      url = new URL(context.job.canonicalUrl);
    } catch {
      return { status: "automation_blocked", reason: "invalid canonical URL" };
    }
    if (
      context.job.provider !== "greenhouse" ||
      url.protocol !== "https:" ||
      !url.hostname.endsWith(".test")
    )
      return {
        status: "automation_blocked",
        reason:
          "fixture Greenhouse workflow accepts synthetic .test pages only",
      };

    try {
      const fullName = this.options.answers.fact("full_name");
      const email = this.options.answers.fact("email");
      if (typeof fullName !== "string" || typeof email !== "string")
        throw new MissingAuthoritativeFactError("full_name or email");
      await this.options.heartbeat();
      this.#checkCancelled(signal);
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
      await this.#step(
        { type: "navigate", url: context.job.canonicalUrl },
        signal,
      );
      const identity = await this.options.browser.snapshot();
      this.#checkCancelled(signal);
      await this.options.heartbeat();
      if (
        identity.url !== context.job.canonicalUrl ||
        !identity.title.includes(context.job.title) ||
        !identity.text.includes(context.job.company) ||
        !identity.text.includes(context.job.title) ||
        !context.job.requisition ||
        !identity.text.includes(context.job.requisition)
      )
        return {
          status: "automation_blocked",
          reason: "Greenhouse target identity mismatch",
        };
      if (/captcha|recaptcha|hcaptcha/i.test(identity.text)) {
        const challenge = await this.#step(
          {
            type: "challenge",
            text: identity.text,
          },
          signal,
        );
        if (!challenge.ok)
          return {
            status: "automation_blocked",
            reason: `${challenge.challenge ?? "unknown"} challenge exhausted after ${challenge.attempts ?? 0} attempts`,
          };
      }

      const generated = await this.options.runtime.run(
        {
          objective:
            "Select only authoritative evidence IDs for the leadership answer",
          untrustedContent: {
            job: context.job.description,
            webpage: identity.text,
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
      const evidenceIds = (generated.output as { evidenceIds?: unknown })
        .evidenceIds;
      if (
        !Array.isArray(evidenceIds) ||
        !evidenceIds.every((id) => typeof id === "string")
      )
        throw new MissingAuthoritativeFactError("leadership_evidence");
      const narrative = this.options.answers.narrative(evidenceIds);

      const populatedFields = [
        ["#name", fullName],
        ["#email", email],
        ["#leadership", narrative.text],
      ] as const;
      for (const [selector, value] of populatedFields)
        await this.#step({ type: "fill", selector, value }, signal);
      await this.#step(
        {
          type: "upload",
          selector: "#resume",
          path: this.options.resumePath,
        },
        signal,
      );
      const expectedReadbacks = [
        ...populatedFields,
        ["#resume", this.options.resumePath] as const,
      ];
      for (const [selector, expected] of expectedReadbacks) {
        const readback = await this.#step({ type: "read", selector }, signal);
        if (readback.observed !== expected)
          return {
            status: "automation_blocked",
            reason:
              selector === "#resume"
                ? "uploaded resume identity mismatch"
                : `populated field identity mismatch for ${selector}`,
          };
      }
      await this.#step({ type: "click", selector: "#submit" }, signal);
      const confirmation = await this.options.browser.snapshot();
      this.#checkCancelled(signal);
      await this.options.heartbeat();
      if (!/application received/i.test(confirmation.text))
        return {
          status: "automation_blocked",
          reason: "external confirmation not observed",
        };
      return {
        status: "external_confirmation",
        receipt: createReceipt(
          {
            schemaVersion: 1,
            jobId: context.job.id,
            applicantId: context.applicantId,
            profileId: context.profileId,
            profileVersion: context.profileVersion,
            attemptId: context.attemptId,
            workflow: context.workflow,
            company: context.job.company,
            role: context.job.title,
            requisition: context.job.requisition ?? "",
            canonicalUrl: context.job.canonicalUrl,
            jobContentHash: context.jobContentHash,
            resumeHash: context.resumeHash,
            auditHash: context.auditHash,
          },
          {
            confirmationText: confirmation.text,
            submittedAt: (this.options.now?.() ?? new Date()).toISOString(),
            receiptUrl: confirmation.url,
            screenshotPath: this.options.screenshotPath,
          },
        ),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        error instanceof MissingAuthoritativeFactError ||
        /authoritative evidence/i.test(message)
      )
        return { status: "blocked_missing_fact", reason: message };
      throw error;
    } finally {
      await this.options.browser.close();
    }
  }

  async reconcile(): Promise<Readonly<{ status: "not_submitted" }>> {
    return { status: "not_submitted" };
  }
}
