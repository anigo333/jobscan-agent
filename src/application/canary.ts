import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { loadCandidate, type Config } from "../config.js";
import type { Store } from "../store.js";
import type { BrowserBackend } from "../browser/backends.js";
import { ProfileStore } from "../onboarding/profiles.js";
import { ResumeStore } from "../resume/artifacts.js";
import { criteriaVersion, jobContentHash } from "../scanner.js";
import { evaluateJob } from "../policy.js";
import { greenhouseAdapter } from "./adapters/greenhouse.js";
import { assembleStandaloneAuthority } from "./runtime-factory.js";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const canonicalUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const exactCanaryAuthorizationSchema = z
  .object({
    schemaVersion: z.literal(1),
    authorized: z.literal(true),
    adapterId: z.literal("greenhouse"),
    active: z.literal(true),
    eligibility: z.literal("eligible"),
    employer: z.string().min(1).max(512),
    title: z.string().min(1).max(512),
    requisition: z.string().min(1).max(256),
    wrapperCanonicalUrl: z.url().max(2048),
    providerUrl: z.url().max(2048),
    providerJobId: z.string().min(1).max(256),
    profileId: z.string().min(1).max(256),
    profileSlug: z.string().min(1).max(128),
    profileVersion: z.number().int().positive(),
    resumePath: z.string().min(1),
    resumeSha256: digestSchema,
    backend: z.enum(["playwright", "camofox"]),
    quota: z.literal(1),
    issuedAtUtc: z.string().regex(canonicalUtc),
    expiresAtUtc: z.string().regex(canonicalUtc),
  })
  .strict();

export type ExactCanaryAuthorization = z.infer<
  typeof exactCanaryAuthorizationSchema
>;

export type LoadedExactCanaryAuthorization = Readonly<{
  authorization: ExactCanaryAuthorization;
  manifestDigest: string;
}>;

export type ExactCanaryTargetBinding = Readonly<{
  manifestDigest: string;
  adapterId: string;
  company: string;
  title: string;
  requisition: string;
  wrapperCanonicalUrl: string;
  providerUrl: string;
  providerJobId: string;
  profileId: string;
  profileVersion: number;
  resumeSha256: string;
  backend: string;
}>;

function sameDigest(left: string, right: string) {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function canonicalTimestamp(value: string) {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) &&
    new Date(milliseconds).toISOString() === value
    ? milliseconds
    : undefined;
}

function providerJobIdFromUrl(value: string) {
  const url = new URL(value);
  if (
    url.hostname !== "boards.greenhouse.io" &&
    url.hostname !== "job-boards.greenhouse.io" &&
    !url.hostname.endsWith(".greenhouse.io")
  )
    throw new Error("canary provider URL must use a Greenhouse origin");
  const queryId = url.searchParams.get("job_id");
  const pathId = url.pathname.match(/\/jobs\/([^/?#]+)/)?.[1];
  return queryId ?? pathId;
}

export async function loadExactCanaryAuthorization(
  authorizationFile: string,
  authorizedDigest: string,
  now = new Date(),
): Promise<LoadedExactCanaryAuthorization> {
  digestSchema.parse(authorizedDigest);
  const resolved = await realpath(path.resolve(authorizationFile));
  const bytes = await readFile(resolved);
  const manifestDigest = createHash("sha256").update(bytes).digest("hex");
  if (!sameDigest(manifestDigest, authorizedDigest))
    throw new Error("exact-target authorization digest mismatch");
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("exact-target authorization is malformed JSON");
  }
  const authorization = exactCanaryAuthorizationSchema.parse(value);
  const issued = canonicalTimestamp(authorization.issuedAtUtc);
  const expires = canonicalTimestamp(authorization.expiresAtUtc);
  if (issued === undefined || expires === undefined)
    throw new Error("canary time bounds must be canonical UTC timestamps");
  const nowMs = now.getTime();
  const maximumLifetime = 15 * 60 * 1000;
  if (issued > nowMs) throw new Error("canary authorization is future-issued");
  if (expires <= nowMs) throw new Error("canary authorization is expired");
  if (
    expires <= issued ||
    expires - issued > maximumLifetime ||
    nowMs - issued > maximumLifetime
  )
    throw new Error("canary authorization exceeds the 15-minute lifetime");

  const providerJobId = providerJobIdFromUrl(authorization.providerUrl);
  if (providerJobId !== authorization.providerJobId)
    throw new Error("canary provider job ID does not match provider URL");
  const requestedResume = path.resolve(
    path.dirname(resolved),
    authorization.resumePath,
  );
  const resumePath = await realpath(requestedResume);
  if (resumePath !== requestedResume)
    throw new Error("canary resume path must not be a symbolic link");
  const resumeHash = createHash("sha256")
    .update(await readFile(resumePath))
    .digest("hex");
  if (!sameDigest(resumeHash, authorization.resumeSha256))
    throw new Error("canary resume hash mismatch");
  return {
    authorization: { ...authorization, resumePath },
    manifestDigest,
  };
}

export function exactCanaryAdmission(
  loaded: LoadedExactCanaryAuthorization,
): Readonly<{
  manifestDigest: string;
  permits(binding: ExactCanaryTargetBinding): boolean;
}> {
  const expected: ExactCanaryTargetBinding = {
    manifestDigest: loaded.manifestDigest,
    adapterId: loaded.authorization.adapterId,
    company: loaded.authorization.employer,
    title: loaded.authorization.title,
    requisition: loaded.authorization.requisition,
    wrapperCanonicalUrl: loaded.authorization.wrapperCanonicalUrl,
    providerUrl: loaded.authorization.providerUrl,
    providerJobId: loaded.authorization.providerJobId,
    profileId: loaded.authorization.profileId,
    profileVersion: loaded.authorization.profileVersion,
    resumeSha256: loaded.authorization.resumeSha256,
    backend: loaded.authorization.backend,
  };
  return {
    manifestDigest: loaded.manifestDigest,
    permits: (binding) =>
      Object.entries(expected).every(
        ([key, value]) =>
          binding[key as keyof ExactCanaryTargetBinding] === value,
      ),
  };
}

export type ExactCanaryResult = Readonly<{
  manifestDigest: string;
  jobId: string;
  evaluationId: number;
  applicationId: number;
  attemptId: string;
  receiptHash: string;
  restartDedupe: "existing-receipt" | "verified-after-submit";
  reconciliation: "validated-receipt";
}>;

function existingResult(
  store: Store,
  loaded: LoadedExactCanaryAuthorization,
  jobId: string,
): ExactCanaryResult | undefined {
  const row = store
    .raw()
    .prepare(
      `SELECT a.id AS applicationId,a.evaluation_id AS evaluationId,
            t.attempt_id AS attemptId,r.receipt_hash AS receiptHash
       FROM applications a JOIN application_attempts t
         ON t.application_id=a.id AND t.attempt_id=a.attempt_id
       JOIN application_receipts r
         ON r.application_id=a.id AND r.attempt_id=t.attempt_id
      WHERE a.job_id=? AND a.status='submitted'`,
    )
    .get(jobId) as
    | {
        applicationId: number;
        evaluationId: number;
        attemptId: string;
        receiptHash: string;
      }
    | undefined;
  return row
    ? {
        manifestDigest: loaded.manifestDigest,
        jobId,
        ...row,
        restartDedupe: "existing-receipt",
        reconciliation: "validated-receipt",
      }
    : undefined;
}

export async function submitExactCanary(
  input: Readonly<{
    home: string;
    config: Config;
    store: Store;
    loaded: LoadedExactCanaryAuthorization;
    backend?: BrowserBackend;
  }>,
): Promise<ExactCanaryResult> {
  const authorization = input.loaded.authorization;
  const jobId = `greenhouse:exact-canary:${authorization.providerJobId}`;
  const prior = existingResult(input.store, input.loaded, jobId);
  if (prior) return prior;
  const uncertain = input.store
    .listApplications()
    .find(
      (application) =>
        application.jobId === jobId &&
        (application.status === "submission_uncertain" ||
          application.status === "applying"),
    );
  if (uncertain)
    throw new Error(
      "exact canary has an uncertain reserved attempt; reconciliation is required",
    );

  const profiles = new ProfileStore(input.home);
  try {
    const active = profiles.show(authorization.profileSlug);
    if (
      active.id !== authorization.profileId ||
      active.version !== authorization.profileVersion ||
      active.status !== "active"
    )
      throw new Error("canary profile/version authority mismatch");
    if (!profiles.readiness(authorization.profileSlug, "apply", true).ready)
      throw new Error("canary profile is not apply-ready");

    const job = {
      id: jobId,
      provider: authorization.adapterId,
      sourceKey: "exact-canary",
      title: authorization.title,
      company: authorization.employer,
      canonicalUrl: authorization.wrapperCanonicalUrl,
      requisition: authorization.requisition,
      description: "Exact-target canary authorization snapshot.",
      locations: [],
      active: true,
    };
    input.store.upsertJob(job);
    const candidate = await loadCandidate(
      input.home,
      input.config.application.candidateProfile,
    );
    const policy = evaluateJob(job, input.config.criteria, candidate);
    if (policy.decision !== "eligible")
      throw new Error(
        `exact canary target is not policy-eligible: ${policy.reasons
          .map((reason) => reason.code)
          .join(",")}`,
      );
    const evaluation = input.store.recordEvaluation({
      job,
      profileId: active.id,
      profileVersion: active.version,
      criteriaVersion: criteriaVersion(input.config.criteria),
      jobContentHash: jobContentHash(job),
      decision: policy.decision,
      reasons: policy.reasons,
    });
    input.store.queueEvaluation(evaluation.id);
    const application = input.store
      .listApplications()
      .find((candidate) => candidate.jobId === jobId);
    if (!application)
      throw new Error("exact canary application lineage was not created");

    const resumes = new ResumeStore(input.home, profiles);
    const storedResume = await resumes.showStoredJob(
      authorization.profileSlug,
      job,
    );
    if (
      path.resolve(storedResume.pdfPath) !==
      path.resolve(authorization.resumePath)
    )
      throw new Error("canary resume path does not match exact-job artifact");
    const authority = await assembleStandaloneAuthority({
      home: input.home,
      config: input.config,
      store: input.store,
      profileSlug: authorization.profileSlug,
      jobId,
      adapters: [greenhouseAdapter],
      backend: input.backend,
      exactCanary: { loaded: input.loaded },
    });
    const status = await authority.coordinator.processNext(
      `jobscan-canary-${process.pid}`,
      {
        applicationId: application.id,
        applicantId: authority.profile.profileId,
        resumeHash: authority.resume.resumeHash,
        auditHash: authority.resume.auditHash,
      },
    );
    if (status !== "submitted")
      throw new Error(
        `exact canary did not commit a strict receipt: ${status}`,
      );
    const result = existingResult(input.store, input.loaded, jobId);
    if (!result)
      throw new Error("exact canary strict receipt was not persisted");
    return { ...result, restartDedupe: "verified-after-submit" };
  } finally {
    profiles.close();
  }
}
