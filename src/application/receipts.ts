import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { z } from "zod";
import type { JobIdentity, ReceiptObservation } from "./adapters/types.js";
import type {
  FinalSubmissionObservation,
  SubmissionAuthority,
} from "./submission-observer.js";

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function sha256(value: unknown) {
  return createHash("sha256").update(stable(value)).digest("hex");
}

const ReceiptEvidenceSchema = z
  .object({
    confirmationText: z.string().trim().min(1).optional(),
    portalStatus: z.string().trim().min(1).optional(),
    submittedAt: z.iso.datetime(),
    receiptUrl: z.url(),
    screenshotPath: z.string().trim().min(1),
  })
  .refine((value) => value.confirmationText || value.portalStatus, {
    message: "receipt requires external confirmation",
  });

const ReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    jobId: z.string().min(1),
    applicantId: z.string().min(1),
    profileId: z.string().min(1),
    profileVersion: z.number().int().positive(),
    attemptId: z.string().uuid(),
    workflow: z.string().min(1),
    company: z.string().min(1),
    role: z.string().min(1),
    requisition: z.string().min(1),
    canonicalUrl: z.url(),
    confirmationText: z.string().trim().min(1).optional(),
    portalStatus: z.string().trim().min(1).optional(),
    submittedAt: z.iso.datetime(),
    receiptUrl: z.url(),
    screenshotPath: z.string().trim().min(1),
    jobContentHash: Sha256,
    resumeHash: Sha256,
    auditHash: Sha256,
    requestHash: Sha256,
    evidenceHash: Sha256,
  })
  .strict()
  .refine((value) => value.confirmationText || value.portalStatus, {
    message: "receipt requires external confirmation",
  });

export type ApplicationReceipt = z.infer<typeof ReceiptSchema>;
export type ReceiptIdentity = Readonly<
  Pick<
    ApplicationReceipt,
    | "schemaVersion"
    | "jobId"
    | "applicantId"
    | "profileId"
    | "profileVersion"
    | "attemptId"
    | "workflow"
    | "company"
    | "role"
    | "requisition"
    | "canonicalUrl"
    | "jobContentHash"
    | "resumeHash"
    | "auditHash"
  >
>;

export function receiptRequestHash(identity: ReceiptIdentity) {
  return sha256(identity);
}

export function receiptEvidenceHash(evidence: unknown) {
  return sha256(ReceiptEvidenceSchema.parse(evidence));
}

export function createReceipt(
  identity: ReceiptIdentity,
  evidence: z.input<typeof ReceiptEvidenceSchema>,
): ApplicationReceipt {
  const parsedEvidence = ReceiptEvidenceSchema.parse(evidence);
  return ReceiptSchema.parse({
    ...identity,
    ...parsedEvidence,
    requestHash: receiptRequestHash(identity),
    evidenceHash: receiptEvidenceHash(parsedEvidence),
  });
}

export function validateReceipt(
  candidate: unknown,
  expected: ReceiptIdentity,
): ApplicationReceipt {
  const receipt = ReceiptSchema.parse(candidate);
  for (const [key, value] of Object.entries(expected)) {
    if (receipt[key as keyof ApplicationReceipt] !== value)
      throw new Error(`receipt ${key} does not match claimed attempt`);
  }
  if (receipt.requestHash !== receiptRequestHash(expected))
    throw new Error("receipt requestHash does not match request identity");
  if (receipt.evidenceHash !== receiptEvidenceHash(receipt))
    throw new Error("receipt evidenceHash does not match external evidence");
  return receipt;
}

export type ReceiptArtifact = Readonly<{
  path: string;
  sha256: string;
  device: bigint;
  inode: bigint;
  createdNanoseconds: bigint;
}>;

export type StrictReceipt = Readonly<{
  schemaVersion: 1;
  attemptId: string;
  leaseId: string;
  submitActionId: string;
  company: string;
  role: string;
  requisition: string;
  canonicalUrl: string;
  confirmationText?: string;
  portalStatus?: string;
  submittedAt: string;
  receiptUrl: string;
  screenshotPath: string;
  screenshotHash: string;
  reviewHash: string;
  auditHash: string;
  resumeHash: string;
  receiptHash: string;
}>;

const sameAuthority = (
  expected: SubmissionAuthority,
  observed: SubmissionAuthority | undefined,
) =>
  observed?.attemptId === expected.attemptId &&
  observed.leaseId === expected.leaseId;

async function verifyArtifact(artifact: ReceiptArtifact): Promise<boolean> {
  try {
    if ((await realpath(artifact.path)) !== artifact.path) return false;
    const handle = await open(
      artifact.path,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const before = await handle.stat({ bigint: true });
      const bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      const pathname = await lstat(artifact.path, { bigint: true });
      return (
        before.isFile() &&
        pathname.isFile() &&
        !pathname.isSymbolicLink() &&
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.birthtimeNs === after.birthtimeNs &&
        before.dev === artifact.device &&
        before.ino === artifact.inode &&
        before.birthtimeNs === artifact.createdNanoseconds &&
        before.dev === pathname.dev &&
        before.ino === pathname.ino &&
        before.birthtimeNs === pathname.birthtimeNs &&
        createHash("sha256").update(bytes).digest("hex") === artifact.sha256
      );
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

const rejected = (reason: string) =>
  ({ status: "rejected" as const, reason }) as const;

export async function validateAuthoritativeReceipt(options: Readonly<{
  expected: JobIdentity;
  authority: SubmissionAuthority;
  observeAuthority(): Promise<SubmissionAuthority | undefined>;
  submission: FinalSubmissionObservation;
  receipt: ReceiptObservation;
  artifacts: Readonly<{
    screenshot: ReceiptArtifact;
    review: ReceiptArtifact;
    audit: ReceiptArtifact;
    resume: ReceiptArtifact;
  }>;
}>): Promise<
  | Readonly<{ status: "validated"; receipt: StrictReceipt }>
  | Readonly<{ status: "rejected"; reason: string }>
> {
  if (!sameAuthority(options.authority, options.submission.authority))
    return rejected("submission authority mismatch");
  if (!sameAuthority(options.authority, await options.observeAuthority()))
    return rejected("active authority is stale");
  if (!options.submission.submitActionId)
    return rejected("actual final submit action is absent");
  if (
    options.submission.validationErrors.length > 0 ||
    options.submission.challengeKind !== "none"
  )
    return rejected("submission has an unresolved gate");
  if (
    (options.submission.formPresent ||
      options.submission.submitControlPresent) &&
    options.receipt.surface !== "dedicated" &&
    options.receipt.surface !== "portal-status"
  )
    return rejected("form or final submit control remains present");
  if (
    !options.receipt.company ||
    !options.receipt.role ||
    !options.receipt.requisition ||
    !options.receipt.canonicalUrl ||
    options.receipt.company !== options.expected.company ||
    options.receipt.role !== options.expected.title ||
    options.receipt.requisition !== options.expected.requisition ||
    options.receipt.canonicalUrl !== options.expected.canonicalUrl
  )
    return rejected("receipt target identity mismatch");
  if (!options.receipt.confirmationText && !options.receipt.portalStatus)
    return rejected("employer confirmation or portal status is absent");
  if (
    options.receipt.surface !== "dedicated" &&
    options.receipt.surface !== "portal-status"
  )
    return rejected("receipt is not an authoritative employer surface");
  if ("submitted" in options.receipt)
    return rejected("adapter lifecycle assertion is forbidden");

  for (const [name, artifact] of Object.entries(options.artifacts))
    if (!(await verifyArtifact(artifact)))
      return rejected(`${name} artifact is missing, replaced, or hash-invalid`);
  if (!sameAuthority(options.authority, await options.observeAuthority()))
    return rejected("authority changed during artifact validation");

  const content = {
    schemaVersion: 1 as const,
    attemptId: options.authority.attemptId,
    leaseId: options.authority.leaseId,
    submitActionId: options.submission.submitActionId,
    company: options.expected.company,
    role: options.expected.title,
    requisition: options.expected.requisition,
    canonicalUrl: options.expected.canonicalUrl,
    ...(options.receipt.confirmationText
      ? { confirmationText: options.receipt.confirmationText }
      : {}),
    ...(options.receipt.portalStatus
      ? { portalStatus: options.receipt.portalStatus }
      : {}),
    submittedAt: options.submission.submittedAt,
    receiptUrl: options.receipt.receiptUrl,
    screenshotPath: options.artifacts.screenshot.path,
    screenshotHash: options.artifacts.screenshot.sha256,
    reviewHash: options.artifacts.review.sha256,
    auditHash: options.artifacts.audit.sha256,
    resumeHash: options.artifacts.resume.sha256,
  };
  return {
    status: "validated",
    receipt: { ...content, receiptHash: sha256(content) },
  };
}
