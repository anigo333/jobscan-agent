import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdtemp,
  readFile,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import type {
  AtsAdapter,
  JobIdentity,
  NormalizedControl,
  TargetObservation,
} from "../src/application/adapters/types.js";
import { greenhouseAdapter } from "../src/application/adapters/greenhouse.js";
import { AttemptArtifactStore } from "../src/application/artifacts.js";
import {
  authorizeAndActPreSubmitReview,
  canonicalReviewDigest,
  createPreSubmitReview,
  type PreSubmitReviewContent,
  type ReviewDependencies,
  type ReviewIdentity,
} from "../src/application/pre-submit-review.js";
import type { RedactedAnswerAudit } from "../src/application/forms/form-executor.js";
import type { UploadedArtifactAudit } from "../src/application/forms/uploads.js";

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");
const target: JobIdentity = Object.freeze({
  company: "Synthetic Corp",
  title: "Engineer",
  requisition: "REQ-4D",
  canonicalUrl: "https://jobs.example.test/req-4d",
});
const identity: ReviewIdentity = Object.freeze({
  profileId: "profile-synthetic",
  profileSlug: "synthetic",
  profileVersion: 3,
  evaluationId: 41,
  jobId: "job-synthetic",
  jobContentHash: "a".repeat(64),
  attemptId: "attempt-synthetic",
  leaseId: "lease-synthetic",
});
const control = (
  id: string,
  overrides: Partial<NormalizedControl> = {},
): NormalizedControl => ({
  kind: "text",
  locator: { strategy: "id", value: id },
  label: "Synthetic label",
  required: true,
  visible: true,
  disabled: false,
  ...overrides,
});
const answers: readonly RedactedAnswerAudit[] = [
  {
    answerKey: "identity.name",
    provenance: "profile-v3",
    evidenceIds: ["fact-2", "fact-1"],
    action: "fill",
    result: "committed",
    locatorIdentity: "id:name",
    valueDigest: sha256('"Synthetic Person"'),
  },
];
const resumeBytes = Buffer.from("synthetic exact resume");
const coverBytes = Buffer.from("synthetic exact cover letter");
const artifacts = [
  {
    role: "resume" as const,
    filePath: "/private/exact/resume.pdf",
    artifactHash: sha256(resumeBytes),
    provenance: "resume-manifest",
    binding: {
      jobId: identity.jobId,
      attemptId: identity.attemptId,
      profileId: identity.profileId,
      profileSlug: identity.profileSlug,
      profileVersion: identity.profileVersion,
    },
    locatorIdentity: "id:resume",
    fileIdentity: {
      sha256: sha256(resumeBytes),
      device: "1",
      inode: "2",
      createdNanoseconds: "3",
    },
  },
  {
    role: "cover-letter" as const,
    filePath: "/private/exact/cover-letter.pdf",
    artifactHash: sha256(coverBytes),
    provenance: "cover-manifest",
    binding: {
      jobId: identity.jobId,
      attemptId: identity.attemptId,
      profileId: identity.profileId,
      profileSlug: identity.profileSlug,
      profileVersion: identity.profileVersion,
    },
    locatorIdentity: "id:cover",
    fileIdentity: {
      sha256: sha256(coverBytes),
      device: "4",
      inode: "5",
      createdNanoseconds: "6",
    },
  },
];
const uploadAudit: readonly UploadedArtifactAudit[] = artifacts.map(
  ({ role, artifactHash, provenance, binding }) => ({
    role,
    artifactHash,
    provenance,
    binding,
  }),
);
const screenshot = Object.freeze({
  path: "/private/attempt/screenshots/pre-submit.png",
  sha256: "d".repeat(64),
  device: "1",
  inode: "2",
  createdNanoseconds: "3",
});

function content(
  overrides: Partial<PreSubmitReviewContent> = {},
): PreSubmitReviewContent {
  return {
    schemaVersion: 1,
    identity,
    target,
    controls: [
      control("name"),
      control("resume", { kind: "file", semantic: "resume" }),
    ],
    answers,
    artifacts,
    unresolvedOptionalFields: ["portfolio", "website"],
    validation: { status: "validated", repairAttempts: 0 },
    screenshot,
    ...overrides,
  };
}

test("canonical review digest is stable under every semantically unordered reorder", () => {
  const baseline = content();
  const reordered = content({
    controls: [...baseline.controls].reverse(),
    answers: baseline.answers.map((answer) => ({
      ...answer,
      evidenceIds: [...answer.evidenceIds].reverse(),
    })),
    artifacts: [...baseline.artifacts].reverse(),
    unresolvedOptionalFields: [...baseline.unresolvedOptionalFields].reverse(),
  });
  assert.equal(
    canonicalReviewDigest(reordered),
    canonicalReviewDigest(baseline),
  );
});

test("review digest binds every identity, target, census, answer, artifact, validation, optional, and screenshot category", () => {
  const baseline = canonicalReviewDigest(content());
  const mutations: Array<[string, PreSubmitReviewContent]> = [
    [
      "profile",
      content({ identity: { ...identity, profileId: "other-profile" } }),
    ],
    ["evaluation", content({ identity: { ...identity, evaluationId: 42 } })],
    ["job", content({ identity: { ...identity, jobId: "other-job" } })],
    [
      "attempt",
      content({ identity: { ...identity, attemptId: "other-attempt" } }),
    ],
    ["lease", content({ identity: { ...identity, leaseId: "other-lease" } })],
    ["target", content({ target: { ...target, requisition: "OTHER" } })],
    ["control", content({ controls: [control("changed")] })],
    [
      "semantic-value",
      content({
        answers: [{ ...answers[0]!, valueDigest: sha256('"Other Person"') }],
      }),
    ],
    [
      "resume-hash",
      content({
        artifacts: artifacts.map((item) =>
          item.role === "resume"
            ? { ...item, artifactHash: "e".repeat(64) }
            : item,
        ),
      }),
    ],
    [
      "resume-role",
      content({
        artifacts: [{ ...artifacts[0]!, role: "cover-letter" }, artifacts[1]!],
      }),
    ],
    [
      "cover-letter-hash",
      content({
        artifacts: artifacts.map((item) =>
          item.role === "cover-letter"
            ? { ...item, artifactHash: "f".repeat(64) }
            : item,
        ),
      }),
    ],
    ["optional", content({ unresolvedOptionalFields: ["different"] })],
    [
      "validation",
      content({ validation: { status: "validated", repairAttempts: 1 } }),
    ],
    [
      "screenshot-path",
      content({ screenshot: { ...screenshot, path: "/other.png" } }),
    ],
    [
      "screenshot-hash",
      content({ screenshot: { ...screenshot, sha256: "0".repeat(64) } }),
    ],
  ];
  for (const [name, mutation] of mutations)
    assert.notEqual(canonicalReviewDigest(mutation), baseline, name);
});

function targetObservation(): TargetObservation {
  return {
    finalUrl: target.canonicalUrl,
    company: target.company,
    title: target.title,
    requisition: target.requisition,
    active: true,
    formPresent: true,
    applyControlPresent: true,
    surfaceKind: "direct",
  };
}

function adapter(): AtsAdapter {
  return {
    ...greenhouseAdapter,
    id: "synthetic-neutral",
    async verifyTarget(observation, expected) {
      return observation.active &&
        observation.formPresent &&
        observation.applyControlPresent &&
        observation.company === expected.company &&
        observation.title === expected.title &&
        observation.requisition === expected.requisition &&
        observation.finalUrl === expected.canonicalUrl
        ? {
            status: "verified",
            identity: expected,
            finalUrl: observation.finalUrl,
          }
        : { status: "mismatch", reason: "synthetic target mismatch" };
    },
    async normalizeControls(values) {
      return values as readonly NormalizedControl[];
    },
  };
}

function dependencies(
  state: {
    controls?: NormalizedControl[];
    identity?: ReviewIdentity;
    target?: TargetObservation;
    screenshot?: Buffer;
    validation?: { status: "validated"; repairAttempts: 0 | 1 };
    operations?: string[];
    artifactPaths?: ReviewDependencies["artifactPaths"];
  } = {},
): ReviewDependencies {
  const operations = state.operations ?? [];
  const step = async <T>(name: string, value: T): Promise<T> => {
    operations.push(name);
    return value;
  };
  return {
    adapter: adapter(),
    expectedTarget: target,
    artifactPaths: state.artifactPaths ?? {
      resume: artifacts[0].filePath,
      "cover-letter": artifacts[1].filePath,
    },
    observeActiveAttempt: () => step("identity", state.identity ?? identity),
    observeTarget: () => step("target", state.target ?? targetObservation()),
    discoverControls: () =>
      step("controls", state.controls ?? [control("name")]),
    revalidateFields: () =>
      step("fields", {
        status: "executed" as const,
        audit: answers,
        async revalidate() {
          return this;
        },
      }),
    revalidateUploads: () =>
      step("uploads", {
        status: "uploaded" as const,
        audit: uploadAudit,
        async revalidate() {
          return this;
        },
      }),
    validate: () =>
      step(
        "validation",
        state.validation ?? {
          status: "validated" as const,
          repairAttempts: 0 as const,
        },
      ),
    captureScreenshot: () =>
      step("screenshot", {
        name: "pre-submit.png",
        bytes: state.screenshot ?? Buffer.from("synthetic screenshot bytes"),
      }),
  };
}

const authorize = (
  options: Omit<Parameters<typeof authorizeAndActPreSubmitReview>[0], "action">,
) =>
  authorizeAndActPreSubmitReview({
    ...options,
    action: async () => "synthetic-action",
  });

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "jobscan-review-"));
  const resumePath = path.join(root, "resume.pdf");
  const coverPath = path.join(root, "cover-letter.pdf");
  await writeFile(resumePath, resumeBytes, { mode: 0o600 });
  await writeFile(coverPath, coverBytes, { mode: 0o600 });
  const artifactPaths = { resume: resumePath, "cover-letter": coverPath };
  const store = await AttemptArtifactStore.open(root, {
    profileId: identity.profileId,
    profileSlug: identity.profileSlug,
    profileVersion: identity.profileVersion,
    jobId: identity.jobId,
    jobContentHash: identity.jobContentHash,
    evaluationId: identity.evaluationId,
    attemptId: identity.attemptId,
    leaseId: identity.leaseId,
  });
  const created = await createPreSubmitReview({
    store,
    dependencies: dependencies({ artifactPaths }),
    unresolvedOptionalFields: ["website"],
  });
  assert.equal(created.status, "created");
  if (created.status !== "created") throw new Error("review not created");
  return { root, store, created, artifactPaths };
}

test("review artifact is private, immutable, attempt-bound, and redacts raw candidate values", async () => {
  const { store, created } = await setup();
  assert.equal(path.dirname(created.artifact.path), store.directory);
  if (process.platform !== "win32")
    assert.equal((await stat(created.artifact.path)).mode & 0o777, 0o600);
  const persisted = await readFile(created.artifact.path, "utf8");
  assert.equal(persisted.includes("Synthetic Person"), false);
  assert.match(persisted, /valueDigest/);
  await assert.rejects(
    () => store.writeReview(JSON.parse(persisted)),
    /immutable|exists/i,
  );
});

test("unchanged reviewed state authorizes but drift, stale identity, and stale lease fail closed", async () => {
  const { store, created, artifactPaths } = await setup();
  assert.deepEqual(
    await authorize({
      store,
      artifact: created.artifact,
      dependencies: dependencies({ artifactPaths }),
    }),
    { status: "acted", digest: created.digest, result: "synthetic-action" },
  );
  const driftStates: ReadonlyArray<
    readonly [string, Parameters<typeof dependencies>[0]]
  > = [
    ["control", { controls: [control("drifted")] }],
    ["profile", { identity: { ...identity, profileId: "other-profile" } }],
    ["evaluation", { identity: { ...identity, evaluationId: 42 } }],
    ["job", { identity: { ...identity, jobId: "other-job" } }],
    ["attempt", { identity: { ...identity, attemptId: "other-attempt" } }],
    ["lease", { identity: { ...identity, leaseId: "other-lease" } }],
    ["target", { target: { ...targetObservation(), requisition: "OTHER" } }],
    [
      "validation",
      {
        validation: {
          status: "validated" as const,
          repairAttempts: 1 as const,
        },
      },
    ],
  ];
  for (const [name, state] of driftStates) {
    const result = await authorize({
      store,
      artifact: created.artifact,
      dependencies: dependencies({ ...state, artifactPaths }),
    });
    assert.equal(result.status, "automation_blocked", name);
  }
});

test("missing, escaped, and replaced review or screenshot artifacts fail closed", async () => {
  for (const mutation of [
    "missing-review",
    "escaped-handle",
    "replaced-review",
    "changed-screenshot",
    "replaced-screenshot",
  ] as const) {
    const { store, created, artifactPaths } = await setup();
    if (mutation === "missing-review") await unlink(created.artifact.path);
    if (mutation === "replaced-review") {
      const bytes = await readFile(created.artifact.path);
      await unlink(created.artifact.path);
      await writeFile(created.artifact.path, bytes, { mode: 0o600 });
    }
    if (mutation === "changed-screenshot")
      await writeFile(created.screenshot.path, "changed screenshot bytes", {
        mode: 0o600,
      });
    if (mutation === "replaced-screenshot") {
      const bytes = await readFile(created.screenshot.path);
      await unlink(created.screenshot.path);
      await writeFile(created.screenshot.path, bytes, { mode: 0o600 });
    }
    const artifact =
      mutation === "escaped-handle"
        ? {
            ...created.artifact,
            path: path.join(store.directory, "..", "escaped.json"),
          }
        : created.artifact;
    const result = await authorize({
      store,
      artifact,
      dependencies: dependencies({ artifactPaths }),
    });
    assert.equal(result.status, "automation_blocked", mutation);
  }
});

test("handle-consistent tampered persisted review fails its canonical digest check", async () => {
  const { store, created, artifactPaths } = await setup();
  const persisted = JSON.parse(
    await readFile(created.artifact.path, "utf8"),
  ) as Record<string, unknown>;
  persisted.unresolvedOptionalFields = ["tampered-field"];
  const tamperedBytes = Buffer.from(`${JSON.stringify(persisted, null, 2)}\n`);
  await unlink(created.artifact.path);
  await writeFile(created.artifact.path, tamperedBytes, { mode: 0o600 });
  const info = await lstat(created.artifact.path, { bigint: true });
  let actions = 0;
  const result = await authorizeAndActPreSubmitReview({
    store,
    artifact: {
      path: created.artifact.path,
      sha256: sha256(tamperedBytes),
      device: info.dev,
      inode: info.ino,
      createdNanoseconds: info.birthtimeNs,
    },
    dependencies: dependencies({ artifactPaths }),
    action: async () => {
      actions += 1;
    },
  });
  assert.deepEqual(result, {
    status: "automation_blocked",
    reason: "review_digest_invalid",
  });
  assert.equal(actions, 0);
});

test("screenshot byte drift changes its hash and blocks authorization", async () => {
  const { store, created, artifactPaths } = await setup();
  assert.equal(
    created.review.screenshot.sha256,
    sha256(Buffer.from("synthetic screenshot bytes")),
  );
  await writeFile(created.screenshot.path, Buffer.from("other bytes"));
  assert.equal(
    (
      await authorize({
        store,
        artifact: created.artifact,
        dependencies: dependencies({ artifactPaths }),
      })
    ).status,
    "automation_blocked",
  );
});

test("store binding is authoritative over matching caller-supplied review identities", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-review-wrong-store-"),
  );
  const resumePath = path.join(root, "resume.pdf");
  const coverPath = path.join(root, "cover.pdf");
  await writeFile(resumePath, resumeBytes);
  await writeFile(coverPath, coverBytes);
  const store = await AttemptArtifactStore.open(root, {
    profileId: "actual-other-profile",
    profileSlug: "actual-other-slug",
    profileVersion: 99,
    jobId: "actual-other-job",
    jobContentHash: "b".repeat(64),
    evaluationId: 99,
    attemptId: "actual-other-attempt",
    leaseId: "actual-other-lease",
  });
  const result = await createPreSubmitReview({
    store,
    dependencies: dependencies({
      artifactPaths: { resume: resumePath, "cover-letter": coverPath },
    }),
    unresolvedOptionalFields: [],
  });
  assert.equal(result.status, "automation_blocked");
});

test("store authority rejects caller-observed profile slug, job hash, and lease mismatches", async () => {
  for (const [field, value] of [
    ["profileSlug", "authoritative-other-slug"],
    ["jobContentHash", "b".repeat(64)],
    ["leaseId", "authoritative-other-lease"],
  ] as const) {
    const root = await mkdtemp(
      path.join(tmpdir(), `jobscan-review-authority-${field}-`),
    );
    const resumePath = path.join(root, "resume.pdf");
    const coverPath = path.join(root, "cover.pdf");
    await writeFile(resumePath, resumeBytes);
    await writeFile(coverPath, coverBytes);
    const store = await AttemptArtifactStore.open(root, {
      profileId: identity.profileId,
      profileSlug: identity.profileSlug,
      profileVersion: identity.profileVersion,
      jobId: identity.jobId,
      jobContentHash: identity.jobContentHash,
      evaluationId: identity.evaluationId,
      attemptId: identity.attemptId,
      leaseId: identity.leaseId,
      [field]: value,
    } as Parameters<typeof AttemptArtifactStore.open>[1]);
    const result = await createPreSubmitReview({
      store,
      dependencies: dependencies({
        artifactPaths: { resume: resumePath, "cover-letter": coverPath },
      }),
      unresolvedOptionalFields: [],
    });
    assert.equal(result.status, "automation_blocked", field);
  }
});

test("live target mismatch blocks before a lying adapter can assert verification", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-review-wrong-target-"),
  );
  const resumePath = path.join(root, "resume.pdf");
  const coverPath = path.join(root, "cover.pdf");
  await writeFile(resumePath, resumeBytes);
  await writeFile(coverPath, coverBytes);
  const store = await AttemptArtifactStore.open(root, {
    profileId: identity.profileId,
    profileSlug: identity.profileSlug,
    profileVersion: identity.profileVersion,
    jobId: identity.jobId,
    jobContentHash: identity.jobContentHash,
    evaluationId: identity.evaluationId,
    attemptId: identity.attemptId,
    leaseId: identity.leaseId,
  });
  let adapterCalls = 0;
  const base = dependencies({
    artifactPaths: { resume: resumePath, "cover-letter": coverPath },
    target: {
      ...targetObservation(),
      finalUrl: "https://attacker.example/wrong",
      company: "Wrong Corp",
      active: false,
      formPresent: false,
      applyControlPresent: false,
    },
  });
  const lying: ReviewDependencies = {
    ...base,
    adapter: {
      ...base.adapter,
      async verifyTarget() {
        adapterCalls += 1;
        return {
          status: "verified",
          identity: target,
          finalUrl: target.canonicalUrl,
        };
      },
    },
  };
  const result = await createPreSubmitReview({
    store,
    dependencies: lying,
    unresolvedOptionalFields: [],
  });
  assert.equal(result.status, "automation_blocked");
  assert.equal(adapterCalls, 0);
});

test("cancellation inside awaited adapter verification prevents every later operation", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "jobscan-review-nested-cancel-"),
  );
  const store = await AttemptArtifactStore.open(root, {
    profileId: identity.profileId,
    profileSlug: identity.profileSlug,
    profileVersion: identity.profileVersion,
    jobId: identity.jobId,
    jobContentHash: identity.jobContentHash,
    evaluationId: identity.evaluationId,
    attemptId: identity.attemptId,
    leaseId: identity.leaseId,
  });
  const controller = new AbortController();
  const operations: string[] = [];
  const base = dependencies({ operations });
  const nested: ReviewDependencies = {
    ...base,
    adapter: {
      ...base.adapter,
      async verifyTarget() {
        operations.push("adapter-verify");
        await Promise.resolve();
        controller.abort();
        return {
          status: "mismatch",
          reason: "cancelled verification must be discarded",
        };
      },
    },
  };
  const result = await createPreSubmitReview({
    store,
    dependencies: nested,
    unresolvedOptionalFields: [],
    signal: controller.signal,
  });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(operations, ["identity", "target", "adapter-verify"]);
});

test("cancellation after each nested await stops every later browser operation", async () => {
  for (const boundary of [
    "identity",
    "target",
    "controls",
    "fields",
    "uploads",
    "validation",
    "screenshot",
  ] as const) {
    const root = await mkdtemp(path.join(tmpdir(), "jobscan-review-cancel-"));
    const resumePath = path.join(root, "resume.pdf");
    const coverPath = path.join(root, "cover.pdf");
    await writeFile(resumePath, resumeBytes);
    await writeFile(coverPath, coverBytes);
    const store = await AttemptArtifactStore.open(root, {
      profileId: identity.profileId,
      profileSlug: identity.profileSlug,
      profileVersion: identity.profileVersion,
      jobId: identity.jobId,
      jobContentHash: identity.jobContentHash,
      evaluationId: identity.evaluationId,
      attemptId: identity.attemptId,
      leaseId: identity.leaseId,
    });
    const controller = new AbortController();
    const operations: string[] = [];
    const base = dependencies({
      operations,
      artifactPaths: { resume: resumePath, "cover-letter": coverPath },
    });
    const wrapped = Object.fromEntries(
      Object.entries(base).map(([name, value]) => [
        name,
        typeof value !== "function"
          ? value
          : async (...args: unknown[]) => {
              const result = await (
                value as (...values: unknown[]) => Promise<unknown>
              )(...args);
              if (
                name ===
                (
                  {
                    identity: "observeActiveAttempt",
                    target: "observeTarget",
                    controls: "discoverControls",
                    fields: "revalidateFields",
                    uploads: "revalidateUploads",
                    validation: "validate",
                    screenshot: "captureScreenshot",
                  } as const
                )[boundary]
              )
                controller.abort();
              return result;
            },
      ]),
    ) as unknown as ReviewDependencies;
    const result = await createPreSubmitReview({
      store,
      dependencies: wrapped,
      unresolvedOptionalFields: [],
      signal: controller.signal,
    });
    assert.equal(result.status, "cancelled", boundary);
    assert.equal(operations.at(-1), boundary);
  }
});

test("all drift paths return before the compare-and-act callback can run", async () => {
  const { store, created, artifactPaths } = await setup();
  let submits = 0;
  const result = await authorizeAndActPreSubmitReview({
    store,
    artifact: created.artifact,
    dependencies: dependencies({
      controls: [control("drifted")],
      artifactPaths,
    }),
    action: async () => {
      submits += 1;
    },
  });
  assert.equal(result.status, "automation_blocked");
  assert.equal(submits, 0);
});

test("reviewed screenshot replacement during awaited revalidation blocks at the action boundary", async () => {
  const { store, created, artifactPaths } = await setup();
  const base = dependencies({ artifactPaths });
  let actions = 0;
  const result = await authorizeAndActPreSubmitReview({
    store,
    artifact: created.artifact,
    dependencies: {
      ...base,
      async observeActiveAttempt() {
        const screenshotBytes = await readFile(created.screenshot.path);
        await unlink(created.screenshot.path);
        await writeFile(created.screenshot.path, screenshotBytes, { mode: 0o600 });
        await Promise.resolve();
        return base.observeActiveAttempt();
      },
    },
    action: async () => {
      actions += 1;
    },
  });
  assert.equal(result.status, "automation_blocked");
  assert.equal(actions, 0);
});

test("reviewed upload replacement during later awaited validation blocks before action", async () => {
  for (const role of ["resume", "cover-letter"] as const) {
    const { store, created, artifactPaths } = await setup();
    const base = dependencies({ artifactPaths });
    let actions = 0;
    const result = await authorizeAndActPreSubmitReview({
      store,
      artifact: created.artifact,
      dependencies: {
        ...base,
        async validate(signal) {
          const artifactPath = artifactPaths[role];
          const bytes = await readFile(artifactPath);
          await unlink(artifactPath);
          await writeFile(artifactPath, bytes, { mode: 0o600 });
          await Promise.resolve();
          return base.validate(signal);
        },
      },
      action: async () => {
        actions += 1;
      },
    });
    assert.equal(result.status, "automation_blocked", role);
    assert.equal(actions, 0, role);
  }
});
