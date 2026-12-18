import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import type {
  AtsAdapter,
  JobIdentity,
  NormalizedControl,
  TargetObservation,
} from "./adapters/types.js";
import type { AttemptArtifactStore } from "./artifacts.js";
import type {
  FormExecutionResult,
  RedactedAnswerAudit,
} from "./forms/form-executor.js";
import type { UploadedArtifactAudit, UploadResult } from "./forms/uploads.js";
import type { ValidationResult } from "./forms/validation.js";
import type { ScreenshotCapture } from "../browser/transport-protocol.js";

const sha256 = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");

export type ReviewIdentity = Readonly<{
  profileId: string;
  profileSlug: string;
  profileVersion: number;
  evaluationId: number;
  jobId: string;
  jobContentHash: string;
  attemptId: string;
  leaseId: string;
}>;

export type ReviewFileHandle = Readonly<{
  path: string;
  sha256: string;
  device: bigint;
  inode: bigint;
  createdNanoseconds: bigint;
}>;

export type PreSubmitReviewContent = Readonly<{
  schemaVersion: 1;
  identity: ReviewIdentity;
  target: JobIdentity;
  controls: readonly NormalizedControl[];
  answers: readonly RedactedAnswerAudit[];
  artifacts: readonly ReviewArtifact[];
  unresolvedOptionalFields: readonly string[];
  validation: Extract<ValidationResult, { status: "validated" }>;
  screenshot: Readonly<{
    path: string;
    sha256: string;
    device: string;
    inode: string;
    createdNanoseconds: string;
  }>;
}>;

export type ReviewArtifact = UploadedArtifactAudit &
  Readonly<{
    filePath: string;
    fileIdentity: Readonly<{
      sha256: string;
      device: string;
      inode: string;
      createdNanoseconds: string;
    }>;
  }>;

export type PersistedPreSubmitReview = PreSubmitReviewContent &
  Readonly<{ reviewDigest: string }>;

type ExecutedFields = Extract<FormExecutionResult, { status: "executed" }>;
export type ReviewDependencies = Readonly<{
  adapter: AtsAdapter;
  expectedTarget: JobIdentity;

  artifactPaths: Readonly<
    Partial<Record<UploadedArtifactAudit["role"], string>>
  >;
  observeActiveAttempt(): Promise<ReviewIdentity>;
  observeTarget(): Promise<TargetObservation>;
  discoverControls(): Promise<readonly NormalizedControl[]>;
  revalidateFields(signal?: AbortSignal): Promise<FormExecutionResult>;
  revalidateUploads(signal?: AbortSignal): Promise<UploadResult>;
  validate(signal?: AbortSignal): Promise<ValidationResult>;
  captureScreenshot(): Promise<ScreenshotCapture>;
}>;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sortByCanonical<T>(values: readonly T[]): T[] {
  return [...values].sort((left, right) =>
    stableJson(left).localeCompare(stableJson(right)),
  );
}

function canonicalContent(content: PreSubmitReviewContent): unknown {
  return {
    ...content,
    controls: sortByCanonical(
      content.controls.map((control) => ({
        ...control,
        ...(control.options
          ? { options: sortByCanonical(control.options) }
          : {}),
      })),
    ),
    answers: sortByCanonical(
      content.answers.map((answer) => ({
        ...answer,
        evidenceIds: [...answer.evidenceIds].sort(),
      })),
    ),
    artifacts: sortByCanonical(content.artifacts),
    unresolvedOptionalFields: [...content.unresolvedOptionalFields].sort(),
  };
}

export function canonicalReviewDigest(content: PreSubmitReviewContent): string {
  return sha256(stableJson(canonicalContent(content)));
}

const isCancelled = (signal?: AbortSignal) => signal?.aborted === true;
const same = (left: unknown, right: unknown) =>
  stableJson(left) === stableJson(right);
const blocked = (reason: string) =>
  ({ status: "automation_blocked" as const, reason }) as const;

async function guarded<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  if (isCancelled(signal)) return undefined;
  try {
    const result = await operation();
    return isCancelled(signal) ? undefined : result;
  } catch {
    return undefined;
  }
}

async function fileHandle(
  filePath: string,
): Promise<ReviewFileHandle> {
  return (await inspectFile(filePath)).handle;
}

async function inspectFile(
  filePath: string,
): Promise<Readonly<{ handle: ReviewFileHandle; bytes: Buffer }>> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile())
      throw new Error("review artifact is not a regular file");
    const content = await file.readFile();
    const finalInfo = await file.stat({ bigint: true });
    const pathInfo = await lstat(filePath, { bigint: true });
    if (
      !pathInfo.isFile() ||
      pathInfo.isSymbolicLink() ||
      finalInfo.dev !== info.dev ||
      finalInfo.ino !== info.ino ||
      finalInfo.birthtimeNs !== info.birthtimeNs ||
      pathInfo.dev !== info.dev ||
      pathInfo.ino !== info.ino ||
      pathInfo.birthtimeNs !== info.birthtimeNs
    )
      throw new Error("review artifact identity changed while reading");
    return {
      handle: {
        path: filePath,
        sha256: sha256(content),
        device: info.dev,
        inode: info.ino,
        createdNanoseconds: info.birthtimeNs,
      },
      bytes: content,
    };
  } finally {
    await file.close();
  }
}

async function verifyHandle(
  store: AttemptArtifactStore,
  artifact: ReviewFileHandle,
  expectedName: string,
): Promise<Buffer | undefined> {
  try {
    const expected = path.join(store.directory, expectedName);
    if (
      artifact.path !== expected ||
      (await realpath(artifact.path)) !== expected
    )
      return undefined;
    const current = await inspectFile(artifact.path);
    if (
      current.handle.device !== artifact.device ||
      current.handle.inode !== artifact.inode ||
      current.handle.createdNanoseconds !== artifact.createdNanoseconds ||
      current.handle.sha256 !== artifact.sha256
    )
      return undefined;
    return current.bytes;
  } catch {
    return undefined;
  }
}

function artifactHandle(artifact: ReviewArtifact): ReviewFileHandle {
  return {
    path: artifact.filePath,
    sha256: artifact.fileIdentity.sha256,
    device: BigInt(artifact.fileIdentity.device),
    inode: BigInt(artifact.fileIdentity.inode),
    createdNanoseconds: BigInt(artifact.fileIdentity.createdNanoseconds),
  };
}

async function verifyArtifactHandle(
  artifact: ReviewArtifact,
): Promise<Buffer | undefined> {
  try {
    const handle = artifactHandle(artifact);
    if ((await realpath(handle.path)) !== handle.path) return undefined;
    const current = await inspectFile(handle.path);
    if (
      current.handle.device !== handle.device ||
      current.handle.inode !== handle.inode ||
      current.handle.createdNanoseconds !== handle.createdNanoseconds ||
      current.handle.sha256 !== handle.sha256
    )
      return undefined;
    return current.bytes;
  } catch {
    return undefined;
  }
}

type Observed = Readonly<{
  identity: ReviewIdentity;
  target: JobIdentity;
  controls: readonly NormalizedControl[];
  fields: ExecutedFields;
  artifacts: readonly ReviewArtifact[];
  validation: Extract<ValidationResult, { status: "validated" }>;
  screenshot: ScreenshotCapture;
}>;

function identityMatchesStore(
  identity: ReviewIdentity,
  store: AttemptArtifactStore,
): boolean {
  return (
    identity.profileId === store.binding.profileId &&
    identity.profileSlug === store.binding.profileSlug &&
    identity.profileVersion === store.binding.profileVersion &&
    identity.evaluationId === store.binding.evaluationId &&
    identity.jobId === store.binding.jobId &&
    identity.jobContentHash === store.binding.jobContentHash &&
    identity.attemptId === store.binding.attemptId &&
    identity.leaseId === store.binding.leaseId
  );
}

function liveTargetMatches(
  observation: TargetObservation,
  expected: JobIdentity,
): boolean {
  return (
    observation.active &&
    observation.formPresent &&
    observation.applyControlPresent &&
    observation.finalUrl === expected.canonicalUrl &&
    observation.company === expected.company &&
    observation.title === expected.title &&
    observation.requisition === expected.requisition
  );
}

async function observe(
  store: AttemptArtifactStore,
  dependencies: ReviewDependencies,
  signal?: AbortSignal,
): Promise<Observed | "cancelled" | "blocked"> {
  const identity = await guarded(signal, dependencies.observeActiveAttempt);
  if (!identity) return isCancelled(signal) ? "cancelled" : "blocked";
  if (!identityMatchesStore(identity, store)) return "blocked";

  const targetObservation = await guarded(signal, dependencies.observeTarget);
  if (!targetObservation) return isCancelled(signal) ? "cancelled" : "blocked";
  if (!liveTargetMatches(targetObservation, dependencies.expectedTarget))
    return "blocked";
  const targetCheck = await guarded(signal, () =>
    dependencies.adapter.verifyTarget(
      targetObservation,
      dependencies.expectedTarget,
    ),
  );
  if (!targetCheck) return isCancelled(signal) ? "cancelled" : "blocked";
  if (targetCheck.status !== "verified") return "blocked";
  if (
    !same(targetCheck.identity, dependencies.expectedTarget) ||
    targetCheck.finalUrl !== targetObservation.finalUrl
  )
    return "blocked";

  const controls = await guarded(signal, dependencies.discoverControls);
  if (!controls) return isCancelled(signal) ? "cancelled" : "blocked";

  const fields = await guarded(signal, () =>
    dependencies.revalidateFields(signal),
  );
  if (!fields) return isCancelled(signal) ? "cancelled" : "blocked";
  if (fields.status === "cancelled") return "cancelled";
  if (fields.status !== "executed") return "blocked";

  const uploads = await guarded(signal, () =>
    dependencies.revalidateUploads(signal),
  );
  if (!uploads) return isCancelled(signal) ? "cancelled" : "blocked";
  if (uploads.status === "cancelled") return "cancelled";
  if (uploads.status !== "uploaded") return "blocked";
  const artifacts: ReviewArtifact[] = [];
  for (const audit of uploads.audit) {
    if (isCancelled(signal)) return "cancelled";
    const filePath = dependencies.artifactPaths[audit.role];
    if (!filePath) return "blocked";
    const handle = await guarded(signal, () => fileHandle(filePath));
    if (!handle) return isCancelled(signal) ? "cancelled" : "blocked";
    if (handle.sha256 !== audit.artifactHash) return "blocked";
    artifacts.push({
      ...audit,
      filePath,
      fileIdentity: {
        sha256: handle.sha256,
        device: handle.device.toString(),
        inode: handle.inode.toString(),
        createdNanoseconds: handle.createdNanoseconds.toString(),
      },
    });
  }

  const validation = await guarded(signal, () => dependencies.validate(signal));
  if (!validation) return isCancelled(signal) ? "cancelled" : "blocked";
  if (validation.status === "cancelled") return "cancelled";
  if (validation.status !== "validated") return "blocked";

  const screenshot = await guarded(signal, dependencies.captureScreenshot);
  if (!screenshot) return isCancelled(signal) ? "cancelled" : "blocked";
  return {
    identity,
    target: dependencies.expectedTarget,
    controls,
    fields,
    artifacts,
    validation,
    screenshot,
  };
}

export async function createPreSubmitReview(
  options: Readonly<{
    store: AttemptArtifactStore;
    dependencies: ReviewDependencies;
    unresolvedOptionalFields: readonly string[];
    signal?: AbortSignal;
  }>,
) {
  const observed = await observe(
    options.store,
    options.dependencies,
    options.signal,
  );
  if (observed === "cancelled") return { status: "cancelled" as const };
  if (observed === "blocked") return blocked("review_observation_failed");

  const screenshotPath = await guarded(options.signal, () =>
    options.store.writeScreenshot(
      observed.screenshot.name,
      observed.screenshot.bytes,
    ),
  );
  if (!screenshotPath)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("screenshot_write_failed");
  const screenshotHandle = await guarded(options.signal, () =>
    fileHandle(screenshotPath),
  );
  if (!screenshotHandle)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("screenshot_hash_failed");

  const review: PreSubmitReviewContent = {
    schemaVersion: 1,
    identity: observed.identity,
    target: observed.target,
    controls: observed.controls,
    answers: observed.fields.audit,
    artifacts: observed.artifacts,
    unresolvedOptionalFields: options.unresolvedOptionalFields,
    validation: observed.validation,
    screenshot: {
      path: screenshotPath,
      sha256: screenshotHandle.sha256,
      device: screenshotHandle.device.toString(),
      inode: screenshotHandle.inode.toString(),
      createdNanoseconds: screenshotHandle.createdNanoseconds.toString(),
    },
  };
  const digest = canonicalReviewDigest(review);
  const persisted: PersistedPreSubmitReview = {
    ...review,
    reviewDigest: digest,
  };
  const artifactPath = await guarded(options.signal, () =>
    options.store.writeReview(persisted),
  );
  if (!artifactPath)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("review_write_failed");
  const artifact = await guarded(options.signal, () =>
    fileHandle(artifactPath),
  );
  if (!artifact)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("review_hash_failed");
  return {
    status: "created" as const,
    review,
    digest,
    artifact,
    screenshot: screenshotHandle,
  };
}

export async function authorizeAndActPreSubmitReview<T>(
  options: Readonly<{
    store: AttemptArtifactStore;
    artifact: ReviewFileHandle;
    dependencies: ReviewDependencies;
    action(): Promise<T>;
    signal?: AbortSignal;
  }>,
) {
  if (isCancelled(options.signal)) return { status: "cancelled" as const };
  const bytes = await guarded(options.signal, () =>
    verifyHandle(options.store, options.artifact, "pre-submit-review.json"),
  );
  if (!bytes)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("review_artifact_invalid");

  let persisted: PersistedPreSubmitReview;
  try {
    persisted = JSON.parse(bytes.toString("utf8")) as PersistedPreSubmitReview;
  } catch {
    return blocked("review_artifact_invalid");
  }
  const { reviewDigest, ...review } = persisted;
  if (canonicalReviewDigest(review) !== reviewDigest)
    return blocked("review_digest_invalid");

  const screenshotHandle: ReviewFileHandle = {
    path: review.screenshot.path,
    sha256: review.screenshot.sha256,
    device: BigInt(review.screenshot.device),
    inode: BigInt(review.screenshot.inode),
    createdNanoseconds: BigInt(review.screenshot.createdNanoseconds),
  };
  const screenshotName = path.join(
    "screenshots",
    path.basename(review.screenshot.path),
  );
  const screenshotBytes = await guarded(options.signal, () =>
    verifyHandle(
      options.store,
      screenshotHandle,
      screenshotName,
    ),
  );
  if (!screenshotBytes)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("screenshot_artifact_invalid");

  const observed = await observe(
    options.store,
    options.dependencies,
    options.signal,
  );
  if (observed === "cancelled") return { status: "cancelled" as const };
  if (observed === "blocked") return blocked("revalidation_failed");

  const current: PreSubmitReviewContent = {
    schemaVersion: 1,
    identity: observed.identity,
    target: observed.target,
    controls: observed.controls,
    answers: observed.fields.audit,
    artifacts: observed.artifacts,
    unresolvedOptionalFields: review.unresolvedOptionalFields,
    validation: observed.validation,
    screenshot: {
      path: review.screenshot.path,
      sha256: sha256(observed.screenshot.bytes),
      device: review.screenshot.device,
      inode: review.screenshot.inode,
      createdNanoseconds: review.screenshot.createdNanoseconds,
    },
  };
  const digest = canonicalReviewDigest(current);
  if (digest !== reviewDigest) return blocked("review_drift");
  const actionBoundaryArtifacts = await guarded(options.signal, () =>
    Promise.all([
      verifyHandle(
        options.store,
        options.artifact,
        "pre-submit-review.json",
      ),
      verifyHandle(options.store, screenshotHandle, screenshotName),
      ...review.artifacts.map(verifyArtifactHandle),
    ]),
  );
  if (!actionBoundaryArtifacts || actionBoundaryArtifacts.some((item) => !item))
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("review_artifact_invalid");
  if (isCancelled(options.signal)) return { status: "cancelled" as const };
  const action = await guarded(options.signal, async () => ({
    value: await options.action(),
  }));
  if (!action)
    return isCancelled(options.signal)
      ? { status: "cancelled" as const }
      : blocked("action_failed");
  return { status: "acted" as const, digest, result: action.value };
}
