import { z } from "zod";

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const ReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    jobId: z.string().min(1),
    profileId: z.string().min(1),
    profileVersion: z.number().int().positive(),
    attemptId: z.string().uuid(),
    company: z.string().min(1),
    role: z.string().min(1),
    requisition: z.string().min(1),
    canonicalUrl: z.url(),
    confirmationText: z.string().min(1).optional(),
    portalStatus: z.string().min(1).optional(),
    submittedAt: z.iso.datetime(),
    receiptUrl: z.url(),
    screenshotPath: z.string().min(1),
    resumeHash: Sha256,
    auditHash: Sha256,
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
    | "profileId"
    | "profileVersion"
    | "attemptId"
    | "company"
    | "role"
    | "requisition"
    | "canonicalUrl"
    | "resumeHash"
    | "auditHash"
  >
>;

export function validateReceipt(
  candidate: unknown,
  expected: ReceiptIdentity,
): ApplicationReceipt {
  const receipt = ReceiptSchema.parse(candidate);
  for (const [key, value] of Object.entries(expected)) {
    if (receipt[key as keyof ApplicationReceipt] !== value)
      throw new Error(`receipt ${key} does not match claimed attempt`);
  }
  return receipt;
}
