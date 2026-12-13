import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { AgentRuntime, type AttemptContext } from "../src/agent/runtime.js";
import { AuthoritativeAnswers } from "../src/application/answers.js";
import { GreenhouseFixtureWorkflow } from "../src/application/greenhouse.js";
import {
  BrowserWorker,
  type BrowserTransport,
  type PageSnapshot,
} from "../src/browser/runtime.js";

class GreenhouseFixtureTransport implements BrowserTransport {
  readonly values = new Map<string, string>();
  url = "about:blank";
  closed = false;

  async navigate(url: string) {
    this.url = url;
  }
  async waitFor() {}
  async fill(selector: string, value: string) {
    this.values.set(selector, value);
  }
  async read(selector: string) {
    return this.values.get(selector) ?? null;
  }
  async upload(selector: string, filePath: string) {
    this.values.set(selector, filePath);
  }
  async click(selector: string) {
    assert.equal(selector, "#submit");
    this.url = "https://boards.example.test/jobs/SYN-1/confirmation";
  }
  async snapshot(): Promise<PageSnapshot> {
    const confirmed = this.url.endsWith("/confirmation");
    return {
      url: this.url,
      title: confirmed ? "Application received" : "Synthetic Engineer",
      text: confirmed
        ? "Application received"
        : "Synthetic Greenhouse application",
      controls: [...this.values].map(([selector, value]) => ({
        selector,
        value,
      })),
    };
  }
  async solveChallenge() {
    return true;
  }
  async close() {
    this.closed = true;
  }
}

const context: AttemptContext = {
  attemptId: "00000000-0000-4000-8000-000000000001",
  profileSnapshot: { profileId: "synthetic-profile", profileVersion: 3 },
  jobEvaluation: { jobId: "greenhouse:synthetic:1" },
  artifactDirectory: "/tmp/synthetic-attempt",
  policy: { applicationsEnabled: true },
};

test("fixture Greenhouse execution uses authoritative answers and returns external confirmation observations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-greenhouse-"));
  const resumePath = path.join(root, "synthetic-resume.pdf");
  await writeFile(resumePath, "synthetic resume fixture");
  const transport = new GreenhouseFixtureTransport();
  const browser = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => transport,
    maxChallengeAttempts: 2,
  });
  const runtime = new AgentRuntime({
    provider: {
      complete: async () => ({
        content: JSON.stringify({ evidenceIds: ["ev-leadership"] }),
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    },
    tools: [],
    budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
  });
  const heartbeats: string[] = [];
  const workflow = new GreenhouseFixtureWorkflow({
    runtime,
    browser,
    answers: new AuthoritativeAnswers({
      facts: {
        full_name: "Synthetic Candidate",
        email: "candidate@example.test",
      },
      evidence: {
        leadership: {
          id: "ev-leadership",
          text: "Led a synthetic platform team.",
        },
      },
    }),
    resumePath,
    heartbeat: async () => heartbeats.push("beat"),
  });

  const result = await workflow.execute({
    applicationId: 1,
    attemptId: context.attemptId,
    profileId: "synthetic-profile",
    profileVersion: 3,
    job: {
      id: "greenhouse:synthetic:1",
      provider: "greenhouse",
      sourceKey: "synthetic",
      title: "Synthetic Engineer",
      company: "Synthetic Corp",
      canonicalUrl: "https://boards.example.test/jobs/SYN-1",
      requisition: "SYN-1",
      description: "Synthetic fixture only.",
      locations: [{ country: "US", remote: true }],
    },
  });

  assert.equal(result.status, "external_confirmation");
  if (result.status !== "external_confirmation") return;
  assert.equal(result.confirmation.text, "Application received");
  assert.equal(result.confirmation.url.endsWith("/confirmation"), true);
  assert.equal(transport.values.get("#name"), "Synthetic Candidate");
  assert.equal(transport.values.get("#email"), "candidate@example.test");
  assert.equal(
    transport.values.get("#leadership"),
    "Led a synthetic platform team.",
  );
  assert.equal(transport.values.get("#resume"), resumePath);
  assert.ok(heartbeats.length >= 6);
  assert.equal(transport.closed, true);
});
