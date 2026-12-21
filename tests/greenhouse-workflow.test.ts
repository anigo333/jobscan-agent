import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { AgentRuntime, type AttemptContext } from "../src/agent/runtime.js";
import { AuthoritativeAnswers } from "../src/application/answers.js";
import { ProductionApplicationWorkflow } from "../src/application/engine.js";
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
  applicationText =
    "Synthetic Corp | Synthetic Engineer | Requisition SYN-1 | Synthetic Greenhouse application";
  uploadedValue?: string;
  challengeAttempts = 0;
  challengeSolved = true;
  clicked = false;
  mutateAfterUpload?: Readonly<{ selector: string; value: string }>;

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
    this.values.set(selector, this.uploadedValue ?? filePath);
    if (this.mutateAfterUpload)
      this.values.set(
        this.mutateAfterUpload.selector,
        this.mutateAfterUpload.value,
      );
  }
  async click(selector: string) {
    assert.equal(selector, "#submit");
    this.clicked = true;
    this.url = "https://boards.example.test/jobs/SYN-1/confirmation";
  }
  async snapshot(): Promise<PageSnapshot> {
    const confirmed = this.url.endsWith("/confirmation");
    return {
      url: this.url,
      title: confirmed ? "Application received" : "Synthetic Engineer",
      text: confirmed ? "Application received" : this.applicationText,
      controls: [...this.values].map(([selector, value]) => ({
        selector,
        value,
      })),
    };
  }
  async solveChallenge() {
    this.challengeAttempts += 1;
    return this.challengeSolved;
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

const workflowBindings = {
  applicantId: "synthetic-applicant",
  workflow: "greenhouse",
  jobContentHash: "c".repeat(64),
  resumeHash: "a".repeat(64),
  auditHash: "b".repeat(64),
} as const;

test("fixture Greenhouse execution uses authoritative answers and remains uncertain without a strict receipt", async () => {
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
        full_name: {
          value: "Synthetic Candidate",
          provenance: "owner-confirmed:synthetic",
        },
        email: {
          value: "candidate@example.test",
          provenance: "owner-confirmed:synthetic",
        },
      },
      evidence: {
        leadership: {
          id: "ev-leadership",
          text: "Led a synthetic platform team.",
        },
      },
    }),
    resumePath,
    heartbeat: async () => {
      heartbeats.push("beat");
    },
    applicationsEnabled: true,
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/tmp/synthetic-attempt/confirmation.png",
    now: () => new Date("2026-12-13T20:00:00.000Z"),
  });

  assert.ok(workflow.productionWorkflow instanceof ProductionApplicationWorkflow);
  const result = await workflow.execute({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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

  assert.deepEqual(result, {
    status: "submission_uncertain",
    reason: "authoritative receipt not observed",
  });
  assert.equal(workflow.name, "greenhouse");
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

test("fixture Greenhouse blocks a missing authoritative fact before browser data entry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-greenhouse-"));
  const resumePath = path.join(root, "synthetic-resume.pdf");
  await writeFile(resumePath, "synthetic resume fixture");
  const transport = new GreenhouseFixtureTransport();
  const result = await new GreenhouseFixtureWorkflow({
    runtime: new AgentRuntime({
      provider: {
        complete: async () => ({
          content: JSON.stringify({ evidenceIds: ["ev"] }),
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      },
      tools: [],
      budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
    }),
    browser: new BrowserWorker({
      backend: "fixture",
      openTransport: async () => transport,
      maxChallengeAttempts: 1,
    }),
    answers: new AuthoritativeAnswers({
      facts: {
        full_name: {
          value: "Synthetic Candidate",
          provenance: "owner-confirmed:synthetic",
        },
      },
      evidence: { ev: { id: "ev", text: "Synthetic evidence." } },
    }),
    resumePath,
    heartbeat: async () => {},
    applicationsEnabled: true,
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/tmp/confirmation.png",
  }).execute({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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

  assert.deepEqual(result, {
    status: "blocked_missing_fact",
    reason: "missing authoritative fact: email",
  });
  assert.equal(transport.values.size, 0);
  assert.equal(transport.url.endsWith("/confirmation"), false);
  assert.equal(transport.closed, false);
});

test("fixture Greenhouse blocks whitespace-only required identity facts before opening the browser", async (t) => {
  for (const blankKey of ["full_name", "email"] as const) {
    await t.test(blankKey, async () => {
      const transport = new GreenhouseFixtureTransport();
      let opened = false;
      const browser = new BrowserWorker({
        backend: "fixture",
        openTransport: async () => {
          opened = true;
          return transport;
        },
        maxChallengeAttempts: 1,
      });
      const facts = {
        full_name: {
          value: "Synthetic Candidate",
          provenance: "owner-confirmed:synthetic",
        },
        email: {
          value: "candidate@example.test",
          provenance: "owner-confirmed:synthetic",
        },
      };
      facts[blankKey] = {
        value: " \t\n",
        provenance: "owner-confirmed:synthetic",
      };
      const result = await new GreenhouseFixtureWorkflow({
        runtime: new AgentRuntime({
          provider: {
            complete: async () => ({
              content: JSON.stringify({ evidenceIds: ["ev"] }),
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
            }),
          },
          tools: [],
          budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
        }),
        browser,
        answers: new AuthoritativeAnswers({
          facts,
          evidence: { ev: { id: "ev", text: "Synthetic evidence." } },
        }),
        resumePath: "/does/not/matter.pdf",
        heartbeat: async () => {},
        applicationsEnabled: true,
        resumeHash: "a".repeat(64),
        auditHash: "b".repeat(64),
        screenshotPath: "/tmp/confirmation.png",
      }).execute({
        applicationId: 1,
        attemptId: context.attemptId,
        ...workflowBindings,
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

      assert.deepEqual(result, {
        status: "blocked_missing_fact",
        reason: `missing authoritative fact: ${blankKey}`,
      });
      assert.equal(opened, false);
      assert.equal(transport.clicked, false);
      assert.equal(transport.url, "about:blank");
    });
  }
});

test("fixture Greenhouse retries a supported challenge and continues after success", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-greenhouse-"));
  const resumePath = path.join(root, "synthetic-resume.pdf");
  await writeFile(resumePath, "synthetic resume fixture");
  const transport = new GreenhouseFixtureTransport();
  transport.applicationText += " CAPTCHA";
  transport.challengeSolved = false;
  transport.solveChallenge = async () => {
    transport.challengeAttempts += 1;
    return transport.challengeAttempts === 2;
  };
  const result = await new GreenhouseFixtureWorkflow({
    runtime: new AgentRuntime({
      provider: {
        complete: async () => ({
          content: JSON.stringify({ evidenceIds: ["ev"] }),
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      },
      tools: [],
      budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
    }),
    browser: new BrowserWorker({
      backend: "fixture",
      openTransport: async () => transport,
      maxChallengeAttempts: 2,
    }),
    answers: new AuthoritativeAnswers({
      facts: {
        full_name: {
          value: "Synthetic Candidate",
          provenance: "owner-confirmed:synthetic",
        },
        email: {
          value: "candidate@example.test",
          provenance: "owner-confirmed:synthetic",
        },
      },
      evidence: { ev: { id: "ev", text: "Synthetic evidence." } },
    }),
    resumePath,
    heartbeat: async () => {},
    applicationsEnabled: true,
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/tmp/confirmation.png",
  }).execute({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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

  assert.equal(result.status, "submission_uncertain");
  assert.equal(transport.challengeAttempts, 2);
});

test("fixture Greenhouse execution is fail-closed unless applications are explicitly enabled", async () => {
  const transport = new GreenhouseFixtureTransport();
  let opened = false;
  const browser = new BrowserWorker({
    backend: "fixture",
    openTransport: async () => {
      opened = true;
      return transport;
    },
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
  const workflow = new GreenhouseFixtureWorkflow({
    runtime,
    browser,
    answers: new AuthoritativeAnswers({ facts: {}, evidence: {} }),
    resumePath: "/does/not/matter.pdf",
    heartbeat: async () => {},
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/tmp/confirmation.png",
  });

  const result = await workflow.execute({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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

  assert.deepEqual(result, {
    status: "automation_blocked",
    reason: "applications are disabled",
  });
  assert.equal(opened, false);
});

test("fixture Greenhouse blocks target and resume readback mismatches before click", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-greenhouse-"));
  const resumePath = path.join(root, "synthetic-resume.pdf");
  await writeFile(resumePath, "synthetic resume fixture");
  const execute = async (transport: GreenhouseFixtureTransport) => {
    const workflow = new GreenhouseFixtureWorkflow({
      runtime: new AgentRuntime({
        provider: {
          complete: async () => ({
            content: JSON.stringify({ evidenceIds: ["ev"] }),
            toolCalls: [],
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        tools: [],
        budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
      }),
      browser: new BrowserWorker({
        backend: "fixture",
        openTransport: async () => transport,
        maxChallengeAttempts: 1,
      }),
      answers: new AuthoritativeAnswers({
        facts: {
          full_name: {
            value: "Synthetic Candidate",
            provenance: "owner-confirmed:synthetic",
          },
          email: {
            value: "candidate@example.test",
            provenance: "owner-confirmed:synthetic",
          },
        },
        evidence: { ev: { id: "ev", text: "Synthetic evidence." } },
      }),
      resumePath,
      heartbeat: async () => {},
      applicationsEnabled: true,
      resumeHash: "a".repeat(64),
      auditHash: "b".repeat(64),
      screenshotPath: "/tmp/confirmation.png",
    });
    return workflow.execute({
      applicationId: 1,
      attemptId: context.attemptId,
      ...workflowBindings,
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
  };

  const wrongTarget = new GreenhouseFixtureTransport();
  wrongTarget.applicationText = "Other Corp | Other Role | Requisition OTHER-1";
  assert.deepEqual(await execute(wrongTarget), {
    status: "automation_blocked",
    reason: "Greenhouse target identity mismatch",
  });
  assert.equal(wrongTarget.url.endsWith("/confirmation"), false);

  const wrongUpload = new GreenhouseFixtureTransport();
  wrongUpload.uploadedValue = "/tmp/wrong-resume.pdf";
  assert.deepEqual(await execute(wrongUpload), {
    status: "automation_blocked",
    reason: "uploaded resume identity mismatch",
  });
  assert.equal(wrongUpload.url.endsWith("/confirmation"), false);

  const reactiveMutation = new GreenhouseFixtureTransport();
  reactiveMutation.mutateAfterUpload = {
    selector: "#name",
    value: "Mutated Candidate",
  };
  assert.deepEqual(await execute(reactiveMutation), {
    status: "automation_blocked",
    reason: "populated field identity mismatch for #name",
  });
  assert.equal(reactiveMutation.clicked, false);
});

test("fixture Greenhouse blocks exhausted CAPTCHA before click", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-greenhouse-"));
  const resumePath = path.join(root, "synthetic-resume.pdf");
  await writeFile(resumePath, "synthetic resume fixture");
  const transport = new GreenhouseFixtureTransport();
  transport.applicationText += " CAPTCHA";
  transport.challengeSolved = false;
  const result = await new GreenhouseFixtureWorkflow({
    runtime: new AgentRuntime({
      provider: {
        complete: async () => ({
          content: "{}",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      },
      tools: [],
      budget: { maxTurns: 1, maxToolCalls: 0, maxTokens: 10 },
    }),
    browser: new BrowserWorker({
      backend: "fixture",
      openTransport: async () => transport,
      maxChallengeAttempts: 2,
    }),
    answers: new AuthoritativeAnswers({
      facts: {
        full_name: {
          value: "Synthetic Candidate",
          provenance: "owner-confirmed:synthetic",
        },
        email: {
          value: "candidate@example.test",
          provenance: "owner-confirmed:synthetic",
        },
      },
      evidence: {},
    }),
    resumePath,
    heartbeat: async () => {},
    applicationsEnabled: true,
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/tmp/confirmation.png",
  }).execute({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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
  assert.deepEqual(result, {
    status: "automation_blocked",
    reason: "captcha challenge exhausted after 2 attempts",
  });
  assert.equal(transport.challengeAttempts, 2);
  assert.equal(transport.url.endsWith("/confirmation"), false);
});

test("direct and iframe Greenhouse fixtures drive the same production workflow composition", () => {
  const workflows = (["direct", "embedded"] as const).map((applicationSurface) =>
    new GreenhouseFixtureWorkflow({
      runtime: {} as AgentRuntime,
      browser: {} as BrowserWorker,
      answers: new AuthoritativeAnswers({ facts: {}, evidence: {} }),
      resumePath: "/synthetic/resume.pdf",
      heartbeat: async () => {},
      applicationsEnabled: true,
      applicationSurface,
      resumeHash: "a".repeat(64),
      auditHash: "b".repeat(64),
      screenshotPath: "/synthetic/confirmation.png",
    }),
  );
  assert.ok(workflows.every(
    (workflow) => workflow.productionWorkflow instanceof ProductionApplicationWorkflow,
  ));
  assert.equal(
    workflows[0]?.productionWorkflow.constructor,
    workflows[1]?.productionWorkflow.constructor,
  );
});

test("fixture Greenhouse reconciliation uses the engine and stays uncertain when unsupported", async () => {
  let opened = false;
  let closed = false;
  const workflow = new GreenhouseFixtureWorkflow({
    runtime: {} as AgentRuntime,
    browser: {
      openAttempt: async () => {
        opened = true;
      },
      close: async () => {
        closed = true;
      },
    } as BrowserWorker,
    answers: new AuthoritativeAnswers({ facts: {}, evidence: {} }),
    resumePath: "/synthetic/resume.pdf",
    heartbeat: async () => {},
    applicationsEnabled: true,
    resumeHash: "a".repeat(64),
    auditHash: "b".repeat(64),
    screenshotPath: "/synthetic/confirmation.png",
  });
  assert.deepEqual(await workflow.reconcile({
    applicationId: 1,
    attemptId: context.attemptId,
    ...workflowBindings,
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
  }), {
    status: "unresolved",
    reason: "authoritative Greenhouse reconciliation is not implemented",
  });
  assert.equal(opened, true);
  assert.equal(closed, true);
});
