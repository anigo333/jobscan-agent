import { z } from "zod";
import type { PageControlObservation } from "../../browser/transport-protocol.js";

export const adapterReadinessTiers = [
  "declared",
  "fixture-tested",
  "browser-exercised",
  "live-canary",
  "production-ready",
] as const;

const exactTargetCanarySchema = z
  .object({
    authorized: z.literal(true),
    adapterId: z.string().min(1).max(64),
    company: z.string().min(1).max(512),
    title: z.string().min(1).max(512),
    requisition: z.string().min(1).max(256),
    canonicalUrl: z.url().max(2048),
    receiptHash: z.string().regex(/^[a-f0-9]{64}$/),
    restartDedupeVerified: z.literal(true),
    reconciliationVerified: z.literal(true),
  })
  .strict();

const operationReadinessSchema = z
  .object({
    detection: z.boolean(),
    applicationSurface: z.boolean(),
    targetVerification: z.boolean(),
    controlNormalization: z.boolean(),
    challengeClassification: z.boolean(),
    submissionClassification: z.boolean(),
    receiptObservation: z.boolean(),
    reconciliation: z.boolean(),
  })
  .strict();

export const adapterReadinessSchema = z
  .object({
    tier: z.enum(adapterReadinessTiers),
    evidence: z.array(z.string().min(1)).max(50),
    missingGates: z.array(z.string().min(1)).max(50),
    operations: operationReadinessSchema,
    exactTargetCanary: exactTargetCanarySchema.optional(),
  })
  .strict();

export const detectionInputSchema = z
  .object({
    url: z.url().max(2048),
    dom: z
      .object({
        frameUrls: z.array(z.url().max(2048)).max(20),
        markers: z.array(z.string().min(1).max(256)).max(50),
      })
      .strict(),
  })
  .strict();

export type DetectionInput = z.infer<typeof detectionInputSchema>;
export type DetectionResult = Readonly<{
  matched: boolean;
  confidence: "none" | "url-and-dom";
  evidence: readonly string[];
}>;

export type ApplicationSurface =
  | Readonly<{
      status: "located";
      url: string;
      kind: "direct" | "embedded" | "branded-wrapper";
      finalOrigin: string;
    }>
  | Readonly<{ status: "unsupported"; reason: string }>;

export type JobIdentity = Readonly<{
  company: string;
  title: string;
  requisition: string;
  canonicalUrl: string;
  wrapperCanonicalUrl?: string;
  providerUrl?: string;
  providerJobId?: string;
}>;

export type TargetObservation = Readonly<{
  finalUrl: string;
  company: string | null;
  title: string | null;
  requisition: string | null;
  providerJobId?: string | null;
  active: boolean;
  formPresent: boolean;
  applyControlPresent: boolean;
  surfaceKind: "direct" | "embedded" | "branded-wrapper";
}>;

export type TargetCheck =
  | Readonly<{ status: "verified"; identity: JobIdentity; finalUrl: string }>
  | Readonly<{
      status: "mismatch" | "inactive" | "missing-apply-control" | "unsupported";
      reason: string;
    }>;

export type NormalizedControl = PageControlObservation &
  Readonly<{
    semantic?:
      | "phone"
      | "privacy"
      | "consent"
      | "communication"
      | "resume"
      | "cover-letter"
      | "captcha"
      | "submit";
    widget?: "native" | "react-select";
    groupId?: string;
    optionScope?: "aria-controls";
  }>;

export type PageClassificationObservation = Readonly<{
  url: string;
  textSignals: readonly string[];
  formPresent: boolean;
  submitControlPresent: boolean;
  validationErrors?: readonly string[];
  network?: readonly Readonly<{
    method: string;
    redactedUrl: string;
    status?: number;
  }>[];
  diagnostics?: readonly string[];
}>;

export type SubmitObservation = PageClassificationObservation &
  Readonly<{
    submitClicked: boolean;
    submitActionObserved?: boolean;
    responseStatus?: number;
    initialUrl?: string;
    submittedAt?: string;
    challengeKind?: ChallengeClassification["kind"];
  }>;

export type ChallengeClassification = Readonly<{
  kind:
    | "none"
    | "captcha"
    | "authentication"
    | "verification_code"
    | "signature"
    | "consent_legal"
    | "anti_spam"
    | "unknown_required";
}>;

export type SubmissionClassification = Readonly<{
  kind: "not-submitted" | "rejected" | "uncertain" | "receipt-candidate";
  reason?: string;
}>;

export type ReceiptObservation = Readonly<{
  surface?: "page" | "dedicated" | "portal-status";
  confirmationText?: string;
  portalStatus?: string;
  receiptUrl: string;
  company?: string;
  role?: string;
  requisition?: string;
  canonicalUrl?: string;
}>;

export type ReconciliationContext = Readonly<{
  expected: JobIdentity;
  observation?: PageClassificationObservation;
}>;

export type ReconciliationResult =
  | Readonly<{ status: "submitted"; receipt: ReceiptObservation }>
  | Readonly<{ status: "not-submitted" }>
  | Readonly<{ status: "unresolved" | "unsupported"; reason: string }>;

export interface AtsAdapter {
  readonly id: string;
  readonly readiness: z.infer<typeof adapterReadinessSchema>;
  detect(input: DetectionInput): Promise<DetectionResult>;
  locateApplication(input: DetectionInput): Promise<ApplicationSurface>;
  verifyTarget(
    observation: TargetObservation,
    expected: JobIdentity,
  ): Promise<TargetCheck>;
  normalizeControls(
    controls: readonly PageControlObservation[],
  ): Promise<readonly NormalizedControl[]>;
  classifyChallenge(
    observation: PageClassificationObservation,
  ): Promise<ChallengeClassification>;
  classifySubmission(
    observation: SubmitObservation,
  ): Promise<SubmissionClassification>;
  observeReceipt(
    observation: PageClassificationObservation,
  ): Promise<ReceiptObservation | undefined>;
  reconcile(context: ReconciliationContext): Promise<ReconciliationResult>;
}
