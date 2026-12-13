import { createHash } from "node:crypto";
import { z } from "zod";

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
