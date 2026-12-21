import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { AttemptArtifactStore } from "../src/application/artifacts.js";
import { writeBrowserScreenshot } from "../src/browser/artifacts.js";

const binding = Object.freeze({
  profileId: "profile-synthetic",
  profileSlug: "synthetic",
  profileVersion: 3,
  jobId: "job-synthetic",
  jobContentHash: "a".repeat(64),
  evaluationId: 41,
  attemptId: "attempt-synthetic",
  leaseId: "lease-synthetic",
});

async function home() {
  return mkdtemp(path.join(tmpdir(), "jobscan-attempt-artifacts-"));
}

test("attempt artifact store binds private immutable evidence beneath JOBSCAN_HOME", async () => {
  const root = await home();
  const store = await AttemptArtifactStore.open(root, binding);
  const expectedDirectory = path.join(
    root,
    "applications",
    binding.jobId,
    binding.attemptId,
  );
  assert.equal(store.directory, expectedDirectory);

  const written = [
    await store.writeJson("job.json", {
      canonicalUrl: "https://jobs.example.test/role",
    }),
    await store.writeJson("evaluation.json", { eligible: true }),
    await store.writeJson("answers.json", {
      answerKeys: ["work_authorization"],
    }),
    await store.writeAudit([
      {
        action: "filled",
        locatorId: "id:full-name",
        value: "private field value",
        credential: "private-token-value",
        verificationCode: "654321",
        cookie: "session=private",
        path: "/private/resume.pdf",
        contents: "private file contents",
      },
    ]),
    await store.writeJson("receipt.json", {
      status: "synthetic-future-receipt",
    }),
    await writeBrowserScreenshot(store, {
      name: "before-submit.png",
      bytes: Buffer.from("synthetic screenshot"),
    }),
  ];

  for (const artifact of written) {
    assert.equal(
      path.relative(expectedDirectory, artifact).startsWith(".."),
      false,
    );
    if (process.platform !== "win32")
      assert.equal((await stat(artifact)).mode & 0o777, 0o600);
  }
  if (process.platform !== "win32") {
    assert.equal((await stat(expectedDirectory)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(path.join(expectedDirectory, "screenshots"))).mode & 0o777,
      0o700,
    );
  }

  for (const name of [
    "job.json",
    "evaluation.json",
    "answers.json",
    "audit.json",
    "receipt.json",
  ]) {
    const parsed = JSON.parse(
      await readFile(path.join(expectedDirectory, name), "utf8"),
    );
    assert.deepEqual(parsed.binding, binding);
  }
  const audit = await readFile(
    path.join(expectedDirectory, "audit.json"),
    "utf8",
  );
  for (const privateValue of [
    "private field value",
    "private-token-value",
    "654321",
    "session=private",
    "/private/resume.pdf",
    "private file contents",
  ])
    assert.equal(audit.includes(privateValue), false);
  assert.match(audit, /\[REDACTED\]/);

  await assert.rejects(
    () =>
      store.writeJson("job.json", {
        canonicalUrl: "https://other.example.test",
      }),
    /immutable|exists/i,
  );
});

test("attempt artifact store rejects traversal and symlink escape", async () => {
  const root = await home();
  await assert.rejects(
    () => AttemptArtifactStore.open(root, { ...binding, jobId: "../escape" }),
    /invalid job id/i,
  );
  await assert.rejects(
    () =>
      AttemptArtifactStore.open(root, { ...binding, attemptId: "../escape" }),
    /invalid attempt id/i,
  );

  if (process.platform !== "win32") {
    const applications = path.join(root, "applications");
    const outside = await home();
    await mkdir(applications, { recursive: true });
    await symlink(outside, path.join(applications, binding.jobId), "dir");
    await assert.rejects(
      () => AttemptArtifactStore.open(root, binding),
      /symlink|escape/i,
    );
  }
});

test("attempt artifact store rejects cross-attempt reuse of an existing private directory", async () => {
  const root = await home();
  const first = await AttemptArtifactStore.open(root, binding);
  await first.writeJson("job.json", { synthetic: true });

  await assert.rejects(
    () =>
      AttemptArtifactStore.open(root, {
        ...binding,
        profileVersion: binding.profileVersion + 1,
        leaseId: "different-lease",
      }),
    /attempt artifact binding mismatch/i,
  );
});
