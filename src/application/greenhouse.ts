import type { AgentRuntime } from "../agent/runtime.js";
import type {
  BrowserAction,
  BrowserWorker,
  PageSnapshot,
} from "../browser/runtime.js";
import {
  AuthoritativeAnswers,
  MissingAuthoritativeFactError,
} from "./answers.js";
import type { WorkflowContext } from "./workflow.js";

export type GreenhouseWorkflowResult =
  | Readonly<{
      status: "external_confirmation";
      confirmation: Readonly<{ text: string; url: string }>;
      snapshot: PageSnapshot;
    }>
  | Readonly<{
      status: "blocked_missing_fact" | "automation_blocked";
      reason: string;
    }>;

type Options = Readonly<{
  runtime: AgentRuntime;
  browser: BrowserWorker;
  answers: AuthoritativeAnswers;
  resumePath: string;
  heartbeat: () => Promise<void>;
  applicationsEnabled?: boolean;
}>;

export class GreenhouseFixtureWorkflow {
  constructor(readonly options: Options) {}

  async #step(action: BrowserAction) {
    await this.options.heartbeat();
    return this.options.browser.execute(action);
  }

  async execute(context: WorkflowContext): Promise<GreenhouseWorkflowResult> {
    if (this.options.applicationsEnabled === false)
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
      await this.options.heartbeat();
      await this.options.browser.openAttempt({
        attemptId: context.attemptId,
        profileSnapshot: {
          profileId: context.profileId,
          profileVersion: context.profileVersion,
        },
        jobEvaluation: { jobId: context.job.id },
        artifactDirectory: "",
        policy: { applicationsEnabled: true },
      });
      await this.#step({ type: "navigate", url: context.job.canonicalUrl });
      const identity = await this.options.browser.snapshot();
      await this.options.heartbeat();
      if (
        identity.url !== context.job.canonicalUrl ||
        !identity.title.includes(context.job.title)
      )
        return {
          status: "automation_blocked",
          reason: "Greenhouse target identity mismatch",
        };
      if (/captcha|recaptcha|hcaptcha/i.test(identity.text)) {
        const challenge = await this.#step({
          type: "challenge",
          text: identity.text,
        });
        if (!challenge.ok)
          return {
            status: "automation_blocked",
            reason: `${challenge.challenge ?? "unknown"} challenge exhausted after ${challenge.attempts ?? 0} attempts`,
          };
      }

      const fullName = this.options.answers.fact("full_name");
      const email = this.options.answers.fact("email");
      if (typeof fullName !== "string" || typeof email !== "string")
        throw new MissingAuthoritativeFactError("full_name or email");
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
            profileSnapshot: {},
            jobEvaluation: { jobId: context.job.id },
            artifactDirectory: "",
            policy: { applicationsEnabled: true },
          },
        },
        { signal: new AbortController().signal },
      );
      const evidenceIds = (generated.output as { evidenceIds?: unknown })
        .evidenceIds;
      if (
        !Array.isArray(evidenceIds) ||
        !evidenceIds.every((id) => typeof id === "string")
      )
        throw new MissingAuthoritativeFactError("leadership_evidence");
      const narrative = this.options.answers.narrative(evidenceIds);

      await this.#step({ type: "fill", selector: "#name", value: fullName });
      await this.#step({ type: "fill", selector: "#email", value: email });
      await this.#step({
        type: "fill",
        selector: "#leadership",
        value: narrative.text,
      });
      await this.#step({
        type: "upload",
        selector: "#resume",
        path: this.options.resumePath,
      });
      await this.#step({ type: "click", selector: "#submit" });
      const confirmation = await this.options.browser.snapshot();
      await this.options.heartbeat();
      if (!/application received/i.test(confirmation.text))
        return {
          status: "automation_blocked",
          reason: "external confirmation not observed",
        };
      return {
        status: "external_confirmation",
        confirmation: { text: confirmation.text, url: confirmation.url },
        snapshot: confirmation,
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
}
